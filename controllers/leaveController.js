import { allowsRoleAccess } from '../services/roleAccessService.js';
import { readProcurement } from '../services/procurementStore.js';
import { idOf, teacherForAccount } from '../services/academicsAccess.js';
import {
  findScopedEnrollment,
  unavailableStudentIds,
} from '../services/studentEnrollmentService.js';
import { isStudentUnavailable } from '../utils/studentStatus.js';
import { academicError, getAcademicScope } from '../utils/academicScope.js';
// 2. External packages
import mongoose from 'mongoose';

// 3. Configuration
import { checkFallback } from '../config/db.js';

// 4. Models
import LeaveRequest from '../models/LeaveRequest.js';

// 6. Services
import { FallbackDb } from '../services/dbFallback.js';
import { getSchool } from '../services/procurementStore.js';
import {
  notifyLeaveApplied,
  notifyLeaveCancelled,
  notifyLeaveReviewed,
} from '../services/notifications/leaveNotifications.js';
import {
  calculateLeaveDays,
  generateLeaveCode,
  resolveApplicantIdentity,
  checkOverlappingLeave,
  syncLeaveWithAttendance,
  reverseAttendanceSync,
} from '../services/leaveService.js';

// 7. Utilities
import { logActivity } from '../utils/activityLogger.js';
import { parsePagination, paginateResult } from '../utils/paginateQuery.js';
import { isValidObjectId } from '../utils/commonUtil.js';
import {
  sendSuccess,
  sendCreated,
  sendBadRequest,
  sendNotFound,
  sendForbidden,
  sendError,
} from '../utils/responseUtil.js';

/**
 * Universal dynamic endpoint returning full leave history, pending requests, approval timeline, and stats.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const getApplicantLeaveProfile = async (req, res) => {
  try {
    const { id } = req.params;
    if (!id) {
      return sendBadRequest(res, 'Applicant identifier is required.');
    }

    // Resolve applicant profile
    let applicant = await resolveApplicantIdentity(id, req.user);
    if (!applicant) {
      applicant = {
        applicantId: id,
        applicantModel: 'Student',
        applicantName: `Applicant (${id})`,
        applicantRole: 'student',
        admissionNumber: id,
      };
    }

    if (
      !isOwnApplicant(req, applicant) &&
      (!allowsRoleAccess(req.roleAccess, 'leave', 'VIEW_ALL_LEAVES') ||
        !(await canReviewApplicant(req, applicant)))
    ) {
      return sendForbidden(res, 'Your role cannot view this applicant?s leave records.');
    }

    let records = [];

    if (checkFallback()) {
      const all = FallbackDb.find('leaveRequests') || [];
      records = all.filter(
        (l) =>
          String(l.applicantId) === String(applicant.applicantId) ||
          String(l.applicantId) === String(id) ||
          (applicant.admissionNumber &&
            String(l.admissionNumber) === String(applicant.admissionNumber)) ||
          (applicant.employeeId && String(l.employeeId) === String(applicant.employeeId)) ||
          (applicant.user && String(l.user) === String(applicant.user))
      );
    } else {
      const orConditions = [{ applicantId: applicant.applicantId }];
      if (isValidObjectId(id)) {
        orConditions.push({ applicantId: id });
      }
      if (applicant.admissionNumber)
        orConditions.push({ admissionNumber: applicant.admissionNumber });
      if (applicant.employeeId) orConditions.push({ employeeId: applicant.employeeId });
      if (applicant.user) orConditions.push({ user: applicant.user });

      records = await LeaveRequest.find({ $or: orConditions }).sort({
        startDate: -1,
        createdAt: -1,
      });
    }

    // Calculate dynamic stats
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    let totalDaysApplied = 0;
    let approvedDays = 0;
    let pendingDays = 0;
    let rejectedDays = 0;
    let approvedCount = 0;
    let pendingCount = 0;
    let rejectedCount = 0;
    let activeLeaveNow = null;
    const categoryBreakdown = {};

    const pendingRequests = [];
    const history = [];

    records.forEach((rec) => {
      const days = Number(rec.totalDays) || 1;
      totalDaysApplied += days;

      categoryBreakdown[rec.category] = (categoryBreakdown[rec.category] || 0) + days;

      if (rec.status === 'pending') {
        pendingDays += days;
        pendingCount += 1;
        pendingRequests.push(rec);
      } else if (rec.status === 'approved') {
        approvedDays += days;
        approvedCount += 1;
        history.push(rec);

        const s = new Date(rec.startDate);
        s.setHours(0, 0, 0, 0);
        const e = new Date(rec.endDate);
        e.setHours(23, 59, 59, 999);
        if (today >= s && today <= e) {
          activeLeaveNow = rec;
        }
      } else {
        if (rec.status === 'rejected') {
          rejectedDays += days;
          rejectedCount += 1;
        }
        history.push(rec);
      }
    });

    const resultPayload = {
      applicant,
      summary: {
        totalApplications: records.length,
        totalDaysApplied,
        approvedDays,
        pendingDays,
        rejectedDays,
        approvedCount,
        pendingCount,
        rejectedCount,
        categoryBreakdown,
      },
      activeLeave: activeLeaveNow,
      activeLeaveNow,
      pendingRequests,
      history,
      requests: records,
      records,
    };
    resultPayload.data = { ...resultPayload };

    return sendSuccess(res, undefined, resultPayload, 200, resultPayload);
  } catch (error) {
    return sendError(res, error.message || 'Server error', 500, error);
  }
};

/**
 * Retrieves leave requests for the currently logged in user.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const getMyLeaves = async (req, res) => {
  try {
    const userId = req.user?._id || req.user?.id;
    const profileId = req.user?.profileId;

    let records = [];

    if (checkFallback()) {
      const all = FallbackDb.find('leaveRequests') || [];
      records = all.filter(
        (l) =>
          String(l.user) === String(userId) ||
          (profileId && String(l.applicantId) === String(profileId))
      );
    } else {
      const orConditions = [{ user: userId }];
      if (profileId) orConditions.push({ applicantId: profileId });

      records = await LeaveRequest.find({ $or: orConditions }).sort({
        startDate: -1,
        createdAt: -1,
      });
    }

    const payload = { leaves: records };
    return sendSuccess(res, undefined, payload, 200, payload);
  } catch (error) {
    return sendError(res, 'Server error', 500, error);
  }
};

/**
 * Central directory for administrators and faculty to view and filter leave applications.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const getAllLeaves = async (req, res) => {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const { role, status, classRoomId, className, search, date } = req.query;
    const excluded = await unavailableStudentIds(req);

    const scope = req.roleAccess?.workflowSettings?.leaveApprovalScope;
    const store = readProcurement(req);
    const teacher = scope === 'class_students' ? await teacherForAccount(store, req) : null;
    const rooms = teacher ? await store.find('classRooms', { classTeacherId: idOf(teacher) }) : [];
    const roomIds = rooms.map(idOf);
    const studentFilter = scope === 'all_students' || scope === 'class_students';
    const staffFilter = scope === 'staff_and_teachers';

    if (checkFallback()) {
      let list = FallbackDb.find('leaveRequests').filter(
        (leave) =>
          leave.schoolId === req.schoolId &&
          !(leave.applicantModel === 'Student' && excluded.includes(String(leave.applicantId))) &&
          (scope === 'all' ||
            (studentFilter &&
              leave.applicantModel === 'Student' &&
              (scope === 'all_students' || roomIds.includes(idOf(leave.classRoomId)))) ||
            (staffFilter && leave.applicantModel !== 'Student'))
      );

      if (role && role !== 'all') {
        list = list.filter((l) => l.applicantRole === role);
      }
      if (status && status !== 'all') {
        list = list.filter((l) => l.status === status);
      }
      if (classRoomId) {
        list = list.filter((l) => String(l.classRoomId) === String(classRoomId));
      }
      if (className) {
        list = list.filter((l) => l.className === className);
      }
      if (date) {
        const d = new Date(date);
        d.setHours(0, 0, 0, 0);
        list = list.filter((l) => {
          const s = new Date(l.startDate);
          s.setHours(0, 0, 0, 0);
          const e = new Date(l.endDate);
          e.setHours(23, 59, 59, 999);
          return d >= s && d <= e;
        });
      }
      if (search) {
        const q = search.toLowerCase();
        list = list.filter(
          (l) =>
            l.applicantName?.toLowerCase().includes(q) ||
            l.leaveCode?.toLowerCase().includes(q) ||
            l.admissionNumber?.toLowerCase().includes(q) ||
            l.employeeId?.toLowerCase().includes(q) ||
            l.reason?.toLowerCase().includes(q)
        );
      }

      list.sort(
        (a, b) => new Date(b.createdAt || b.startDate) - new Date(a.createdAt || a.startDate)
      );
      const total = list.length;
      const data = list.slice(skip, skip + limit);

      const paginationData = paginateResult(data, total, { page, limit });
      const payload = {
        leaves: data,
        ...paginationData,
      };
      return sendSuccess(res, undefined, payload, 200, payload);
    }

    const filter = {};
    if (excluded.length)
      filter.$nor = [{ applicantModel: 'Student', applicantId: { $in: excluded } }];
    if (studentFilter) filter.applicantModel = 'Student';
    if (staffFilter) filter.applicantModel = { $ne: 'Student' };
    if (scope === 'class_students') {
      filter.classRoomId = {
        $in: classRoomId ? roomIds.filter((id) => id === classRoomId) : roomIds,
      };
    } else if (!scope || scope === 'none') {
      filter._id = { $in: [] };
    }
    if (role && role !== 'all') filter.applicantRole = role;
    if (status && status !== 'all') filter.status = status;
    if (scope !== 'class_students' && classRoomId && isValidObjectId(classRoomId))
      filter.classRoomId = classRoomId;
    if (className) filter.className = className;

    if (date) {
      const d = new Date(date);
      d.setHours(0, 0, 0, 0);
      filter.startDate = { $lte: new Date(new Date(date).setHours(23, 59, 59, 999)) };
      filter.endDate = { $gte: d };
    }

    if (search) {
      filter.$or = [
        { applicantName: { $regex: search, $options: 'i' } },
        { leaveCode: { $regex: search, $options: 'i' } },
        { admissionNumber: { $regex: search, $options: 'i' } },
        { employeeId: { $regex: search, $options: 'i' } },
        { reason: { $regex: search, $options: 'i' } },
      ];
    }

    const [leaves, total] = await Promise.all([
      LeaveRequest.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
      LeaveRequest.countDocuments(filter),
    ]);

    const paginationData = paginateResult(leaves, total, { page, limit });
    const payload = {
      leaves,
      ...paginationData,
    };
    return sendSuccess(res, undefined, payload, 200, payload);
  } catch (error) {
    return sendError(res, 'Server error', 500, error);
  }
};

/**
 * Submits a new leave request (self or on-behalf).
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const requestLeave = async (req, res) => {
  try {
    const {
      applicantId,
      category = 'Medical Leave',
      startDate,
      endDate,
      isHalfDay = false,
      halfDaySession = 'none',
      reason,
      documents = [],
    } = req.body;

    if (!startDate || !endDate || !reason) {
      return sendBadRequest(res, 'Start date, end date, and reason are required.');
    }

    const targetIdentifier = applicantId || req.user?.profileId || req.user?._id || req.user?.id;
    const applicant = await resolveApplicantIdentity(targetIdentifier, req.user);

    if (!applicant) {
      return sendNotFound(res, 'Target applicant identity could not be resolved.');
    }
    if (
      applicant.applicantModel === 'Student' &&
      isStudentUnavailable(await readProcurement(req).get('students', applicant.applicantId))
    ) {
      return sendBadRequest(res, 'Leave can be requested for students on the current roster.');
    }

    const workflow = req.roleAccess?.workflowSettings;
    const allowed = isOwnApplicant(req, applicant)
      ? workflow?.canApplyLeaveSelf !== false
      : workflow?.canApplyLeaveOnBehalf && (await canReviewApplicant(req, applicant));
    if (!allowed) return sendForbidden(res, 'Your role cannot submit leave for this applicant.');

    const calc = calculateLeaveDays(startDate, endDate, Boolean(isHalfDay));
    if (!calc.valid) {
      return sendBadRequest(res, calc.error);
    }

    const overlap = await checkOverlappingLeave(applicant.applicantId, startDate, endDate);
    if (overlap) {
      return sendBadRequest(
        res,
        `An active or pending leave request (${overlap.leaveCode || 'Leave'}) already covers part or all of these dates (${new Date(overlap.startDate).toLocaleDateString()} to ${new Date(overlap.endDate).toLocaleDateString()}).`
      );
    }

    const scope = getAcademicScope();
    const studentEnrollment =
      scope && applicant.applicantModel === 'Student'
        ? await findScopedEnrollment(req, applicant.applicantId)
        : null;
    if (scope && applicant.applicantModel === 'Student' && !studentEnrollment) {
      throw academicError('The applicant has no enrollment in the selected academic session.', 409);
    }
    const leaveCode = await generateLeaveCode();

    const payload = {
      leaveCode,
      applicantId: applicant.applicantId,
      applicantModel: applicant.applicantModel,
      applicantName: applicant.applicantName,
      applicantRole: applicant.applicantRole,
      user: applicant.user || null,
      admissionNumber: applicant.admissionNumber || '',
      rollNumber: applicant.rollNumber || '',
      employeeId: applicant.employeeId || '',
      classRoomId: studentEnrollment?.classRoomId || applicant.classRoomId || null,
      className: applicant.className || '',
      sectionName: applicant.sectionName || '',
      classSection: applicant.classSection || '',
      sessionId: scope?.sessionId || applicant.sessionId || null,
      category,
      startDate: new Date(startDate),
      endDate: new Date(endDate),
      totalDays: calc.totalDays,
      isHalfDay: Boolean(isHalfDay),
      halfDaySession: isHalfDay ? halfDaySession : 'none',
      reason: String(reason).trim(),
      documents: Array.isArray(documents) ? documents : [],
      status: 'pending',
      appliedBy: {
        userId: req.user?._id || req.user?.id || 'SYSTEM',
        name: req.user?.name || req.user?.username || 'User',
        role: req.user?.role || 'user',
        appliedAt: new Date(),
      },
    };

    let record = null;
    if (checkFallback()) {
      record = FallbackDb.create('leaveRequests', payload);
    } else {
      record = await LeaveRequest.create(payload);
    }

    await logActivity({
      userId: req.user?._id || req.user?.id,
      action: 'CREATE',
      module: 'leaves',
      recordId: record._id || record.id,
      details: `Submitted leave request ${leaveCode} for ${applicant.applicantName} (${calc.totalDays} day(s))`,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    await notifyLeaveApplied({
      schoolId: getSchool(req),
      sessionId: scope?.sessionId || record.sessionId || null,
      actor: req.user,
      leave: record,
    });

    return sendCreated(res, 'Leave application submitted successfully.', {
      leave: record,
    });
  } catch (error) {
    return sendError(res, error.message || 'Server error', 500, error);
  }
};

/**
 * Reviews (approves or rejects) a leave application and synchronizes classroom attendance.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const reviewLeave = async (req, res) => {
  try {
    const id = req.params.id || req.params.leaveId;
    const { status, reviewRemarks = '' } = req.body;

    if (!['approved', 'rejected'].includes(status)) {
      return sendBadRequest(res, 'Invalid status. Must be approved or rejected.');
    }

    const action = status === 'approved' ? 'APPROVE_LEAVE' : 'REJECT_LEAVE';
    if (
      !allowsRoleAccess(req.roleAccess, 'leave', action) ||
      !req.roleAccess.workflowSettings?.canApproveLeaves
    ) {
      return sendForbidden(res, 'Your role cannot review leave requests.');
    }

    let leave = null;
    let syncResult = null;

    if (checkFallback()) {
      leave = FallbackDb.findById('leaveRequests', id);
      if (!leave) {
        return sendNotFound(res, 'Leave request not found.');
      }
      if (leave.status !== 'pending') {
        return sendBadRequest(res, `Cannot review. Leave is already marked as ${leave.status}.`);
      }

      if (isOwnApplicant(req, leave) || !(await canReviewApplicant(req, leave))) {
        return sendForbidden(res, 'This leave request is outside your review scope.');
      }

      leave.status = status;
      leave.reviewRemarks = String(reviewRemarks).trim();
      leave.reviewedBy = {
        userId: req.user?._id || req.user?.id || 'ADMIN',
        name: req.user?.name || 'Administrator',
        role: req.user?.role || 'admin',
        reviewedAt: new Date().toISOString(),
      };

      if (status === 'approved') {
        syncResult = await syncLeaveWithAttendance(leave, req.user);
        leave.attendanceSync = {
          isSynced: syncResult.success,
          syncedDates: syncResult.syncedDates,
          syncedAttendanceIds: syncResult.syncedAttendanceIds,
          syncedAt: new Date().toISOString(),
        };
      }

      FallbackDb.update('leaveRequests', leave.id || leave._id, leave);
    } else {
      leave = await LeaveRequest.findById(id);
      if (!leave) {
        return sendNotFound(res, 'Leave request not found.');
      }
      if (leave.status !== 'pending') {
        return sendBadRequest(res, `Cannot review. Leave is already marked as ${leave.status}.`);
      }

      if (isOwnApplicant(req, leave) || !(await canReviewApplicant(req, leave))) {
        return sendForbidden(res, 'This leave request is outside your review scope.');
      }

      leave.status = status;
      leave.reviewRemarks = String(reviewRemarks).trim();
      leave.reviewedBy = {
        userId: req.user?._id || req.user?.id || 'ADMIN',
        name: req.user?.name || 'Administrator',
        role: req.user?.role || 'admin',
        reviewedAt: new Date(),
      };

      if (status === 'approved') {
        syncResult = await syncLeaveWithAttendance(leave, req.user);
        leave.attendanceSync = {
          isSynced: syncResult.success,
          syncedDates: syncResult.syncedDates,
          syncedAttendanceIds: syncResult.syncedAttendanceIds,
          syncedAt: new Date(),
        };
      }

      await leave.save();
    }

    await logActivity({
      userId: req.user?._id || req.user?.id,
      action: status === 'approved' ? 'APPROVE' : 'REJECT',
      module: 'leaves',
      recordId: leave._id || leave.id,
      details: `Leave ${leave.leaveCode} marked as ${status} by ${req.user?.name || 'Admin'}`,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    await notifyLeaveReviewed({
      schoolId: getSchool(req),
      sessionId: getAcademicScope()?.sessionId || leave.sessionId || null,
      actor: req.user,
      leave,
      syncResult,
    });

    return sendSuccess(
      res,
      `Leave application ${status} successfully.${status === 'approved' ? ' Attendance synchronized.' : ''}`,
      { leave }
    );
  } catch (error) {
    return sendError(res, error.message || 'Server error', 500, error);
  }
};

/**
 * Cancels a pending or approved leave application and rolls back synced attendance.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const cancelLeave = async (req, res) => {
  try {
    const { id } = req.params;
    let leave = null;
    let hadAttendanceSync = false;

    if (checkFallback()) {
      leave = FallbackDb.findById('leaveRequests', id);
      if (!leave) {
        return sendNotFound(res, 'Leave request not found.');
      }
      if (
        !isOwnApplicant(req, leave) &&
        (!allowsRoleAccess(req.roleAccess, 'leave', 'VIEW_ALL_LEAVES') ||
          !(await canReviewApplicant(req, leave)))
      ) {
        return sendForbidden(res, 'Your role cannot cancel this leave request.');
      }
      if (leave.status === 'cancelled') {
        return sendBadRequest(res, 'Leave is already cancelled.');
      }

      if (leave.status === 'approved') {
        hadAttendanceSync = Boolean(leave.attendanceSync?.syncedAttendanceIds?.length);
        await reverseAttendanceSync(leave);
      }

      leave.status = 'cancelled';
      FallbackDb.update('leaveRequests', leave.id || leave._id, leave);
    } else {
      leave = await LeaveRequest.findById(id);
      if (!leave) {
        return sendNotFound(res, 'Leave request not found.');
      }
      if (
        !isOwnApplicant(req, leave) &&
        (!allowsRoleAccess(req.roleAccess, 'leave', 'VIEW_ALL_LEAVES') ||
          !(await canReviewApplicant(req, leave)))
      ) {
        return sendForbidden(res, 'Your role cannot cancel this leave request.');
      }
      if (leave.status === 'cancelled') {
        return sendBadRequest(res, 'Leave is already cancelled.');
      }

      if (leave.status === 'approved') {
        hadAttendanceSync = Boolean(leave.attendanceSync?.syncedAttendanceIds?.length);
        await reverseAttendanceSync(leave);
      }

      leave.status = 'cancelled';
      await leave.save();
    }

    await logActivity({
      userId: req.user?._id || req.user?.id,
      action: 'CANCEL',
      module: 'leaves',
      recordId: leave._id || leave.id,
      details: `Leave application ${leave.leaveCode} cancelled.`,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    await notifyLeaveCancelled({
      schoolId: getSchool(req),
      sessionId: getAcademicScope()?.sessionId || leave.sessionId || null,
      actor: req.user,
      leave,
      hadAttendanceSync,
    });

    return sendSuccess(res, 'Leave application cancelled successfully.', { leave });
  } catch (error) {
    return sendError(res, 'Server error', 500, error);
  }
};

/**
 * Returns approved leaves active on a specific date for roster pre-marking.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const getActiveLeavesOnDate = async (req, res) => {
  try {
    const { date, className, sectionName, classRoomId, type = 'student' } = req.query;

    if (!date) {
      return sendBadRequest(res, 'Date parameter is required.');
    }

    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    const dEnd = new Date(date);
    dEnd.setHours(23, 59, 59, 999);

    let activeLeaves = [];

    if (checkFallback()) {
      const all = FallbackDb.find('leaveRequests') || [];
      activeLeaves = all.filter((l) => {
        if (l.status !== 'approved') return false;
        const s = new Date(l.startDate);
        s.setHours(0, 0, 0, 0);
        const e = new Date(l.endDate);
        e.setHours(23, 59, 59, 999);

        if (d < s || d > e) return false;

        if (type === 'student') {
          if (l.applicantModel !== 'Student') return false;
          if (classRoomId && String(l.classRoomId) !== String(classRoomId)) return false;
          if (className && l.className !== className) return false;
          if (sectionName && l.sectionName !== sectionName) return false;
        } else {
          if (l.applicantModel === 'Student') return false;
        }

        return true;
      });
    } else {
      const filter = {
        status: 'approved',
        startDate: { $lte: dEnd },
        endDate: { $gte: d },
      };

      if (type === 'student') {
        filter.applicantModel = 'Student';
        if (classRoomId && isValidObjectId(classRoomId)) filter.classRoomId = classRoomId;
        if (className) filter.className = className;
        if (sectionName) filter.sectionName = sectionName;
      } else {
        filter.applicantModel = { $in: ['Teacher', 'User'] };
      }

      activeLeaves = await LeaveRequest.find(filter);
    }

    const payload = {
      date,
      count: activeLeaves.length,
      leaves: activeLeaves.map((l) => ({
        leaveId: l._id || l.id,
        leaveCode: l.leaveCode,
        applicantId: l.applicantId,
        applicantName: l.applicantName,
        rollNumber: l.rollNumber,
        admissionNumber: l.admissionNumber,
        employeeId: l.employeeId,
        category: l.category,
        isHalfDay: l.isHalfDay,
        halfDaySession: l.halfDaySession,
        reason: l.reason,
      })),
    };
    return sendSuccess(res, undefined, payload, 200, payload);
  } catch (error) {
    return sendError(res, 'Server error', 500, error);
  }
};
function isOwnApplicant(req, applicant) {
  const inputs = [idOf(req.user), idOf(req.user?.profileId)].filter(Boolean);
  return inputs.some((id) => id === idOf(applicant.user) || id === idOf(applicant.applicantId));
}

async function canReviewApplicant(req, applicant) {
  const scope = req.roleAccess?.workflowSettings?.leaveApprovalScope;
  const student = applicant.applicantModel === 'Student' || applicant.applicantRole === 'student';
  if (scope === 'all') return true;
  if (scope === 'all_students') return student;
  if (scope === 'staff_and_teachers') return !student;
  if (scope !== 'class_students' || !student) return false;

  const store = readProcurement(req);
  const teacher = await teacherForAccount(store, req);
  const enrollment = applicant.classRoomId
    ? null
    : await findScopedEnrollment(req, applicant.applicantId);
  const classroomId = idOf(applicant.classRoomId || enrollment?.classRoomId);
  if (!teacher || !classroomId) return false;
  const room = await store.get('classRooms', classroomId);
  return Boolean(room && idOf(room.classTeacherId) === idOf(teacher));
}
