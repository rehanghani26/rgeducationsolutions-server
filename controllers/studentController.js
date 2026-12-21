// 1. External packages
import mongoose from 'mongoose';

// 2. Configuration
import { checkFallback } from '../config/db.js';
import { getPresignedUrl, getStoredFileId, uploadManagedFile } from '../config/s3.js';

// 3. Helpers
import {
  AADHAAR_FOLDER,
  DOCUMENT_FOLDER,
  PHOTO_FOLDER,
  STUDENT_SEARCH_FIELDS,
  buildDefaultUserDetails,
  buildStudentPayload,
  createOrLinkParent,
  deleteSingleStudent,
  enrichStudent,
  findStudentByIdOrAdmission,
  getActiveAcademicSession,
  normalizeStudentDocuments,
  recordStudentActivity,
  resolveClass,
  resolveManagedFileField,
  resolveSection,
  resolveStudentFileUrls,
  sanitizeStudentUpdateData,
  shouldUseFallbackForId,
  syncStudentParentOnUpdate,
} from '../helpers/studentHelper.js';

// 4. Models
import AcademicSession from '../models/AcademicSession.js';
import Parent from '../models/Parent.js';
import Student from '../models/Student.js';
import StudentSessionHistory from '../models/StudentSessionHistory.js';
import User from '../models/User.js';

// 5. Services
import { FallbackDb } from '../services/dbFallback.js';
import { getSchool, readProcurement } from '../services/procurementStore.js';
import { allowsRoleAccess, normalizeRole } from '../services/roleAccessService.js';
import {
  consumeStudentEmailCode,
  issueStudentEmailCode,
} from '../services/studentEmailVerification.js';
import {
  changeStudentStatus,
  createEnrolledStudent,
  findScopedEnrollment,
  scopedStudentRoster,
  updateEnrolledStudent,
} from '../services/studentEnrollmentService.js';

// 6. Utilities
import { formatSectionName, normalizeClassName, normalizeSectionName } from '../utils/academicClass.js';
import { academicError, getAcademicScope } from '../utils/academicScope.js';
import { getRecordActivity } from '../utils/activityLogger.js';
import {
  generateSecurePassword,
  isValidEmail,
  normalizeEmail,
} from '../utils/commonUtil.js';
import { paginateArray, paginateResult, parsePagination } from '../utils/paginateQuery.js';
import {
  sendBadRequest,
  sendError,
  sendNotFound,
  sendSuccess,
} from '../utils/responseUtil.js';
import {
  isStudentUnavailable,
  isStudentVisible,
  studentVisibilityFilter,
} from '../utils/studentStatus.js';
import {
  buildClassRegex,
  compareStudentField,
  getNextClass,
  getPrevClass,
  getStudentRecordId,
  isCorruptedString,
  isCorruptedStudent,
  isStudentLegacyValue,
  parseClassSectionQuery,
  studentRosterCsv,
  studentRosterFields,
} from '../utils/studentUtil.js';

// Note: JavaScript uses `//` for inline comments; `#` is reserved syntax and causes a SyntaxError.
// Controller exports are ordered from smallest to largest.

// Deactivate student status by delegating to updateStudent.
//
// Route: PATCH /api/students/:id/deactivate
export const deactivateStudent = async (req, res) => {
  req.body.status = 'inactive';
  return updateStudent(req, res);
};

// Update student enrollment status (active, hold, transferred).
//
// Route: PATCH /api/students/:id/status
export async function updateStudentStatus(req, res) {
  try {
    const result = await changeStudentStatus(req, req.params.id, req.body || {});
    return sendSuccess(res, 'Student status updated.', result);
  } catch (error) {
    return sendError(
      res,
      error.statusCode ? error.message : 'Student status could not be updated.',
      error.statusCode || 500,
      error
    );
  }
}

// Permanently delete a student and linked user account.
//
// Route: DELETE /api/students/:id
export const deleteStudent = async (req, res) => {
  try {
    const { id } = req.params;
    const { deleted, studentName } = await deleteSingleStudent(id, true);
    if (!deleted) return sendNotFound(res, 'Student not found');

    await recordStudentActivity(req, 'DELETE', `Deleted student ${studentName}`, id);

    return res.json({
      success: true,
      message: 'Student and linked user account deleted successfully',
    });
  } catch (error) {
    return sendError(res, 'Server error', 500, error);
  }
};

// Bulk delete multiple students by ID list.
//
// Route: POST /api/students/bulk-delete
export const bulkDeleteStudents = async (req, res) => {
  try {
    const { ids = [] } = req.body;
    if (!ids.length) return sendBadRequest(res, 'No student IDs provided');

    let deleted = 0;
    for (const id of ids) {
      const result = await deleteSingleStudent(id, false);
      if (result.deleted) deleted++;
    }

    await recordStudentActivity(req, 'BULK', `Bulk deleted ${deleted} students`, '', { ids });

    return res.json({
      success: true,
      message: `${deleted} students deleted`,
      deleted,
    });
  } catch (error) {
    return sendError(res, 'Server error', 500, error);
  }
};

// Retrieve audit log activity and login history for a student.
//
// Route: GET /api/students/:id/activity
export const getStudentActivity = async (req, res) => {
  try {
    const { id } = req.params;
    const logs = await getRecordActivity('students', id);
    let loginHistory = [];

    const student = shouldUseFallbackForId(id)
      ? await findStudentByIdOrAdmission(id)
      : await Student.findById(id).populate('user', 'loginHistory lastLogin');

    if (student) {
      loginHistory = student.loginHistory || [];
      // Fall back to linked user login history only when student record has none.
      if (!loginHistory.length && student.user) {
        const user = checkFallback() ? FallbackDb.findById('users', student.user) : student.user;
        loginHistory = user?.loginHistory || [];
      }
    }

    return res.json({ success: true, logs, loginHistory });
  } catch (error) {
    return sendError(res, 'Server error', 500, error);
  }
};

// Dispatch a 6-digit email OTP for student email verification.
//
// Route: POST /api/students/send-email-otp
export const sendStudentEmailOtp = async (req, res) => {
  try {
    const { email, name } = req.body;
    if (!email || !email.trim()) {
      return sendBadRequest(res, 'Email address is required');
    }

    const normalizedEmail = normalizeEmail(email);
    if (!isValidEmail(normalizedEmail) || /[,;<>"\s]/.test(normalizedEmail)) {
      return sendBadRequest(res, 'Please provide a valid email address');
    }

    await issueStudentEmailCode({
      schoolId: req.user.schoolId,
      email: normalizedEmail,
      name: (name || '').trim() || 'Student',
    });

    return res.json({
      success: true,
      message: `A 6-digit verification code was sent to ${normalizedEmail}`,
      email: normalizedEmail,
    });
  } catch (error) {
    return sendError(
      res,
      error.message || 'Failed to send verification code',
      error.statusCode || 500
    );
  }
};

// Retrieve student login credentials for administrator view/print.
//
// Route: GET /api/students/:id/credentials
export const getStudentCredentials = async (req, res) => {
  try {
    const { id } = req.params;
    const student = await findStudentByIdOrAdmission(id);
    let userRecord = null;

    if (student?.user) {
      userRecord = shouldUseFallbackForId(id)
        ? FallbackDb.findById('users', student.user)
        : await User.findById(student.user);
    }

    const username = userRecord?.username || student?.admissionNumber || id;
    const email = userRecord?.email || student?.email || '';
    const isHashed = (value) =>
      typeof value === 'string' && (value.startsWith('$2a$') || value.startsWith('$2b$'));
    // Never expose bcrypt hashes as printable credentials.
    const rawPassword = student?.tempPassword || student?.password || '';
    const password = isHashed(rawPassword) ? '' : rawPassword;

    return res.json({
      success: true,
      credentials: {
        username,
        email,
        password,
        name: student?.name || username,
        admissionNumber: student?.admissionNumber || username,
      },
    });
  } catch (error) {
    return sendError(res, 'Server error', 500, error);
  }
};

// Check whether recent promotions are eligible for rollback (last 24 hours).
//
// Route: GET /api/students/promotion-status
export const getPromotionStatus = async (_req, res) => {
  try {
    const maxHours = 24;
    const cutoffMs = Date.now() - maxHours * 60 * 60 * 1000;
    let activePromotionsCount = 0;

    if (checkFallback()) {
      for (const student of FallbackDb.find('students')) {
        for (const entry of student.promotionHistory || []) {
          const entryMs = entry.promotedAt ? new Date(entry.promotedAt).getTime() : 0;
          if (
            !Number.isNaN(entryMs) &&
            entryMs >= cutoffMs &&
            !['rolled_back', 'demote'].includes(entry.action)
          ) {
            activePromotionsCount++;
          }
        }
      }
    } else {
      activePromotionsCount = await Student.countDocuments({
        promotionHistory: {
          $elemMatch: {
            promotedAt: { $gte: new Date(cutoffMs) },
            action: { $nin: ['rolled_back', 'demote'] },
          },
        },
      });
    }

    return res.json({
      success: true,
      canRollback: activePromotionsCount > 0,
      activePromotionsCount,
    });
  } catch (error) {
    return sendError(res, 'Failed to get promotion status', 500, error);
  }
};

// Reset a student account password.
//
// Route: PATCH /api/students/:id/reset-password
export const resetStudentPassword = async (req, res) => {
  try {
    const { id } = req.params;
    const password = req.body.generateRandomPassword
      ? generateSecurePassword('Std@')
      : req.body.password || '';
    if (password.length < 6) {
      return sendBadRequest(res, 'Password must be at least 6 characters');
    }

    const student = await findStudentByIdOrAdmission(id);
    if (!student) return sendNotFound(res, 'Student not found');

    const patch = {
      password,
      tempPassword: password,
      forcePasswordChange: Boolean(req.body.forcePasswordChange),
      failedLoginAttempts: 0,
      lockUntil: null,
    };

    if (checkFallback()) {
      FallbackDb.update('students', getStudentRecordId(student), patch);
    } else {
      Object.assign(student, patch);
      await student.save();
    }

    return res.json({
      success: true,
      message: 'Student password reset successfully',
      account: {
        admissionNumber: student.admissionNumber || '',
        email: student.email || '',
        temporaryPassword: password,
      },
    });
  } catch (error) {
    return sendError(res, error.message || 'Server error', error.statusCode || 500, error);
  }
};

// Upload student photo, Aadhaar PDF, or supporting document to S3.
//
// Route: POST /api/students/upload-file
export const uploadStudentFile = async (req, res) => {
  try {
    if (!req.file) return sendBadRequest(res, 'No file uploaded');
    if (req.file.size > 1024 * 1024) {
      return sendBadRequest(res, 'File size must not exceed 1MB');
    }

    const isPdf =
      req.file.mimetype === 'application/pdf' ||
      Boolean(req.file.originalname?.toLowerCase().endsWith('.pdf'));
    const uploadType = req.body.type || (isPdf ? 'aadhaar' : 'photo');
    const folderMap = {
      photo: PHOTO_FOLDER,
      aadhaar: AADHAAR_FOLDER,
      document: DOCUMENT_FOLDER,
    };
    const folder = folderMap[uploadType];

    if (!folder || (uploadType !== 'document' && (uploadType === 'photo') === isPdf)) {
      return sendBadRequest(res, 'Choose the correct file type.');
    }

    const file = await uploadManagedFile(
      req,
      folder,
      req.file,
      isPdf ? 'application/pdf' : req.file.mimetype
    );
    const ref = { id: file.id, originalName: file.originalName };

    return res.json({
      success: true,
      message: 'File uploaded successfully',
      ...file,
      type: uploadType,
      imagesRef: uploadType === 'photo' ? ref : undefined,
      AdharRef: uploadType === 'aadhaar' ? ref : undefined,
      ref,
    });
  } catch (error) {
    return sendError(
      res,
      error.message || 'Failed to upload student file',
      error.statusCode || 500
    );
  }
};

// Export visible student roster as CSV.
//
// Route: GET /api/students/export/csv
export const exportStudents = async (req, res) => {
  try {
    const rawStudents =
      (await scopedStudentRoster(req)) ||
      (checkFallback()
        ? (await readProcurement(req).find('students')).filter(isStudentVisible)
        : await Student.find(studentVisibilityFilter)
            .select(studentRosterFields)
            .populate('parentId', 'email')
            .lean());

    let students = rawStudents;
    if (checkFallback()) {
      students = rawStudents.map((student) => ({
        ...student,
        parentId:
          student.parentId && typeof student.parentId !== 'object'
            ? FallbackDb.findById('parents', student.parentId)
            : student.parentId,
      }));
    } else {
      const missingParentIds = [
        ...new Set(
          rawStudents
            .filter(
              (student) =>
                !student.parentEmail &&
                student.parentId &&
                typeof student.parentId !== 'object' &&
                mongoose.Types.ObjectId.isValid(String(student.parentId))
            )
            .map((student) => String(student.parentId))
        ),
      ];
      if (missingParentIds.length) {
        const parents = await Parent.find({ _id: { $in: missingParentIds } })
          .select('email')
          .lean();
        const byParentId = new Map(parents.map((parent) => [String(parent._id), parent]));
        students = rawStudents.map((student) =>
          student.parentEmail || !student.parentId || typeof student.parentId === 'object'
            ? student
            : { ...student, parentId: byParentId.get(String(student.parentId)) || student.parentId }
        );
      }
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename=students.csv');
    return res.send(studentRosterCsv(students));
  } catch (error) {
    return sendError(res, 'Server error', 500, error);
  }
};

// Promote selected students to a target class and optional section.
//
// Route: POST /api/students/bulk-promote
export const bulkPromoteStudents = async (req, res) => {
  try {
    const { ids = [], class: rawClass = '', section: rawSection = '' } = req.body;
    const targetClass = normalizeClassName(rawClass) || rawClass;
    const targetSection = rawSection ? normalizeSectionName(rawSection) || rawSection : '';

    if (!ids.length || !targetClass) {
      return sendBadRequest(res, 'Student IDs and target class are required');
    }

    const update = {
      class: targetClass,
      ...(targetSection ? { section: targetSection } : {}),
    };

    if (getAcademicScope()?.grades.length) {
      for (const id of ids) {
        await updateEnrolledStudent(req, id, update);
      }
      return res.json({
        success: true,
        promoted: ids.length,
        message: 'Student placements updated.',
      });
    }

    let promoted = 0;
    for (const id of ids) {
      if (checkFallback()) {
        const student = await readProcurement(req).get('students', id);
        if (student && isStudentVisible(student) && FallbackDb.update('students', id, update)) {
          promoted++;
        }
      } else {
        const result = await Student.findOneAndUpdate(
          { _id: id, ...studentVisibilityFilter },
          update
        );
        if (result) promoted++;
      }
    }

    await recordStudentActivity(req, 'BULK', `Promoted ${promoted} students to class ${targetClass}`, '', {
      ids,
      class: targetClass,
      section: targetSection,
    });

    return res.json({
      success: true,
      message: `${promoted} students promoted`,
      promoted,
    });
  } catch (error) {
    return sendError(res, 'Server error', 500, error);
  }
};

// Retrieve uploaded student photo or Aadhaar PDF by reference ID.
//
// Route: GET /api/students/file/:fileId(*)
export const getStudentFileById = async (req, res) => {
  try {
    const { fileId } = req.params;
    if (!fileId) return sendBadRequest(res, 'File ID is required');

    let fileUrl = '';
    let fileType = 'image';

    if (checkFallback()) {
      const students = FallbackDb.find('students').filter(
        (student) => !student.schoolId || student.schoolId === req.schoolId
      );
      const photoMatch = students.find((student) => student.imagesRef?.id === fileId);
      if (photoMatch) {
        fileUrl = photoMatch.photo || photoMatch.imagesRef?.img || '';
      } else {
        const docMatch = students.find((student) => student.AdharRef?.id === fileId);
        if (docMatch) {
          fileUrl = docMatch.aadhaarDocument || docMatch.AdharRef?.pdf || '';
          fileType = 'pdf';
        }
      }
    } else {
      const photoMatch = await Student.findOne({ 'imagesRef.id': fileId });
      if (photoMatch) {
        fileUrl = photoMatch.photo || photoMatch.imagesRef?.img || '';
      } else {
        const docMatch = await Student.findOne({ 'AdharRef.id': fileId });
        if (docMatch) {
          fileUrl = docMatch.aadhaarDocument || docMatch.AdharRef?.pdf || '';
          fileType = 'pdf';
        }
      }
    }

    const storedId = getStoredFileId(fileId) || getStoredFileId(fileUrl);
    if (fileUrl && storedId) {
      try {
        fileUrl = await getPresignedUrl(storedId, 3600);
      } catch {
        // Keep stored reference when presigning is unavailable.
      }
    }

    if (!fileUrl) return sendNotFound(res, `File not found for ID: ${fileId}`);

    if (req.query.redirect === 'true' || req.headers.accept?.includes('image/')) {
      return res.redirect(fileUrl);
    }

    return res.json({
      success: true,
      id: fileId,
      url: fileUrl,
      type: fileType,
      imagesRef: fileType === 'image' ? { id: fileId, img: fileUrl } : undefined,
      AdharRef: fileType === 'pdf' ? { id: fileId, pdf: fileUrl } : undefined,
    });
  } catch (error) {
    return sendError(res, error.message || 'Server error', error.statusCode || 500, error);
  }
};

// Verify a 6-digit student email OTP and persist verification status.
//
// Route: POST /api/students/verify-email-otp
export const verifyStudentEmailOtp = async (req, res) => {
  try {
    const { email, otp, studentId } = req.body;
    if (!email || !otp) {
      return sendBadRequest(res, 'Email address and 6-digit verification code are required');
    }

    const normalizedEmail = normalizeEmail(email);
    const enteredOtp = String(otp).trim();
    const schoolId = req.user.schoolId;
    const fallback = checkFallback();
    const filter = { _id: studentId, schoolId, email: normalizedEmail };

    if (
      studentId &&
      ((!fallback && !mongoose.Types.ObjectId.isValid(studentId)) ||
        !(fallback ? FallbackDb.findOne('students', filter) : await Student.exists(filter)))
    ) {
      return sendNotFound(res, 'Student with that email address not found.');
    }

    const isValidCode =
      /^\d{6}$/.test(enteredOtp) &&
      (await consumeStudentEmailCode({ schoolId, email: normalizedEmail, otp: enteredOtp }));
    if (!isValidCode) {
      return sendBadRequest(
        res,
        'Invalid or expired verification code. Please request a new code.'
      );
    }

    if (studentId) {
      if (fallback) {
        if (!FallbackDb.findOne('students', filter)) {
          return sendNotFound(res, 'Student email address changed.');
        }
        const updated = FallbackDb.update('students', studentId, { isEmailVerified: true });
        if (
          updated?.user &&
          FallbackDb.findOne('users', { _id: updated.user, schoolId, email: normalizedEmail })
        ) {
          FallbackDb.update('users', updated.user, { isEmailVerified: true });
        }
      } else {
        const student = await Student.findOneAndUpdate(
          filter,
          { isEmailVerified: true },
          { new: true }
        );
        if (!student) return sendNotFound(res, 'Student email address changed.');
        if (student.user) {
          await User.updateOne(
            { _id: student.user, schoolId, email: normalizedEmail },
            { isEmailVerified: true }
          );
        }
      }
    }

    return res.json({
      success: true,
      isEmailVerified: true,
      message: 'Student email verified successfully!',
    });
  } catch (error) {
    return sendError(res, error.message || 'Failed to verify email code', 500, error);
  }
};

// Remove corrupted student records created with binary/control characters.
//
// Route: POST /api/students/clean-corrupted
export const cleanCorruptedStudents = async (_req = {}, res = null) => {
  try {
    let deletedCount = 0;

    // Clean FallbackDb records first.
    const corruptedFallback = FallbackDb.find('students').filter(isCorruptedStudent);
    for (const student of corruptedFallback) {
      FallbackDb.delete('students', getStudentRecordId(student));
      if (student.user) FallbackDb.delete('users', student.user);
      deletedCount++;
    }

    if (!checkFallback()) {
      const candidates = await Student.find({})
        .select('_id user firstName name parentName class rollNumber admissionNumber')
        .lean();
      const corruptedStudents = candidates.filter(isCorruptedStudent);

      if (corruptedStudents.length) {
        const studentIds = corruptedStudents.map((student) => student._id);
        const userIds = corruptedStudents.map((student) => student.user).filter(Boolean);
        const admissionNumbers = corruptedStudents
          .map((student) => student.admissionNumber)
          .filter(Boolean);

        await User.deleteMany({
          $or: [
            { _id: { $in: userIds } },
            { profileId: { $in: studentIds } },
            { admissionNumber: { $in: admissionNumbers } },
            { username: { $in: admissionNumbers.map((adm) => adm.toLowerCase()) } },
          ],
        });
        await StudentSessionHistory.deleteMany({
          $or: [{ studentId: { $in: studentIds } }, { admissionNumber: { $in: admissionNumbers } }],
        });
        const delRes = await Student.deleteMany({ _id: { $in: studentIds } });
        deletedCount += delRes.deletedCount || studentIds.length;
      }

      // Remove legacy student/parent accounts from the User collection.
      await User.deleteMany({ role: { $in: ['student', 'parent'] } });

      // Backfill missing student passwords.
      const missingPasswords = await Student.find({
        $or: [{ password: { $exists: false } }, { password: null }, { password: '' }],
      });
      for (const student of missingPasswords) {
        const generatedPassword = student.tempPassword || generateSecurePassword('Std@');
        student.password = generatedPassword;
        student.tempPassword = generatedPassword;
        await student.save();
      }

      // Remove orphaned user records containing corrupted binary text.
      const candidateUsers = await User.find({}).lean();
      const corruptedUserIds = candidateUsers
        .filter((user) => isCorruptedString(user.name) || isCorruptedString(user.username))
        .map((user) => user._id);
      if (corruptedUserIds.length) {
        await User.deleteMany({ _id: { $in: corruptedUserIds } });
      }
    }

    if (res) {
      return res.json({
        success: true,
        deletedCount,
        message: `Successfully cleaned up ${deletedCount} corrupted student records.`,
      });
    }
    return deletedCount;
  } catch (error) {
    if (res) {
      return sendError(res, error.message || 'Failed to clean corrupted records', 500, error);
    }
    console.error('cleanCorruptedStudents error:', error);
    return 0;
  }
};

// Rollback student promotions enacted within the configured hour window.
//
// Route: POST /api/students/rollback-promotion
export const rollbackPromotion = async (req, res) => {
  try {
    if (getAcademicScope()?.grades.length) {
      throw academicError('Completed session upgrades are protected.', 409);
    }

    const { maxHours = 24 } = req.body;
    const cutoffTime = new Date(Date.now() - maxHours * 60 * 60 * 1000);
    const actorName = req.user?.name || 'admin';
    let revertedCount = 0;
    const revertLogs = [];

    if (checkFallback()) {
      const updatedStudents = FallbackDb.find('students').map((student) => {
        const history = student.promotionHistory || [];
        if (student.schoolId !== req.schoolId || isStudentUnavailable(student) || !history.length) {
          return student;
        }
        const lastEntry = history[history.length - 1];
        if (new Date(lastEntry.promotedAt) < cutoffTime || lastEntry.action === 'rolled_back') {
          return student;
        }

        const prevClass = normalizeClassName(lastEntry.fromClass) || lastEntry.fromClass || 'CLASS_1';
        revertedCount++;
        revertLogs.push({
          studentId: getStudentRecordId(student),
          name: student.name,
          from: student.class || '',
          revertedTo: prevClass,
        });

        return {
          ...student,
          class: prevClass,
          status: 'active',
          promotionHistory: [
            ...history.slice(0, -1),
            {
              ...lastEntry,
              action: 'rolled_back',
              rolledBackAt: new Date().toISOString(),
              rolledBackBy: actorName,
            },
          ],
        };
      });

      if (revertedCount > 0) FallbackDb.updateAll('students', updatedStudents);
    } else {
      const students = await Student.find({
        'promotionHistory.promotedAt': { $gte: cutoffTime },
        ...studentVisibilityFilter,
      });

      for (const student of students) {
        const history = student.promotionHistory || [];
        if (!history.length) continue;

        const lastEntry = history[history.length - 1];
        if (new Date(lastEntry.promotedAt) < cutoffTime || lastEntry.action === 'rolled_back') {
          continue;
        }

        const previousCurrentClass = student.class || '';
        const prevClass = normalizeClassName(lastEntry.fromClass) || lastEntry.fromClass || 'CLASS_1';
        student.class = prevClass;
        student.status = 'active';
        lastEntry.action = 'rolled_back';
        lastEntry.rolledBackAt = new Date();
        lastEntry.rolledBackBy = actorName;

        await student.save();
        revertedCount++;
        revertLogs.push({
          studentId: student._id,
          name: student.name,
          from: previousCurrentClass,
          revertedTo: prevClass,
        });
      }
    }

    await recordStudentActivity(
      req,
      'ROLLBACK_PROMOTION',
      `Rolled back promotion for ${revertedCount} students within ${maxHours}h window`
    );

    return res.json({
      success: true,
      revertedCount,
      message:
        revertedCount > 0
          ? `Successfully rolled back promotion for ${revertedCount} student(s) to previous state!`
          : `No student promotions found within the last ${maxHours} hours to rollback.`,
      logs: revertLogs,
    });
  } catch (error) {
    return sendError(res, error.message || 'Rollback operation failed', 500, error);
  }
};

// Retrieve detailed student profile by ID or admission number.
//
// Route: GET /api/students/:id
export const getStudentById = async (req, res) => {
  try {
    const { id } = req.params;
    const canManageStatus = allowsRoleAccess(req.roleAccess, 'students', 'EDIT_STUDENT');
    let student = null;
    let statusHistory;

    if (shouldUseFallbackForId(id)) {
      student = await findStudentByIdOrAdmission(id);
      if (canManageStatus) statusHistory = student?.statusHistory;
      if (student) student = enrichStudent(student);
      if (student && !student.userDetails) {
        student.userDetails = buildDefaultUserDetails(student, false);
      }
      if (student?.user) {
        const account = FallbackDb.findById('users', student.user);
        if (account?.schoolId === req.schoolId) {
          const {
            id: userId,
            _id,
            username,
            email,
            role,
            isActive,
            lastLogin,
            loginHistory,
          } = account;
          student.userDetails = {
            id: userId,
            _id,
            username,
            email,
            role,
            isActive,
            lastLogin,
            loginHistory,
          };
        }
      }
    } else {
      student = await Student.findById(id)
        .select(canManageStatus ? '+statusHistory' : '')
        .populate('user', 'username email role isActive lastLogin loginHistory forcePasswordChange')
        .populate('parentId')
        .lean();
      if (canManageStatus) statusHistory = student?.statusHistory;
      if (student) student = enrichStudent(student);
      if (student && !student.userDetails) {
        student.userDetails = buildDefaultUserDetails(student, true);
      }
    }

    if (!student || (student.schoolId && student.schoolId !== req.schoolId)) {
      return sendNotFound(res, 'Student not found');
    }

    const userRole = normalizeRole(req.user?.role);
    if (
      userRole === 'student' &&
      getStudentRecordId(student) !== String(req.user.profileId || req.user.userId || '')
    ) {
      return sendNotFound(res, 'Student not found');
    }

    const scope = getAcademicScope();
    const canReadHeldProfile = student.status === 'hold' && !['student', 'parent'].includes(userRole);
    if (isStudentUnavailable(student) && !canManageStatus && !canReadHeldProfile && !scope?.readOnly) {
      return sendNotFound(res, 'Student not found');
    }

    if (scope && !scope.legacy) {
      const enrollment = await findScopedEnrollment(req, getStudentRecordId(student));
      if (enrollment) {
        student = enrichStudent({
          ...student,
          class: enrollment.className,
          section: enrollment.sectionName,
          sessionId: enrollment.sessionId,
          academicYear: enrollment.sessionName,
          rollNumber: enrollment.rollNumber,
          currentClassRoomId: enrollment.classRoomId,
          status:
            enrollment.promotionStatus === 'passout'
              ? 'Passout'
              : scope.readOnly
                ? 'active'
                : student.status,
        });
      } else if (
        !scope.readOnly &&
        isStudentUnavailable(student) &&
        (canManageStatus || canReadHeldProfile)
      ) {
        student.needsPlacement = canManageStatus && Boolean(scope.grades.length);
      } else if (
        !(
          !scope.readOnly &&
          String(student.sessionId || '') === String(scope.sessionId) &&
          isStudentVisible(student)
        )
      ) {
        return sendNotFound(res, 'Student has no enrollment in the selected academic session.');
      }
    }

    student = await resolveStudentFileUrls(student);
    if (isStudentUnavailable(student) && student.userDetails) student.userDetails.isActive = false;
    if (canManageStatus && statusHistory?.length) student.statusHistory = statusHistory;

    return res.json({ success: true, student });
  } catch (error) {
    return sendError(res, 'Server error', 500, error);
  }
};

// Bulk import multiple student records from a structured array.
//
// Route: POST /api/students/bulk-import
export const bulkImportStudents = async (req, res) => {
  try {
    const { students } = req.body || {};
    if (!Array.isArray(students) || !students.length) {
      return sendBadRequest(res, 'No student data provided for import');
    }

    const useFallback = checkFallback();
    const store = readProcurement(req);
    const school = getSchool(req);
    const activeSession = await getActiveAcademicSession(store);
    const activeSessionId = getStudentRecordId(activeSession) || null;
    const headerKeywords = [
      'firstname',
      'first name',
      'total',
      'subtotal',
      'classname',
      'sectionname',
      'classid',
      'sectionid',
      'students',
      'summary',
      'count',
    ];

    let successCount = 0;
    const errors = [];

    for (let i = 0; i < students.length; i++) {
      const raw = students[i];
      try {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new Error('Invalid student row.');
        }

        const first = String(raw.firstName || raw.name || '').trim();
        const last = String(raw.lastName || '').trim();
        if (!/[\p{L}\p{N}]/u.test(first) || isCorruptedString(first) || isCorruptedString(last)) {
          throw new Error('Enter a valid student name.');
        }

        const lowerFirst = first.toLowerCase();
        if (headerKeywords.includes(lowerFirst) || (!last && lowerFirst.startsWith('cls-'))) {
          throw new Error('Remove the repeated header or summary row.');
        }
        if (raw.isLegacyStudent !== undefined && !isStudentLegacyValue(raw.isLegacyStudent)) {
          throw new Error('Legacy student must be true or false.');
        }

        const payload = await buildStudentPayload(
          {
            ...raw,
            academicYear: activeSession?.sessionName || raw.academicYear || '',
            sessionId: activeSessionId || raw.sessionId || null,
          },
          req
        );

        if (payload.parentEmail && !isValidEmail(payload.parentEmail)) {
          throw new Error('parentEmail must be a valid email address.');
        }

        const hasEmailConflict = useFallback
          ? (await store.one('students', { email: payload.email })) ||
            FallbackDb.find('users').some(
              (record) => getSchool(record) === school && record.email === payload.email
            )
          : (await Student.exists({ email: payload.email })) ||
            (await User.exists({ email: payload.email }));
        if (hasEmailConflict) {
          throw new Error('This student email is already registered.');
        }

        const password =
          typeof raw.password === 'string' && raw.password.length >= 6
            ? raw.password
            : generateSecurePassword('Std@');
        const studentRecord = await createEnrolledStudent(req, {
          ...payload,
          password,
          tempPassword: password,
          role: 'student',
        });

        if (payload.parentContact || payload.parentEmail) {
          try {
            await createOrLinkParent(payload, getStudentRecordId(studentRecord));
          } catch (error) {
            console.warn('Could not link parent account:', error.message);
          }
        }
        successCount++;
      } catch (err) {
        errors.push({
          index: i,
          name: raw?.firstName || raw?.name || `Row ${i + 1}`,
          error:
            err.code === 11000
              ? 'A student with these details already exists. Check the directory before retrying.'
              : err.message,
        });
      }
    }

    await recordStudentActivity(req, 'BULK', `Bulk imported ${successCount} students`, '', {
      total: students.length,
      successCount,
      errorCount: errors.length,
    });

    return res.json({
      success: true,
      count: successCount,
      total: students.length,
      errors,
      message: `Successfully imported ${successCount} out of ${students.length} students.${errors.length ? ` (${errors.length} failed)` : ''}`,
    });
  } catch (error) {
    return sendError(res, 'Bulk import failed', 500, error);
  }
};

// Update student profile fields and synchronize linked user/parent records.
//
// Route: PUT /api/students/:id
export const updateStudent = async (req, res) => {
  try {
    const { id } = req.params;
    if (req.body.isLegacyStudent !== undefined && !isStudentLegacyValue(req.body.isLegacyStudent)) {
      return sendBadRequest(res, 'Legacy student must be true or false');
    }

    const { updateData, error: sanitizeError } = sanitizeStudentUpdateData(req.body);
    if (sanitizeError) return sendBadRequest(res, sanitizeError);

    if (Object.hasOwn(updateData, 'parentEmail')) {
      const cleanParentEmail = normalizeEmail(updateData.parentEmail);
      if (cleanParentEmail && !isValidEmail(cleanParentEmail)) {
        return sendBadRequest(res, 'Enter a valid parent email address');
      }
      updateData.parentEmail = cleanParentEmail;
    }

    const hasFileUpdate =
      Object.hasOwn(updateData, 'imagesRef') ||
      Object.hasOwn(updateData, 'photo') ||
      Object.hasOwn(updateData, 'AdharRef') ||
      Object.hasOwn(updateData, 'aadhaarDocument') ||
      Object.hasOwn(updateData, 'documents');
    const existingFileRecord = hasFileUpdate ? await readProcurement(req).get('students', id) : null;
    if (hasFileUpdate && !existingFileRecord) {
      return sendNotFound(res, 'Student not found');
    }

    if (Object.hasOwn(updateData, 'imagesRef') || Object.hasOwn(updateData, 'photo')) {
      const photoFile = resolveManagedFileField(
        req,
        updateData.photo,
        updateData.imagesRef,
        PHOTO_FOLDER,
        'img',
        [
          existingFileRecord.photo,
          existingFileRecord.imagesRef?.id,
          existingFileRecord.imagesRef?.img,
        ]
      );
      updateData.photo = photoFile.value;
      updateData.imagesRef = photoFile.ref;
    }

    if (Object.hasOwn(updateData, 'AdharRef') || Object.hasOwn(updateData, 'aadhaarDocument')) {
      const aadhaarFile = resolveManagedFileField(
        req,
        updateData.aadhaarDocument,
        updateData.AdharRef,
        AADHAAR_FOLDER,
        'pdf',
        [
          existingFileRecord.aadhaarDocument,
          existingFileRecord.AdharRef?.id,
          existingFileRecord.AdharRef?.pdf,
        ]
      );
      updateData.aadhaarDocument = aadhaarFile.value;
      updateData.AdharRef = aadhaarFile.ref;
    }

    if (Object.hasOwn(updateData, 'documents')) {
      updateData.documents = normalizeStudentDocuments(
        req,
        updateData.documents,
        existingFileRecord.documents
      );
    }

    // Reset email verification when the email address changes.
    if (Object.hasOwn(updateData, 'email')) {
      const existingEmailRecord =
        existingFileRecord ||
        (await readProcurement(req).get('students', id)) ||
        (checkFallback() ? FallbackDb.findOne('students', { admissionNumber: id }) : null);
      if (
        existingEmailRecord &&
        updateData.email !== normalizeEmail(existingEmailRecord.email) &&
        !Object.hasOwn(req.body || {}, 'isEmailVerified')
      ) {
        updateData.isEmailVerified = false;
      }
    }

    let updatedRecord = null;
    if (shouldUseFallbackForId(id)) {
      const existing = await readProcurement(req).get('students', id);
      if (!existing) return sendNotFound(res, 'Student not found');
      if (isStudentUnavailable(existing)) {
        return sendError(res, 'Use Change Status on the student profile.', 409);
      }

      updatedRecord =
        (await updateEnrolledStudent(req, id, updateData)) ||
        FallbackDb.update('students', id, updateData) ||
        FallbackDb.findOne('students', { admissionNumber: id });

      if (updatedRecord?.user) {
        FallbackDb.update('users', updatedRecord.user, {
          username: updatedRecord.admissionNumber.toLowerCase(),
          admissionNumber: updatedRecord.admissionNumber,
          email: updatedRecord.email,
          name: updatedRecord.name,
          isActive: updatedRecord.status === 'active',
          isEmailVerified: Boolean(updatedRecord.isEmailVerified),
        });
      }
    } else {
      updatedRecord =
        (await updateEnrolledStudent(req, id, updateData)) ||
        (await Student.findOneAndUpdate({ _id: id, ...studentVisibilityFilter }, updateData, {
          new: true,
          runValidators: true,
        }));

      if (updatedRecord?.user) {
        await User.findByIdAndUpdate(updatedRecord.user, {
          username: updatedRecord.admissionNumber.toLowerCase(),
          admissionNumber: updatedRecord.admissionNumber,
          email: updatedRecord.email,
          name: updatedRecord.name,
          isActive: updatedRecord.status === 'active',
          forcePasswordChange: updatedRecord.forcePasswordChange,
          accountExpiryDate: updatedRecord.accountExpiryDate,
          loginRestriction: updatedRecord.loginRestriction,
          twoFactorEnabled: updatedRecord.twoFactorEnabled,
          isEmailVerified: Boolean(updatedRecord.isEmailVerified),
        });
      }
    }

    if (!updatedRecord) return sendNotFound(res, 'Student not found');

    updatedRecord = await syncStudentParentOnUpdate(updatedRecord, updateData);
    await recordStudentActivity(req, 'UPDATE', `Updated student ${updatedRecord.name}`, id);

    return res.json({
      success: true,
      message: 'Student updated successfully',
      student: enrichStudent(updatedRecord),
    });
  } catch (error) {
    return sendError(res, error.message || 'Server error', error.statusCode || 500, error);
  }
};

// Create and register a single student record with linked parent account.
//
// Route: POST /api/students
export const createStudent = async (req, res) => {
  try {
    if (req.body.isLegacyStudent !== undefined && !isStudentLegacyValue(req.body.isLegacyStudent)) {
      return sendBadRequest(res, 'Legacy student must be true or false');
    }

    const payload = await buildStudentPayload(req.body, req);
    const password =
      req.body.password && req.body.password.length >= 6
        ? req.body.password
        : generateSecurePassword('Std@');

    if (payload.parentEmail && !isValidEmail(payload.parentEmail)) {
      return sendBadRequest(res, 'Enter a valid parent email address');
    }
    if (!payload.aadhaarNumber) {
      return sendBadRequest(res, 'Aadhaar number is mandatory for student registration');
    }
    if (!payload.photo) {
      return sendBadRequest(
        res,
        'Student photo (1MB or less) is mandatory for student registration'
      );
    }
    if (!payload.aadhaarDocument) {
      return sendBadRequest(
        res,
        'Aadhaar PDF document (1MB or less) is mandatory for student registration'
      );
    }
    if (req.body.confirmPassword !== undefined && password !== req.body.confirmPassword) {
      return sendBadRequest(res, 'Password and confirm password do not match');
    }

    if (checkFallback()) {
      const duplicateStudent =
        FallbackDb.findOne('students', { admissionNumber: payload.admissionNumber }) ||
        FallbackDb.findOne('students', { email: payload.email });
      if (duplicateStudent) {
        return res.status(409).json({
          success: false,
          message: 'Student admission number or email already exists',
        });
      }

      const existingUser =
        FallbackDb.findOne('users', { email: payload.email }) ||
        FallbackDb.findOne('users', { admissionNumber: payload.admissionNumber });
      if (existingUser) {
        const linkedStudent = FallbackDb.findOne('students', {
          user: getStudentRecordId(existingUser),
        });
        if (linkedStudent || existingUser.role !== 'student') {
          return res.status(409).json({
            success: false,
            message: 'Student admission number or email already exists',
          });
        }
        FallbackDb.delete('users', getStudentRecordId(existingUser));
      }

      const parentEmail =
        payload.parentEmail ||
        (payload.parentContact
          ? normalizeEmail(`${payload.parentContact}@parent.school.local`)
          : '');
      const existingParent =
        (payload.parentContact
          ? FallbackDb.findOne('parents', { phone: payload.parentContact })
          : null) ||
        (payload.parentEmail ? FallbackDb.findOne('parents', { email: payload.parentEmail }) : null);

      if (!existingParent && (parentEmail || payload.parentContact)) {
        const existingParentUser =
          (parentEmail ? FallbackDb.findOne('users', { email: parentEmail }) : null) ||
          (payload.parentContact
            ? FallbackDb.findOne('users', { username: `par_${payload.parentContact}` })
            : null);
        if (existingParentUser) {
          return res.status(409).json({
            success: false,
            message: `Parent email (${parentEmail}) or contact username is already registered to another user account.`,
          });
        }
      }

      const studentRecord = await createEnrolledStudent(req, {
        ...payload,
        password,
        tempPassword: password,
        role: 'student',
      });
      const { parentId } = await createOrLinkParent(payload, studentRecord.id);
      if (parentId) studentRecord.parentId = parentId;

      await recordStudentActivity(
        req,
        'CREATE',
        `Created student ${payload.name}`,
        studentRecord.id
      );

      return res.status(201).json({
        success: true,
        message: 'Student and login credentials processed successfully',
        student: enrichStudent(studentRecord),
        accountCreated: {
          admissionNumber: payload.admissionNumber,
          email: payload.email,
          temporaryPassword: password,
        },
      });
    }

    if (await Student.findOne({ admissionNumber: payload.admissionNumber })) {
      return res.status(409).json({
        success: false,
        message: `Admission number ${payload.admissionNumber} is already in use.`,
      });
    }
    if (await Student.findOne({ email: payload.email })) {
      return res.status(409).json({
        success: false,
        message: `Email ${payload.email} is already registered to another student.`,
      });
    }

    // Students are stored exclusively in the Student collection.
    const studentRecord = await createEnrolledStudent(req, {
      ...payload,
      password,
      tempPassword: password,
      role: 'student',
      schoolId: req.schoolId || req.user?.schoolId || payload.schoolId || '',
    });

    try {
      await createOrLinkParent(payload, studentRecord._id);
    } catch (parentError) {
      console.warn('createOrLinkParent non-blocking warning:', parentError.message);
    }

    await recordStudentActivity(
      req,
      'CREATE',
      `Created student ${payload.name}`,
      studentRecord._id
    );

    return res.status(201).json({
      success: true,
      message: 'Student and login credentials processed successfully',
      student: enrichStudent(studentRecord),
      accountCreated: {
        admissionNumber: payload.admissionNumber,
        email: payload.email,
        temporaryPassword: password,
      },
    });
  } catch (error) {
    return sendError(res, error.message || 'Server error', error.statusCode || 500, error);
  }
};

// Promote or demote students across whole school, class, or individual selection.
//
// Route: POST /api/students/promote
export const promoteStudents = async (req, res) => {
  try {
    const {
      mode = 'whole_school',
      action = 'promote',
      sourceClass = '',
      studentIds = [],
      targetSession = '',
    } = req.body;

    const isPromote = action === 'promote';
    const actorName = req.user?.name || 'admin';
    const scope = getAcademicScope();

    if (scope?.grades.length) {
      if (mode === 'whole_school') {
        throw academicError('Use the session upgrade preview to promote the whole school.', 409);
      }
      if (targetSession && targetSession !== scope.session.sessionName) {
        throw academicError('Use whole-school rollover to move students between sessions.', 409);
      }

      const roster = await scopedStudentRoster(req);
      const grade = resolveClass(sourceClass);
      const idSet = new Set(studentIds.map(String));
      const eligible = roster.filter(
        (student) =>
          student.status === 'active' &&
          (mode === 'class_wise'
            ? grade && student.class === grade.name
            : mode === 'individual' && idSet.has(getStudentRecordId(student)))
      );

      const moved = [];
      for (const student of eligible) {
        const currentGrade = student.class || '';
        const position = scope.grades.findIndex((item) => item.name === currentGrade);
        const next = position >= 0 ? scope.grades[position + (isPromote ? 1 : -1)] : null;
        if (!next) continue;
        const studentId = getStudentRecordId(student);
        await updateEnrolledStudent(req, studentId, { class: next.name });
        moved.push({ studentId, name: student.name, from: currentGrade, to: next.name });
      }
      return res.json({ success: true, updatedCount: moved.length, logs: moved });
    }

    let updatedCount = 0;
    const updateLogs = [];

    if (checkFallback()) {
      const normalizedSource = String(sourceClass).split(' - ')[0].trim().toLowerCase();
      const updatedStudents = FallbackDb.find('students').map((student) => {
        if (student.schoolId !== req.schoolId || isStudentUnavailable(student)) return student;

        const studentClass = String(student.class || '').split(' - ')[0].trim().toLowerCase();
        const shouldUpdate =
          mode === 'whole_school' ||
          (mode === 'class_wise' && studentClass === normalizedSource) ||
          (mode === 'individual' && studentIds.map(String).includes(getStudentRecordId(student)));

        if (!shouldUpdate) return student;

        const currentCls = normalizeClassName(student.class) || student.class || 'CLASS_1';
        const newCls = isPromote ? getNextClass(currentCls) : getPrevClass(currentCls, student.status);
        const isPassout = newCls === 'Passout';

        updatedCount++;
        updateLogs.push({
          studentId: getStudentRecordId(student),
          name: student.name,
          from: currentCls,
          to: newCls,
        });

        return {
          ...student,
          class: isPassout ? currentCls : newCls,
          status: isPassout ? 'Passout' : isPromote && student.status === 'Passout' ? 'Passout' : 'active',
          academicYear: targetSession || student.academicYear || '',
          promotionHistory: [
            ...(student.promotionHistory || []),
            {
              fromClass: currentCls,
              toClass: newCls,
              action: isPassout ? 'passout' : action,
              sessionName: targetSession,
              promotedAt: new Date().toISOString(),
              promotedBy: actorName,
            },
          ],
        };
      });

      FallbackDb.updateAll('students', updatedStudents);
    } else {
      const activeSession = await AcademicSession.findOne({ isCurrent: true }).lean();
      let query = {};
      if (mode === 'class_wise') {
        const clsName = String(sourceClass).split(' - ')[0].trim();
        query = { class: { $regex: new RegExp(`^${clsName}`, 'i') } };
      } else if (mode === 'individual') {
        query = { _id: { $in: studentIds } };
      }

      const students = await Student.find({ ...query, ...studentVisibilityFilter });
      for (const student of students) {
        const currentCls = normalizeClassName(student.class) || student.class || 'CLASS_1';
        const newCls = isPromote ? getNextClass(currentCls) : getPrevClass(currentCls, student.status);
        const isPassout = newCls === 'Passout';

        student.class = isPassout ? currentCls : newCls;
        student.status = isPassout
          ? 'Passout'
          : isPromote && student.status === 'Passout'
            ? 'Passout'
            : 'active';
        if (targetSession) student.academicYear = targetSession;

        student.promotionHistory = student.promotionHistory || [];
        student.promotionHistory.push({
          fromClass: currentCls,
          toClass: newCls,
          action: isPassout ? 'passout' : action,
          sessionName: targetSession || activeSession?.sessionName || '',
          sessionId: activeSession?._id || null,
          promotedAt: new Date(),
          promotedBy: actorName,
        });
        await student.save();

        if (activeSession) {
          await StudentSessionHistory.findOneAndUpdate(
            { studentId: student._id, status: 'active' },
            {
              status: 'completed',
              completedAt: new Date(),
              completedBy: actorName,
              action: isPassout ? 'passout' : action,
            }
          );

          if (!isPassout) {
            await StudentSessionHistory.findOneAndUpdate(
              { studentId: student._id, sessionId: activeSession._id },
              {
                studentId: student._id,
                studentName: student.name,
                admissionNumber: student.admissionNumber,
                sessionId: activeSession._id,
                sessionName: activeSession.sessionName,
                className: newCls,
                sectionName: student.section || '',
                rollNumber: student.rollNumber,
                action: 'promoted',
                status: 'active',
                enrolledAt: new Date(),
                enrolledBy: actorName,
              },
              { upsert: true, new: true }
            );
          }
        }

        updatedCount++;
        updateLogs.push({ studentId: student._id, name: student.name, from: currentCls, to: newCls });
      }
    }

    await recordStudentActivity(
      req,
      isPromote ? 'PROMOTE' : 'DEMOTE',
      `${isPromote ? 'Promoted' : 'Demoted'} ${updatedCount} students (${mode})`
    );

    return res.json({
      success: true,
      updatedCount,
      message: `Successfully ${isPromote ? 'promoted' : 'demoted'} ${updatedCount} student(s)!`,
      logs: updateLogs,
    });
  } catch (error) {
    return sendError(
      res,
      error.message || 'Promotion operation failed',
      error.statusCode || 500,
      error
    );
  }
};

// Fetch paginated students with search, status, class, and section filters.
//
// Route: GET /api/students
export const getStudents = async (req, res) => {
  try {
    const { page, limit, skip, sort, search, status } = parsePagination(req.query);
    const userRole = normalizeRole(req.user?.role);
    const isStaffDirectory =
      req.query.view === 'directory' && !['student', 'parent'].includes(userRole);
    const includeOnHold = isStaffDirectory && !status;
    const unavailableStatus = isStudentUnavailable({ status }) ? status : undefined;
    const canFilterOnHold = isStaffDirectory && unavailableStatus === 'hold';

    if (
      unavailableStatus &&
      !canFilterOnHold &&
      !allowsRoleAccess(req.roleAccess, 'students', 'EDIT_STUDENT')
    ) {
      return sendError(res, 'Your role does not have access to this student status filter.', 403);
    }

    const sortField = sort.startsWith('-') ? sort.slice(1) : sort;
    const sortDir = sort.startsWith('-') ? -1 : 1;
    const roster = await scopedStudentRoster(req, { unavailableStatus, includeOnHold });

    if (roster) {
      const classValue = req.query.class || '';
      const grade = resolveClass(classValue);
      const section = resolveSection(req.query.section || '');
      const matching = roster
        .map(enrichStudent)
        .filter(
          (student) =>
            (!classValue || (grade ? student.class === grade.name : student.class === classValue)) &&
            (!section || student.section === section.name)
        )
        .sort((a, b) => compareStudentField(a, b, sortField, sortDir));

      const result = paginateArray(matching, {
        page,
        limit,
        search,
        status,
        searchFields: STUDENT_SEARCH_FIELDS,
      });
      const statsPool = matching.filter((student) => {
        if (status && String(student.status || 'active').toLowerCase() !== String(status).toLowerCase()) {
          return false;
        }
        if (!search) return true;
        const q = String(search).toLowerCase();
        return STUDENT_SEARCH_FIELDS.some((field) => String(student[field] || '').toLowerCase().includes(q));
      });
      const stats = {
        total: statsPool.length,
        active: statsPool.filter((s) => String(s.status || 'active').toLowerCase() === 'active').length,
        aadhaarVerified: statsPool.filter((s) => Boolean(s.aadhaarNumber)).length,
        passout: matching.filter((s) => ['passout', 'graduated'].includes(String(s.status || '').toLowerCase())).length,
      };
      const data = await Promise.all(result.data.map(resolveStudentFileUrls));
      return res.json({ success: true, ...result, stats, students: data, data });
    }

    const { classStr, sectionStr } = parseClassSectionQuery(
      req.query.class,
      req.query.section,
      resolveClass
    );
    const targetClass = resolveClass(classStr);
    const targetSection =
      sectionStr && sectionStr.toLowerCase() !== 'all' ? resolveSection(sectionStr) : null;

    if (checkFallback()) {
      let list = (await readProcurement(req).find('students'))
        .filter((student) =>
          unavailableStatus
            ? student.status === unavailableStatus
            : isStudentVisible(student) || (includeOnHold && student.status === 'hold')
        )
        .map(enrichStudent);

      if (userRole === 'student') {
        const studentId = String(req.user.profileId || req.user._id || req.user.id || '');
        const adm = String(req.user.admissionNumber || '').toLowerCase();
        list = list.filter(
          (student) =>
            getStudentRecordId(student) === studentId ||
            String(student.user) === String(req.user._id) ||
            (adm && String(student.admissionNumber || '').toLowerCase() === adm)
        );
      } else if (userRole === 'parent') {
        const parentId = String(req.user.profileId || req.user._id || req.user.id || '');
        const parent =
          FallbackDb.findById('parents', parentId) ||
          FallbackDb.findOne('parents', { user: req.user._id });
        const childIds = new Set((parent?.children || []).map(String));
        list = list.filter((student) => childIds.has(getStudentRecordId(student)));
      }

      if (targetClass) {
        list = list.filter((student) => resolveClass(student.class)?.name === targetClass.name);
      }
      if (targetSection) {
        list = list.filter((student) => resolveSection(student.section)?.name === targetSection.name);
      }

      const result = paginateArray(list, {
        page,
        limit,
        search,
        status,
        searchFields: STUDENT_SEARCH_FIELDS,
      });
      const resolved = await Promise.all(result.data.map(resolveStudentFileUrls));
      return res.json({ success: true, students: resolved, ...result, data: resolved });
    }

    // MongoDB query mode.
    const conditions = [];

    if (userRole === 'student') {
      const orClauses = [{ _id: req.user._id }];
      if (req.user.profileId && mongoose.Types.ObjectId.isValid(req.user.profileId)) {
        orClauses.push({ _id: req.user.profileId });
      }
      if (req.user.admissionNumber) orClauses.push({ admissionNumber: req.user.admissionNumber });
      if (req.user.email) orClauses.push({ email: req.user.email });
      if (req.user.user) orClauses.push({ user: req.user.user });
      conditions.push({ $or: orClauses });
    } else if (userRole === 'parent') {
      let childIds = [];
      try {
        const parent = await Parent.findOne({
          $or: [
            ...(req.user.profileId && mongoose.Types.ObjectId.isValid(req.user.profileId)
              ? [{ _id: req.user.profileId }]
              : []),
            { user: req.user._id },
          ],
        });
        if (parent?.children?.length) childIds = parent.children;
      } catch {
        // Default to empty child list if lookup fails.
      }
      conditions.push({ _id: { $in: childIds } });
    }

    if (search) {
      const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const orClauses = [
        { name: regex },
        { firstName: regex },
        { lastName: regex },
        { admissionNumber: regex },
        { email: regex },
        { parentName: regex },
        { contactNumber: regex },
      ];
      const numVal = Number(search);
      if (!Number.isNaN(numVal) && search.trim() !== '') {
        orClauses.push({ rollNumber: numVal });
      }
      conditions.push({ $or: orClauses });
    }

    if (status) conditions.push({ status });

    if (targetClass) {
      const classRegex = buildClassRegex(targetClass.name);
      conditions.push({ $or: [{ class: targetClass.name }, { class: classRegex }] });
    }

    if (targetSection) {
      const secLabel = formatSectionName(targetSection.name);
      const secCode = targetSection.name.replace(/^SECTION_/i, '');
      const secRegex = new RegExp(`^(?:${targetSection.name}|${secLabel}|${secCode})$`, 'i');
      conditions.push({ $or: [{ section: targetSection.name }, { section: secRegex }] });
    }

    if (!unavailableStatus) {
      conditions.push(includeOnHold ? { status: { $ne: 'transferred' } } : studentVisibilityFilter);
    }

    const filter =
      conditions.length > 1 ? { $and: conditions } : conditions.length === 1 ? conditions[0] : {};
    const statsBaseFilter = { ...studentVisibilityFilter };
    const [students, total, totalActive, totalAadhaarVerified, totalPassout] = await Promise.all([
      Student.find(filter)
        .populate('user', 'username email role isActive lastLogin')
        .populate('parentId', 'name phone email')
        .sort({ [sortField]: sortDir })
        .skip(skip)
        .limit(limit)
        .lean(),
      Student.countDocuments(filter),
      Student.countDocuments({
        $and: [filter, { $or: [{ status: 'active' }, { status: { $exists: false } }, { status: null }] }],
      }),
      Student.countDocuments({
        $and: [filter, { aadhaarNumber: { $exists: true, $nin: [null, ''] } }],
      }),
      Student.countDocuments({
        $and: [statsBaseFilter, { status: { $in: ['Passout', 'passout', 'graduated'] } }],
      }),
    ]);

    const resolvedStudents = await Promise.all(
      students.map(enrichStudent).map(resolveStudentFileUrls)
    );

    return res.json({
      success: true,
      students: resolvedStudents,
      data: resolvedStudents,
      stats: {
        total,
        active: totalActive,
        aadhaarVerified: totalAadhaarVerified,
        passout: totalPassout,
      },
      ...paginateResult(resolvedStudents, total, { page, limit }),
    });
  } catch (error) {
    return sendError(res, 'Server error', 500, error);
  }
};
