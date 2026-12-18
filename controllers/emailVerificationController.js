import mongoose from 'mongoose';
import { checkFallback } from '../config/db.js';
import Student from '../models/Student.js';
import Teacher from '../models/Teacher.js';
import User from '../models/User.js';
import { FallbackDb } from '../services/dbFallback.js';
import { sendVerificationOtpEmail } from '../services/emailService.js';
import {
  consumeEmailOtpChallenge,
  createEmailOtpChallenge,
  isValidEmailAddress,
} from '../services/emailVerificationService.js';
import { normalizeEmail } from '../utils/commonUtil.js';
import { sendBadRequest, sendError, sendNotFound, sendSuccess } from '../utils/responseUtil.js';

const getSchoolId = (req) => String(req.schoolId || req.user?.schoolId || '').trim().toUpperCase();
const idStr = (val) => String(val?._id || val?.id || val || '').trim();

async function hasEmailConflictInSchool({ schoolId, email, excludeUserId = '', excludeTeacherId = '' }) {
  const cleanEmail = normalizeEmail(email);
  const cleanUserId = String(excludeUserId || '').trim();
  const cleanTeacherId = String(excludeTeacherId || '').trim();
  if (checkFallback()) {
    const userConflict = FallbackDb.find('users').find(
      (u) =>
        String(u.schoolId || 'IQRA_P01001').trim().toUpperCase() === schoolId &&
        normalizeEmail(u.email) === cleanEmail &&
        (!cleanUserId || idStr(u) !== cleanUserId) &&
        (!cleanTeacherId || idStr(u.profileId) !== cleanTeacherId)
    );
    const teacherConflict = FallbackDb.find('teachers').find(
      (t) =>
        String(t.schoolId || 'IQRA_P01001').trim().toUpperCase() === schoolId &&
        normalizeEmail(t.email) === cleanEmail &&
        (!cleanTeacherId || idStr(t) !== cleanTeacherId) &&
        (!cleanUserId || idStr(t.user) !== cleanUserId)
    );
    return Boolean(userConflict || teacherConflict);
  }
  const [userMatch, teacherMatch] = await Promise.all([
    User.findOne({
      schoolId,
      email: cleanEmail,
      ...(cleanUserId && mongoose.Types.ObjectId.isValid(cleanUserId) ? { _id: { $ne: cleanUserId } } : {}),
      ...(cleanTeacherId && mongoose.Types.ObjectId.isValid(cleanTeacherId) ? { profileId: { $ne: cleanTeacherId } } : {}),
    })
      .setOptions({ skipTenantFilter: true })
      .select('_id')
      .lean(),
    Teacher.findOne({
      schoolId,
      email: cleanEmail,
      ...(cleanTeacherId && mongoose.Types.ObjectId.isValid(cleanTeacherId) ? { _id: { $ne: cleanTeacherId } } : {}),
      ...(cleanUserId && mongoose.Types.ObjectId.isValid(cleanUserId) ? { user: { $ne: cleanUserId } } : {}),
    })
      .setOptions({ skipTenantFilter: true })
      .select('_id')
      .lean(),
  ]);
  return Boolean(userMatch || teacherMatch);
}

async function syncVerifiedUserAndTeacher({ schoolId, userId = '', teacherId = '', email }) {
  const cleanEmail = normalizeEmail(email);
  if (checkFallback()) {
    if (teacherId) {
      FallbackDb.update('teachers', teacherId, { email: cleanEmail, isEmailVerified: true });
    }
    if (userId) {
      FallbackDb.update('users', userId, { email: cleanEmail, isEmailVerified: true });
      const linkedTeacher = FallbackDb.find('teachers').find(
        (t) =>
          String(t.schoolId || 'IQRA_P01001').trim().toUpperCase() === schoolId &&
          (idStr(t.user) === String(userId) || normalizeEmail(t.email) === cleanEmail)
      );
      if (linkedTeacher) {
        FallbackDb.update('teachers', idStr(linkedTeacher), { email: cleanEmail, isEmailVerified: true });
      }
      const linkedStudent = FallbackDb.find('students').find(
        (s) =>
          String(s.schoolId || 'IQRA_P01001').trim().toUpperCase() === schoolId &&
          (idStr(s.user) === String(userId) || normalizeEmail(s.email) === cleanEmail)
      );
      if (linkedStudent) {
        FallbackDb.update('students', idStr(linkedStudent), { email: cleanEmail, isEmailVerified: true });
      }
    }
    return;
  }

  if (teacherId) {
    const teacher = await Teacher.findOneAndUpdate(
      { _id: teacherId, schoolId },
      { email: cleanEmail, isEmailVerified: true },
      { new: true }
    );
    if (teacher?.user) {
      await User.updateOne(
        { _id: teacher.user, schoolId },
        { email: cleanEmail, isEmailVerified: true }
      );
    }
  }
  if (userId) {
    const user = await User.findOneAndUpdate(
      { _id: userId, schoolId },
      { email: cleanEmail, isEmailVerified: true },
      { new: true }
    );
    if (user) {
      await Promise.all([
        Teacher.updateMany(
          { schoolId, $or: [{ user: user._id }, ...(user.employeeId ? [{ employeeId: user.employeeId }] : [])] },
          { email: cleanEmail, isEmailVerified: true }
        ).setOptions({ skipTenantFilter: true }),
        Student.updateMany(
          { schoolId, user: user._id },
          { email: cleanEmail, isEmailVerified: true }
        ).setOptions({ skipTenantFilter: true }),
      ]);
    }
  }
}

export async function sendProfileEmailOtp(req, res) {
  try {
    const schoolId = getSchoolId(req);
    const userId = idStr(req.user);
    const normalizedEmail = normalizeEmail(req.body?.email || req.user?.email);
    if (!isValidEmailAddress(normalizedEmail)) {
      return sendBadRequest(res, 'Please provide a valid email address');
    }
    if (await hasEmailConflictInSchool({ schoolId, email: normalizedEmail, excludeUserId: userId, excludeTeacherId: idStr(req.user?.profileId) })) {
      return sendError(res, 'Email is already registered to another account.', 409);
    }
    const otp = await createEmailOtpChallenge({ schoolId, email: normalizedEmail, targetType: 'user' });
    await sendVerificationOtpEmail({
      to: normalizedEmail,
      name: req.user?.name || req.user?.username || 'User',
      otp,
      schoolId,
      actor: req.user,
      targetType: 'user',
    });
    return sendSuccess(res, `A 6-digit verification code was sent to ${normalizedEmail}`, {
      email: normalizedEmail,
    });
  } catch (error) {
    return sendError(res, error.message || 'Failed to send verification code', error.statusCode || 500);
  }
}

export async function verifyProfileEmailOtp(req, res) {
  try {
    const schoolId = getSchoolId(req);
    const userId = idStr(req.user);
    const normalizedEmail = normalizeEmail(req.body?.email || req.user?.email);
    const enteredOtp = String(req.body?.otp || '').trim();
    if (!isValidEmailAddress(normalizedEmail) || !/^\d{6}$/.test(enteredOtp)) {
      return sendBadRequest(res, 'Email address and 6-digit verification code are required');
    }
    if (await hasEmailConflictInSchool({ schoolId, email: normalizedEmail, excludeUserId: userId, excludeTeacherId: idStr(req.user?.profileId) })) {
      return sendError(res, 'Email is already registered to another account.', 409);
    }
    const verified = await consumeEmailOtpChallenge({
      schoolId,
      email: normalizedEmail,
      otp: enteredOtp,
      targetType: 'user',
    });
    if (!verified) {
      return sendBadRequest(res, 'Invalid or expired verification code. Please request a new code.');
    }
    await syncVerifiedUserAndTeacher({ schoolId, userId, email: normalizedEmail });
    return sendSuccess(res, 'Email verified successfully!', {
      email: normalizedEmail,
      isEmailVerified: true,
    });
  } catch (error) {
    return sendError(res, error.message || 'Failed to verify email code', error.statusCode || 500);
  }
}

export async function sendTeacherEmailOtp(req, res) {
  try {
    const schoolId = getSchoolId(req);
    const { email, name, teacherId } = req.body || {};
    const normalizedEmail = normalizeEmail(email);
    if (!isValidEmailAddress(normalizedEmail)) {
      return sendBadRequest(res, 'Please provide a valid teacher email address');
    }
    let resolvedTeacher = null;
    if (teacherId) {
      resolvedTeacher = checkFallback()
        ? FallbackDb.findOne('teachers', { _id: teacherId, schoolId }) || FallbackDb.findOne('teachers', { id: teacherId, schoolId })
        : mongoose.Types.ObjectId.isValid(teacherId)
          ? await Teacher.findOne({ _id: teacherId, schoolId }).lean()
          : null;
      if (!resolvedTeacher) return sendNotFound(res, 'Teacher record not found');
    }
    if (
      await hasEmailConflictInSchool({
        schoolId,
        email: normalizedEmail,
        excludeUserId: idStr(resolvedTeacher?.user),
        excludeTeacherId: idStr(resolvedTeacher),
      })
    ) {
      return sendError(res, 'Email is already registered to another account.', 409);
    }
    const otp = await createEmailOtpChallenge({ schoolId, email: normalizedEmail, targetType: 'teacher' });
    await sendVerificationOtpEmail({
      to: normalizedEmail,
      name: (name || resolvedTeacher?.name || 'Teacher').trim(),
      otp,
      schoolId,
      actor: req.user,
      targetType: 'teacher',
    });
    return sendSuccess(res, `A 6-digit verification code was sent to ${normalizedEmail}`, {
      email: normalizedEmail,
    });
  } catch (error) {
    return sendError(res, error.message || 'Failed to send verification code', error.statusCode || 500);
  }
}

export async function verifyTeacherEmailOtp(req, res) {
  try {
    const schoolId = getSchoolId(req);
    const { email, otp, teacherId } = req.body || {};
    const normalizedEmail = normalizeEmail(email);
    const enteredOtp = String(otp || '').trim();
    if (!isValidEmailAddress(normalizedEmail) || !/^\d{6}$/.test(enteredOtp)) {
      return sendBadRequest(res, 'Email address and 6-digit verification code are required');
    }
    let resolvedTeacher = null;
    if (teacherId) {
      resolvedTeacher = checkFallback()
        ? FallbackDb.findOne('teachers', { _id: teacherId, schoolId }) || FallbackDb.findOne('teachers', { id: teacherId, schoolId })
        : mongoose.Types.ObjectId.isValid(teacherId)
          ? await Teacher.findOne({ _id: teacherId, schoolId }).lean()
          : null;
      if (!resolvedTeacher) return sendNotFound(res, 'Teacher record not found');
    }
    if (
      await hasEmailConflictInSchool({
        schoolId,
        email: normalizedEmail,
        excludeUserId: idStr(resolvedTeacher?.user),
        excludeTeacherId: idStr(resolvedTeacher),
      })
    ) {
      return sendError(res, 'Email is already registered to another account.', 409);
    }
    const verified = await consumeEmailOtpChallenge({
      schoolId,
      email: normalizedEmail,
      otp: enteredOtp,
      targetType: 'teacher',
    });
    if (!verified) {
      return sendBadRequest(res, 'Invalid or expired verification code. Please request a new code.');
    }
    if (resolvedTeacher) {
      await syncVerifiedUserAndTeacher({
        schoolId,
        teacherId: idStr(resolvedTeacher),
        userId: idStr(resolvedTeacher.user),
        email: normalizedEmail,
      });
    }
    return sendSuccess(res, 'Teacher email verified successfully!', {
      email: normalizedEmail,
      isEmailVerified: true,
    });
  } catch (error) {
    return sendError(res, error.message || 'Failed to verify email code', error.statusCode || 500);
  }
}

export async function sendUserEmailOtp(req, res) {
  try {
    const schoolId = getSchoolId(req);
    const { id } = req.params;
    const targetUser = checkFallback()
      ? FallbackDb.find('users').find(
          (u) =>
            String(u.schoolId || 'IQRA_P01001').trim().toUpperCase() === schoolId &&
            idStr(u) === String(id)
        )
      : mongoose.Types.ObjectId.isValid(id)
        ? await User.findOne({ _id: id, schoolId }).lean()
        : null;
    if (!targetUser) return sendNotFound(res, 'User not found');

    const normalizedEmail = normalizeEmail(req.body?.email || targetUser.email);
    if (!isValidEmailAddress(normalizedEmail)) {
      return sendBadRequest(res, 'Please provide a valid email address');
    }
    if (
      await hasEmailConflictInSchool({
        schoolId,
        email: normalizedEmail,
        excludeUserId: idStr(targetUser),
        excludeTeacherId: idStr(targetUser.profileId),
      })
    ) {
      return sendError(res, 'Email is already registered to another account.', 409);
    }
    const otp = await createEmailOtpChallenge({ schoolId, email: normalizedEmail, targetType: 'user' });
    await sendVerificationOtpEmail({
      to: normalizedEmail,
      name: targetUser.name || targetUser.username || 'User',
      otp,
      schoolId,
      actor: req.user,
      targetType: 'user',
    });
    return sendSuccess(res, `A 6-digit verification code was sent to ${normalizedEmail}`, {
      email: normalizedEmail,
    });
  } catch (error) {
    return sendError(res, error.message || 'Failed to send verification code', error.statusCode || 500);
  }
}

export async function verifyUserEmailOtp(req, res) {
  try {
    const schoolId = getSchoolId(req);
    const { id } = req.params;
    const targetUser = checkFallback()
      ? FallbackDb.find('users').find(
          (u) =>
            String(u.schoolId || 'IQRA_P01001').trim().toUpperCase() === schoolId &&
            idStr(u) === String(id)
        )
      : mongoose.Types.ObjectId.isValid(id)
        ? await User.findOne({ _id: id, schoolId }).lean()
        : null;
    if (!targetUser) return sendNotFound(res, 'User not found');

    const normalizedEmail = normalizeEmail(req.body?.email || targetUser.email);
    const enteredOtp = String(req.body?.otp || '').trim();
    if (!isValidEmailAddress(normalizedEmail) || !/^\d{6}$/.test(enteredOtp)) {
      return sendBadRequest(res, 'Email address and 6-digit verification code are required');
    }
    if (
      await hasEmailConflictInSchool({
        schoolId,
        email: normalizedEmail,
        excludeUserId: idStr(targetUser),
        excludeTeacherId: idStr(targetUser.profileId),
      })
    ) {
      return sendError(res, 'Email is already registered to another account.', 409);
    }
    const verified = await consumeEmailOtpChallenge({
      schoolId,
      email: normalizedEmail,
      otp: enteredOtp,
      targetType: 'user',
    });
    if (!verified) {
      return sendBadRequest(res, 'Invalid or expired verification code. Please request a new code.');
    }
    await syncVerifiedUserAndTeacher({
      schoolId,
      userId: idStr(targetUser),
      email: normalizedEmail,
    });
    return sendSuccess(res, 'User email verified successfully!', {
      email: normalizedEmail,
      isEmailVerified: true,
    });
  } catch (error) {
    return sendError(res, error.message || 'Failed to verify email code', error.statusCode || 500);
  }
}
