import bcrypt from 'bcryptjs';
import { checkFallback } from '../config/db.js';
import PasswordChangeRequest from '../models/PasswordChangeRequest.js';
import Student from '../models/Student.js';
import Teacher from '../models/Teacher.js';
import User from '../models/User.js';
import {
  allowsRoleAccess,
  canManageTargetRole,
  getRoleRank,
  normalizeRole,
} from './roleAccessService.js';
import { FallbackDb } from './dbFallback.js';
import {
  notifyDirectPasswordReset,
  notifyOwnPasswordChanged,
  notifyPasswordRequestCancelled,
  notifyPasswordRequestReviewed,
  notifyPasswordRequestSubmitted,
} from './notifications/passwordSecurityNotifications.js';
import { getAcademicScope } from '../utils/academicScope.js';
import { logActivity } from '../utils/activityLogger.js';
import { isValidObjectId } from '../utils/commonUtil.js';

export { canManageTargetRole, getRoleRank };

const inFlightSubmissions = new Set();

function createServiceError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function getSchoolId(req) {
  return String(req.schoolId || req.user?.schoolId || '')
    .trim()
    .toUpperCase();
}

function getActorId(req) {
  return String(req.user?.id || req.user?._id || '');
}

function sameSchool(record, schoolId) {
  if (!schoolId) return true;
  return (
    String(record?.schoolId || '')
      .trim()
      .toUpperCase() === schoolId
  );
}

function plainObject(doc) {
  if (!doc) return null;
  return typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
}

export function sanitizePasswordRequest(
  doc,
  { actorId = '', actorRole = '', canReview = false, viewScope = 'school_wide' } = {}
) {
  const raw = plainObject(doc);
  if (!raw) return null;
  const { requestedPassword, ...rest } = raw;
  const id = String(rest._id || rest.id || '');
  const isOwnRequest = Boolean(actorId && String(rest.userId) === String(actorId));
  const isPending = rest.status === 'pending';

  return {
    ...rest,
    _id: id,
    id,
    userRole: normalizeRole(rest.userRole || 'student'),
    hasRequestedPassword: Boolean(requestedPassword && requestedPassword !== '••••••••'),
    isOwnRequest,
    canApproveOrReject: Boolean(
      canReview &&
      isPending &&
      !isOwnRequest &&
      canManageTargetRole(actorRole, rest.userRole, { viewScope })
    ),
    canCancel: Boolean(isOwnRequest && isPending),
  };
}

export async function findAccountForSchool(schoolId, accountId, preferredModel = null) {
  const targetId = String(accountId || '').trim();
  if (!targetId) return null;

  const order = preferredModel === 'Student' ? ['Student', 'User'] : ['User', 'Student'];

  if (checkFallback()) {
    for (const modelName of order) {
      const collection = modelName === 'Student' ? 'students' : 'users';
      const rows = FallbackDb.find(collection) || [];
      const found = rows.find(
        (item) =>
          (String(item.id || '') === targetId || String(item._id || '') === targetId) &&
          sameSchool(item, schoolId)
      );
      if (found) return { model: modelName, doc: found };
    }
    return null;
  }

  if (!isValidObjectId(targetId)) return null;

  for (const modelName of order) {
    if (modelName === 'Student') {
      const doc = await Student.findOne({ _id: targetId, schoolId });
      if (doc) return { model: 'Student', doc };
    } else {
      const doc = await User.findOne({ _id: targetId, schoolId });
      if (doc) return { model: 'User', doc };
    }
  }
  return null;
}

export async function verifyAccountCurrentPassword(doc, currentPassword) {
  if (!doc || typeof currentPassword !== 'string' || !currentPassword) return false;
  if (doc.password && (doc.password.startsWith('$2a$') || doc.password.startsWith('$2b$') || doc.password.startsWith('$2y$'))) {
    try {
      return await bcrypt.compare(currentPassword, doc.password);
    } catch {
      return false;
    }
  }
  if (checkFallback() || typeof doc.comparePassword !== 'function') {
    return Boolean(
      (doc.password && currentPassword === doc.password) ||
      (doc.tempPassword && currentPassword === doc.tempPassword)
    );
  }
  return doc.comparePassword(currentPassword);
}

export async function updateAccountPassword({
  schoolId,
  accountId,
  preferredModel = null,
  newPassword,
  forcePasswordChange = false,
}) {
  const found = await findAccountForSchool(schoolId, accountId, preferredModel);
  if (!found) return null;

  const { model, doc } = found;
  const id = String(doc._id || doc.id);

  if (checkFallback()) {
    const collection = model === 'Student' ? 'students' : 'users';
    const updated = FallbackDb.update(collection, id, {
      password: newPassword,
      tempPassword: newPassword,
      forcePasswordChange: Boolean(forcePasswordChange),
      failedLoginAttempts: 0,
      lockUntil: null,
    });
    return { model, doc: updated || doc };
  }

  if (model === 'Student') {
    const salt = await bcrypt.genSalt(10);
    doc.password = await bcrypt.hash(newPassword, salt);
    doc.tempPassword = newPassword;
  } else {
    // Assign raw password; UserSchema.pre('save') hashes non-teacher accounts and sets tempPassword.
    doc.password = newPassword;
  }
  doc.forcePasswordChange = Boolean(forcePasswordChange);
  doc.failedLoginAttempts = 0;
  doc.lockUntil = null;
  await doc.save();

  return { model, doc };
}

async function enrichRequesterMetadata(req, schoolId, userId, role) {
  if (role === 'student') {
    let std = null;
    if (checkFallback()) {
      const students = (FallbackDb.find('students') || []).filter((s) => sameSchool(s, schoolId));
      std =
        students.find((s) => String(s._id || s.id) === userId) ||
        students.find(
          (s) =>
            req.user.email &&
            String(s.email || '').toLowerCase() === String(req.user.email).toLowerCase()
        ) ||
        students.find(
          (s) => req.user.admissionNumber && s.admissionNumber === req.user.admissionNumber
        );
    } else {
      std = await Student.findOne({
        schoolId,
        $or: [
          ...(isValidObjectId(userId) ? [{ _id: userId }, { user: userId }] : []),
          ...(req.user.email ? [{ email: req.user.email }] : []),
          ...(req.user.admissionNumber ? [{ admissionNumber: req.user.admissionNumber }] : []),
        ],
      }).lean();
    }

    return {
      targetModel: 'Student',
      admissionNumber: std?.admissionNumber || req.user.admissionNumber || '',
      className: std?.className || std?.class || '',
      sectionName: std?.sectionName || std?.section || '',
      employeeId: '',
      designation: '',
      department: '',
    };
  }

  let teacher = null;
  if (!req.user.employeeId || !req.user.department || !req.user.designation) {
    try {
      if (checkFallback()) {
        const teachers = (FallbackDb.find('teachers') || []).filter((t) => sameSchool(t, schoolId));
        teacher =
          teachers.find((t) => String(t.user || '') === userId) ||
          teachers.find(
            (t) =>
              req.user.email &&
              String(t.email || '').toLowerCase() === String(req.user.email).toLowerCase()
          );
      } else {
        teacher = await Teacher.findOne({
          schoolId,
          $or: [
            ...(isValidObjectId(userId) ? [{ user: userId }] : []),
            ...(req.user.email ? [{ email: req.user.email }] : []),
          ],
        }).lean();
      }
    } catch {
      // Optional metadata enrichment only
    }
  }

  return {
    targetModel: 'User',
    admissionNumber: '',
    className: '',
    sectionName: '',
    employeeId: req.user.employeeId || teacher?.employeeId || '',
    designation: req.user.designation || teacher?.designation || '',
    department: req.user.department || teacher?.department || '',
  };
}

export async function changeOwnPassword({ req, currentPassword, newPassword }) {
  if (!currentPassword || !newPassword) {
    throw createServiceError(400, 'Both current password and new password are required.');
  }
  if (typeof newPassword !== 'string' || newPassword.length < 6) {
    throw createServiceError(400, 'New password must be at least 6 characters long.');
  }
  if (currentPassword === newPassword) {
    throw createServiceError(400, 'New password must be different from your current password.');
  }

  const schoolId = getSchoolId(req);
  const userId = getActorId(req);
  const role = normalizeRole(req.user?.role);
  const preferredModel = role === 'student' ? 'Student' : 'User';

  const found = await findAccountForSchool(schoolId, userId, preferredModel);
  if (!found) {
    throw createServiceError(404, 'User account not found.');
  }

  const isMatch = await verifyAccountCurrentPassword(found.doc, currentPassword);
  if (!isMatch) {
    throw createServiceError(401, 'Current password is incorrect.');
  }

  await updateAccountPassword({
    schoolId,
    accountId: userId,
    preferredModel: found.model,
    newPassword,
    forcePasswordChange: false,
  });

  await logActivity({
    schoolId,
    userId,
    action: 'CHANGE_PASSWORD',
    module: 'profile',
    recordId: userId,
    details: `${req.user?.email || req.user?.username || userId} changed their own password`,
    ipAddress: req.ip,
    userAgent: req.headers?.['user-agent'],
  });

  await notifyOwnPasswordChanged({
    schoolId,
    sessionId: getAcademicScope()?.sessionId || null,
    account: {
      userId,
      targetModel: found.model,
      role,
      name: req.user?.name || req.user?.username || found.doc?.name || 'User',
      email: req.user?.email || found.doc?.email || '',
    },
    actor: {
      userId,
      role,
      name: req.user?.name || req.user?.username || 'User',
      email: req.user?.email || '',
    },
  });
}

export async function submitPasswordRequest({ req, newPassword, notes }) {
  if (typeof newPassword !== 'string' || newPassword.trim().length < 6) {
    throw createServiceError(400, 'New password must be at least 6 characters long.');
  }
  const cleanNotes = typeof notes === 'string' ? notes.trim() : '';
  if (!cleanNotes) {
    throw createServiceError(
      400,
      'Please provide a reason or note for this password change request.'
    );
  }

  const schoolId = getSchoolId(req);
  const userId = getActorId(req);
  const userRole = normalizeRole(req.user?.role || 'student');
  const userName = req.user?.name || req.user?.username || 'User';
  const candidateIds = [
    ...new Set(
      [userId, req.user?.user, req.user?.profileId]
        .map((v) => String(v || '').trim())
        .filter(Boolean)
    ),
  ];
  const lockKey = `${schoolId}:${userId}`;

  if (inFlightSubmissions.has(lockKey)) {
    throw createServiceError(
      409,
      'A password change request is already being submitted. Only one active request is allowed at a time.'
    );
  }
  inFlightSubmissions.add(lockKey);

  try {
    if (checkFallback()) {
      const existingPending = (FallbackDb.find('passwordRequests') || []).find(
        (r) =>
          sameSchool(r, schoolId) &&
          candidateIds.includes(String(r.userId)) &&
          r.status === 'pending'
      );
      if (existingPending) {
        throw createServiceError(
          409,
          'You already have an active pending password change request. Only one request is allowed at a time — wait for review or cancel it first.'
        );
      }
    } else {
      const objectCandidateIds = candidateIds.filter((id) => isValidObjectId(id));
      const existingPending = await PasswordChangeRequest.findOne({
        schoolId,
        userId: { $in: objectCandidateIds.length ? objectCandidateIds : [userId] },
        status: 'pending',
      }).lean();
      if (existingPending) {
        throw createServiceError(
          409,
          'You already have an active pending password change request. Only one request is allowed at a time — wait for review or cancel it first.'
        );
      }
    }

    const meta = await enrichRequesterMetadata(req, schoolId, userId, userRole);

    const payload = {
      schoolId,
      userId,
      targetModel: meta.targetModel,
      userName,
      userEmail: req.user?.email || '',
      userRole,
      admissionNumber: meta.admissionNumber,
      employeeId: meta.employeeId,
      designation: meta.designation,
      department: meta.department,
      className: meta.className,
      sectionName: meta.sectionName,
      requestedPassword: newPassword,
      notes: cleanNotes,
      actionType: 'request',
      status: 'pending',
      historyLog: [
        {
          action: 'REQUEST_SUBMITTED',
          performedBy: userName,
          performedById: userId,
          timestamp: new Date(),
          notes: cleanNotes,
        },
      ],
    };

    const createdRequest = checkFallback()
      ? FallbackDb.create('passwordRequests', payload)
      : await PasswordChangeRequest.create(payload);

    await logActivity({
      schoolId,
      userId,
      action: 'REQUEST_PASSWORD_CHANGE',
      module: 'profile',
      recordId: String(createdRequest._id || createdRequest.id),
      details: `${userName} (${userRole}) submitted a password change request`,
      ipAddress: req.ip,
      userAgent: req.headers?.['user-agent'],
    });

    await notifyPasswordRequestSubmitted({
      schoolId,
      sessionId: getAcademicScope()?.sessionId || null,
      request: createdRequest,
      actor: {
        userId,
        role: userRole,
        name: userName,
      },
    });

    return sanitizePasswordRequest(createdRequest, { actorId: userId, actorRole: userRole });
  } finally {
    inFlightSubmissions.delete(lockKey);
  }
}

export async function listPasswordRequests({ req, filters = {} }) {
  const schoolId = getSchoolId(req);
  const actorId = getActorId(req);
  const actorRole = normalizeRole(req.user?.role);
  const canReview = allowsRoleAccess(req.roleAccess, 'profile', 'REVIEW_PASSWORD_REQUESTS');
  const canDirectReset = allowsRoleAccess(req.roleAccess, 'profile', 'DIRECT_PASSWORD_RESET');
  const viewScope = req.roleAccess?.viewScope || 'school_wide';
  const isPrivilegedViewer = canReview || canDirectReset;

  let scopedList = [];
  if (checkFallback()) {
    scopedList = (FallbackDb.find('passwordRequests') || []).filter((r) => sameSchool(r, schoolId));
  } else {
    scopedList = await PasswordChangeRequest.find({ schoolId }).sort({ createdAt: -1 }).lean();
  }

  scopedList = scopedList.filter((r) => {
    const isOwn = String(r.userId) === actorId;
    if (!isPrivilegedViewer) return isOwn;
    if (actorRole === 'super-admin') return true;
    return isOwn || canManageTargetRole(actorRole, r.userRole, { viewScope });
  });

  const stats = {
    total: scopedList.length,
    pending: scopedList.filter((r) => r.status === 'pending').length,
    approved: scopedList.filter((r) => r.status === 'approved').length,
    rejected: scopedList.filter((r) => r.status === 'rejected').length,
    cancelled: scopedList.filter((r) => r.status === 'cancelled').length,
  };

  let filtered = scopedList;
  const { status, role, actionType, search } = filters;

  if (status && status !== 'all') {
    filtered = filtered.filter((r) => r.status === status);
  }
  if (role && role !== 'all') {
    const normFilter = normalizeRole(role);
    if (normFilter === 'staff') {
      filtered = filtered.filter((r) => normalizeRole(r.userRole) !== 'student');
    } else {
      filtered = filtered.filter((r) => normalizeRole(r.userRole) === normFilter);
    }
  }
  if (actionType && actionType !== 'all') {
    filtered = filtered.filter((r) => (r.actionType || 'request') === actionType);
  }
  if (search && String(search).trim()) {
    const q = String(search).trim().toLowerCase();
    filtered = filtered.filter((r) =>
      [
        r.userName,
        r.userEmail,
        r.userRole,
        r.admissionNumber,
        r.employeeId,
        r.className,
        r.sectionName,
        r.department,
        r.designation,
        r.notes,
        r.adminNotes,
        r.reviewedByName,
      ].some((v) =>
        String(v || '')
          .toLowerCase()
          .includes(q)
      )
    );
  }

  filtered.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

  const requests = filtered.map((r) =>
    sanitizePasswordRequest(r, { actorId, actorRole, canReview, viewScope })
  );

  return { requests, stats };
}

export async function reviewPasswordRequest({ req, requestId, action, adminNotes }) {
  if (!['approve', 'reject'].includes(action)) {
    throw createServiceError(400, "Invalid action. Must be 'approve' or 'reject'.");
  }

  const schoolId = getSchoolId(req);
  const reviewerId = getActorId(req);
  const actorRole = normalizeRole(req.user?.role);
  const reviewerName = req.user?.name || req.user?.username || actorRole;
  const viewScope = req.roleAccess?.viewScope || 'school_wide';
  const cleanNotes = typeof adminNotes === 'string' ? adminNotes.trim() : '';

  if (!checkFallback() && !isValidObjectId(requestId)) {
    throw createServiceError(404, 'Password change request not found.');
  }

  const request = checkFallback()
    ? (FallbackDb.find('passwordRequests') || []).find(
        (r) =>
          (String(r.id || '') === String(requestId) || String(r._id || '') === String(requestId)) &&
          sameSchool(r, schoolId)
      )
    : await PasswordChangeRequest.findOne({ _id: requestId, schoolId });

  if (!request) {
    throw createServiceError(404, 'Password change request not found.');
  }
  if (request.status !== 'pending') {
    throw createServiceError(400, `Request has already been ${request.status}.`);
  }
  if (String(request.userId) === reviewerId) {
    throw createServiceError(403, 'You cannot approve or reject your own password change request.');
  }
  if (!canManageTargetRole(actorRole, request.userRole, { viewScope })) {
    throw createServiceError(
      403,
      `Your role cannot review password requests for ${request.userRole || 'this'} accounts.`
    );
  }

  const defaultRemark =
    action === 'approve' ? `Approved by ${reviewerName}` : `Rejected by ${reviewerName}`;
  const finalRemark = cleanNotes || defaultRemark;

  if (action === 'approve') {
    if (
      !request.requestedPassword ||
      request.requestedPassword === '••••••••' ||
      request.requestedPassword.length < 6
    ) {
      throw createServiceError(400, 'Requested password is missing or invalid.');
    }
    const preferredModel =
      request.targetModel || (normalizeRole(request.userRole) === 'student' ? 'Student' : 'User');
    const updatedAccount = await updateAccountPassword({
      schoolId,
      accountId: String(request.userId),
      preferredModel,
      newPassword: request.requestedPassword,
      forcePasswordChange: false,
    });
    if (!updatedAccount) {
      throw createServiceError(404, 'Target user account could not be found in this school.');
    }
  }

  const historyEntry = {
    action: action === 'approve' ? 'REQUEST_APPROVED' : 'REQUEST_REJECTED',
    performedBy: reviewerName,
    performedById: reviewerId,
    timestamp: new Date(),
    notes: finalRemark,
  };

  let updatedRequest;
  if (checkFallback()) {
    const nextHistory = [
      ...(request.historyLog || []),
      { ...historyEntry, timestamp: historyEntry.timestamp.toISOString() },
    ];
    updatedRequest = FallbackDb.update('passwordRequests', String(request.id || request._id), {
      status: action === 'approve' ? 'approved' : 'rejected',
      requestedPassword: '••••••••',
      reviewedBy: reviewerId,
      reviewedByName: reviewerName,
      reviewedAt: new Date().toISOString(),
      adminNotes: finalRemark,
      historyLog: nextHistory,
    });
  } else {
    if (!Array.isArray(request.historyLog)) request.historyLog = [];
    request.historyLog.push(historyEntry);
    request.status = action === 'approve' ? 'approved' : 'rejected';
    request.requestedPassword = '••••••••';
    request.reviewedBy = reviewerId;
    request.reviewedByName = reviewerName;
    request.reviewedAt = new Date();
    request.adminNotes = finalRemark;
    await request.save();
    updatedRequest = request;
  }

  await logActivity({
    schoolId,
    userId: reviewerId,
    action:
      action === 'approve' ? 'APPROVE_PASSWORD_CHANGE_REQUEST' : 'REJECT_PASSWORD_CHANGE_REQUEST',
    module: 'profile',
    recordId: String(request._id || request.id),
    details: `${reviewerName} ${action === 'approve' ? 'approved' : 'rejected'} password request for ${request.userName} (${request.userRole})`,
    ipAddress: req.ip,
    userAgent: req.headers?.['user-agent'],
  });

  await notifyPasswordRequestReviewed({
    schoolId,
    sessionId: getAcademicScope()?.sessionId || null,
    request: updatedRequest,
    action,
    reviewer: {
      userId: reviewerId,
      role: actorRole,
      name: reviewerName,
    },
    adminNotes: finalRemark,
  });

  return sanitizePasswordRequest(updatedRequest, {
    actorId: reviewerId,
    actorRole,
    canReview: true,
    viewScope,
  });
}

export async function cancelPasswordRequest({ req, requestId }) {
  const schoolId = getSchoolId(req);
  const actorId = getActorId(req);
  const actorRole = normalizeRole(req.user?.role);
  const actorName = req.user?.name || req.user?.username || 'User';

  if (!checkFallback() && !isValidObjectId(requestId)) {
    throw createServiceError(404, 'Password change request not found.');
  }

  const request = checkFallback()
    ? (FallbackDb.find('passwordRequests') || []).find(
        (r) =>
          (String(r.id || '') === String(requestId) || String(r._id || '') === String(requestId)) &&
          sameSchool(r, schoolId)
      )
    : await PasswordChangeRequest.findOne({ _id: requestId, schoolId });

  if (!request) {
    throw createServiceError(404, 'Password change request not found.');
  }
  if (String(request.userId) !== actorId) {
    throw createServiceError(403, 'You can only cancel your own password change requests.');
  }
  if (request.status !== 'pending') {
    throw createServiceError(400, `Cannot cancel a request that is already ${request.status}.`);
  }

  const historyEntry = {
    action: 'REQUEST_CANCELLED',
    performedBy: actorName,
    performedById: actorId,
    timestamp: new Date(),
    notes: 'Cancelled by requester before review.',
  };

  let updated;
  if (checkFallback()) {
    updated = FallbackDb.update('passwordRequests', String(request.id || request._id), {
      status: 'cancelled',
      requestedPassword: '••••••••',
      cancelledBy: actorId,
      cancelledByName: actorName,
      cancelledAt: new Date().toISOString(),
      historyLog: [
        ...(request.historyLog || []),
        { ...historyEntry, timestamp: historyEntry.timestamp.toISOString() },
      ],
    });
  } else {
    if (!Array.isArray(request.historyLog)) request.historyLog = [];
    request.historyLog.push(historyEntry);
    request.status = 'cancelled';
    request.requestedPassword = '••••••••';
    request.cancelledBy = actorId;
    request.cancelledByName = actorName;
    request.cancelledAt = new Date();
    await request.save();
    updated = request;
  }

  await logActivity({
    schoolId,
    userId: actorId,
    action: 'CANCEL_PASSWORD_CHANGE_REQUEST',
    module: 'profile',
    recordId: String(request._id || request.id),
    details: `${actorName} cancelled their pending password change request`,
    ipAddress: req.ip,
    userAgent: req.headers?.['user-agent'],
  });

  await notifyPasswordRequestCancelled({
    schoolId,
    sessionId: getAcademicScope()?.sessionId || null,
    request: updated,
    actor: {
      userId: actorId,
      role: actorRole,
      name: actorName,
    },
  });

  return sanitizePasswordRequest(updated, { actorId, actorRole });
}

export async function searchResettableAccounts({
  req,
  search = '',
  accountType = 'all',
  role = 'all',
  limit = 15,
}) {
  const schoolId = getSchoolId(req);
  const actorId = getActorId(req);
  const actorRole = normalizeRole(req.user?.role);
  const viewScope = req.roleAccess?.viewScope || 'school_wide';
  const maxItems = Math.min(Math.max(Number(limit) || 15, 1), 50);
  const cleanSearch = String(search || '')
    .trim()
    .toLowerCase();
  const cleanRoleFilter = role && role !== 'all' ? normalizeRole(role) : 'all';

  const results = [];

  if (accountType === 'all' || accountType === 'student') {
    let students = [];
    if (checkFallback()) {
      students = (FallbackDb.find('students') || []).filter((s) => sameSchool(s, schoolId));
    } else {
      const stuQuery = { schoolId };
      if (cleanSearch) {
        const reg = new RegExp(cleanSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        stuQuery.$or = [
          { name: reg },
          { firstName: reg },
          { lastName: reg },
          { email: reg },
          { admissionNumber: reg },
          { className: reg },
          { class: reg },
        ];
      }
      students = await Student.find(stuQuery)
        .select(
          '_id name firstName lastName email admissionNumber className class sectionName section status'
        )
        .limit(maxItems * 2)
        .lean();
    }

    for (const s of students) {
      const id = String(s._id || s.id || '');
      if (!id || id === actorId) continue;
      if (!canManageTargetRole(actorRole, 'student', { viewScope })) continue;
      if (cleanRoleFilter !== 'all' && cleanRoleFilter !== 'student') continue;

      const fullName = s.name || `${s.firstName || ''} ${s.lastName || ''}`.trim() || 'Student';
      const cls = s.className || s.class || '';
      const sec = s.sectionName || s.section || '';
      if (
        cleanSearch &&
        ![fullName, s.email, s.admissionNumber, cls, sec].some((v) =>
          String(v || '')
            .toLowerCase()
            .includes(cleanSearch)
        )
      ) {
        continue;
      }

      results.push({
        id,
        targetModel: 'Student',
        name: fullName,
        email: s.email || '',
        username: s.admissionNumber ? String(s.admissionNumber).toLowerCase() : '',
        role: 'student',
        admissionNumber: s.admissionNumber || '',
        employeeId: '',
        className: cls,
        sectionName: sec,
        designation: '',
        department: '',
        isActive: s.status !== 'inactive',
      });
    }
  }

  if (accountType === 'all' || accountType === 'staff') {
    let staff = [];
    if (checkFallback()) {
      staff = (FallbackDb.find('users') || []).filter(
        (u) => sameSchool(u, schoolId) && !['student', 'parent'].includes(normalizeRole(u.role))
      );
    } else {
      const staffQuery = {
        schoolId,
        role: { $nin: ['student', 'parent'] },
      };
      if (cleanSearch) {
        const reg = new RegExp(cleanSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        staffQuery.$or = [
          { name: reg },
          { email: reg },
          { username: reg },
          { employeeId: reg },
          { designation: reg },
          { department: reg },
        ];
      }
      staff = await User.find(staffQuery)
        .select('_id name email username role employeeId designation department isActive')
        .limit(maxItems * 2)
        .lean();
    }

    for (const u of staff) {
      const id = String(u._id || u.id || '');
      const uRole = normalizeRole(u.role);
      if (!id || id === actorId) continue;
      if (!canManageTargetRole(actorRole, uRole, { viewScope })) continue;
      if (cleanRoleFilter !== 'all' && cleanRoleFilter !== uRole) continue;

      if (
        cleanSearch &&
        ![u.name, u.email, u.username, u.employeeId, u.designation, u.department, uRole].some((v) =>
          String(v || '')
            .toLowerCase()
            .includes(cleanSearch)
        )
      ) {
        continue;
      }

      results.push({
        id,
        targetModel: 'User',
        name: u.name || u.username || 'Staff',
        email: u.email || '',
        username: u.username || '',
        role: uRole,
        admissionNumber: '',
        employeeId: u.employeeId || '',
        className: '',
        sectionName: '',
        designation: u.designation || '',
        department: u.department || '',
        isActive: u.isActive !== false,
      });
    }
  }

  results.sort((a, b) => a.name.localeCompare(b.name));
  return results.slice(0, maxItems);
}

export async function executeDirectPasswordReset({
  req,
  targetUserId,
  targetModel = null,
  newPassword,
  adminNotes,
  forcePasswordChange = false,
}) {
  if (!targetUserId || typeof newPassword !== 'string' || newPassword.length < 6) {
    throw createServiceError(
      400,
      'Target account and valid password (minimum 6 characters) are required.'
    );
  }

  const schoolId = getSchoolId(req);
  const actorId = getActorId(req);
  const actorRole = normalizeRole(req.user?.role);
  const reviewerName = req.user?.name || req.user?.username || actorRole;
  const viewScope = req.roleAccess?.viewScope || 'school_wide';

  if (String(targetUserId) === actorId) {
    throw createServiceError(400, 'Use the Change My Password option to update your own password.');
  }

  const found = await findAccountForSchool(schoolId, targetUserId, targetModel);
  if (!found) {
    throw createServiceError(404, 'Target account not found in this school.');
  }

  const targetRole = normalizeRole(
    found.doc.role || (found.model === 'Student' ? 'student' : 'teacher')
  );
  if (!canManageTargetRole(actorRole, targetRole, { viewScope })) {
    throw createServiceError(
      403,
      `Your role cannot directly reset passwords for ${targetRole} accounts.`
    );
  }

  const updated = await updateAccountPassword({
    schoolId,
    accountId: String(found.doc._id || found.doc.id),
    preferredModel: found.model,
    newPassword,
    forcePasswordChange: Boolean(forcePasswordChange),
  });

  const target = plainObject(updated.doc);
  const targetId = String(target._id || target.id);
  const cleanNotes =
    typeof adminNotes === 'string' && adminNotes.trim()
      ? adminNotes.trim()
      : `Password directly updated by ${reviewerName}`;

  const historyPayload = {
    schoolId,
    userId: targetId,
    targetModel: found.model,
    userName: target.name || target.username || 'User',
    userEmail: target.email || '',
    userRole: targetRole,
    admissionNumber: found.model === 'Student' ? target.admissionNumber || '' : '',
    employeeId: found.model === 'User' ? target.employeeId || '' : '',
    designation: found.model === 'User' ? target.designation || '' : '',
    department: found.model === 'User' ? target.department || '' : '',
    className: found.model === 'Student' ? target.className || target.class || '' : '',
    sectionName: found.model === 'Student' ? target.sectionName || target.section || '' : '',
    requestedPassword: '••••••••',
    notes: forcePasswordChange
      ? 'Direct Administrative Reset (Force password change on login)'
      : 'Direct Administrative Reset',
    actionType: 'direct_admin_reset',
    status: 'approved',
    reviewedBy: actorId,
    reviewedByName: reviewerName,
    reviewedAt: new Date(),
    adminNotes: cleanNotes,
    historyLog: [
      {
        action: 'DIRECT_RESET_BY_ADMIN',
        performedBy: reviewerName,
        performedById: actorId,
        timestamp: new Date(),
        notes: cleanNotes,
      },
    ],
  };

  const logDoc = checkFallback()
    ? FallbackDb.create('passwordRequests', historyPayload)
    : await PasswordChangeRequest.create(historyPayload);

  await logActivity({
    schoolId,
    userId: actorId,
    action: 'DIRECT_PASSWORD_RESET',
    module: 'profile',
    recordId: targetId,
    details: `${reviewerName} directly reset password for ${target.name || target.email} (${targetRole})`,
    ipAddress: req.ip,
    userAgent: req.headers?.['user-agent'],
  });

  await notifyDirectPasswordReset({
    schoolId,
    sessionId: getAcademicScope()?.sessionId || null,
    request: logDoc,
    target: {
      userId: targetId,
      targetModel: found.model,
      role: targetRole,
      name: target.name || target.username || 'User',
      email: target.email || '',
    },
    reviewer: {
      userId: actorId,
      role: actorRole,
      name: reviewerName,
    },
    forcePasswordChange: Boolean(forcePasswordChange),
    adminNotes: cleanNotes,
  });

  return {
    request: sanitizePasswordRequest(logDoc, { actorId, actorRole }),
    targetName: target.name || target.email || target.username,
    targetRole,
  };
}
