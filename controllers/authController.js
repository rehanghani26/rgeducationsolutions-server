import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { checkFallback } from '../config/db.js';
import { getStoredFileId, resolveFileUrl } from '../config/s3.js';
import School from '../models/School.js';
import Student from '../models/Student.js';
import Teacher from '../models/Teacher.js';
import User from '../models/User.js';
import { generateTokens, verifyRefreshToken } from '../middleware/auth.js';
import {
  consumeForgotPasswordResetChallenge,
  countUnusedBackupCodes,
  createChallengeRecord,
  deleteChallengeById,
  findSchoolForAuth,
  isAccountTwoFactorEnabled,
  isDeliverableAccountEmail,
  maskEmailAddress,
  normalizeAuthIdentifier,
  OTP_EXPIRY_SECONDS,
  OTP_RESEND_COOLDOWN_SECONDS,
  peekForgotPasswordResetChallenge,
  refreshChallengeOtp,
  RESET_TOKEN_EXPIRY_SECONDS,
  resolveAuthCandidates,
  signAuthChallengeToken,
  validateStrongPassword,
  verifyAccountPassword,
  verifyAndConsumeLoginChallengeByBackupCode,
  verifyAndConsumeOtpChallenge,
  verifyAuthChallengeToken,
} from '../services/authOtpService.js';
import { FallbackDb } from '../services/dbFallback.js';
import { sendAuthOtpEmail, sendPasswordResetCompletedEmail } from '../services/emailService.js';
import { findSchoolAccess, isSchoolHeld, sendSchoolHold } from '../services/schoolAccessService.js';
import { logActivity } from '../utils/activityLogger.js';
import { normalizeEmail } from '../utils/commonUtil.js';
import { checkRateLimit, extractClientIp } from '../utils/rateLimiter.js';
import {
  sendBadRequest,
  sendError,
  sendForbidden,
  sendSuccess,
  sendUnauthorized,
} from '../utils/responseUtil.js';
import { studentAccessError } from '../utils/studentStatus.js';
import tenantContext from '../utils/tenantContext.js';

export const MAX_LOGIN_ATTEMPTS = 3;
export const LOCKOUT_DURATION_MS = 60 * 60 * 1000; // 1 hour

const FORGOT_GENERIC_MSG =
  'If an active account matching your details has a registered email address, a 6-digit verification code has been sent.';

function refreshCookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000,
  };
}

function buildSchoolPayload(school, fallbackId) {
  if (!school) return null;
  return {
    schoolId: school.schoolId || school._id || fallbackId,
    schoolName: school.schoolName,
    schoolCode: school.schoolCode,
    schoolLogo: school.schoolLogo || '',
    schoolMotto: school.schoolMotto || '',
    status: school.status || 'active',
  };
}

function accountStatusError(user) {
  if (!user) return 'Invalid credentials';
  if (user.role === 'student') {
    const accessErr = studentAccessError(user);
    if (accessErr) return accessErr;
  }
  if (user.isActive === false || user.status === 'inactive') {
    return 'Your account has been deactivated by the administrator. You cannot log in or access the system.';
  }
  if (user.role !== 'student' && user.accountExpiryDate && new Date(user.accountExpiryDate) < new Date()) {
    return 'Account has expired';
  }
  return '';
}

function pickBestCandidate(candidates = []) {
  if (!candidates.length) return null;
  const active = candidates.find(({ doc }) => !accountStatusError(doc));
  return active || candidates[0];
}

async function resolveAvatarForResponse(user) {
  let resolvedAvatar = user.avatar || user.photo || user.imagesRef?.img || '';
  let resolvedImagesRef = user.imagesRef ? { ...user.imagesRef } : { id: '', img: resolvedAvatar };

  if (!resolvedAvatar && user.role === 'student') {
    try {
      let studentRecord = null;
      if (checkFallback()) {
        studentRecord =
          FallbackDb.findOne('students', { email: user.email }) ||
          FallbackDb.findOne('students', { admissionNumber: user.admissionNumber });
      } else {
        studentRecord = await Student.findOne({
          schoolId: user.schoolId,
          $or: [
            { _id: user._id },
            ...(user.email ? [{ email: user.email }] : []),
            ...(user.admissionNumber ? [{ admissionNumber: user.admissionNumber }] : []),
          ],
        }).lean();
      }
      if (studentRecord) {
        resolvedAvatar = studentRecord.photo || studentRecord.imagesRef?.img || '';
        resolvedImagesRef = studentRecord.imagesRef
          ? { ...studentRecord.imagesRef }
          : { id: '', img: resolvedAvatar };
      }
    } catch (e) {
      console.warn('Student photo lookup error during login:', e.message);
    }
  }

  if (getStoredFileId(resolvedImagesRef?.id)) {
    resolvedAvatar = resolvedImagesRef.img = resolvedImagesRef.id;
  }
  if (resolvedAvatar) {
    try {
      resolvedAvatar = await resolveFileUrl(resolvedAvatar, 3600);
    } catch (err) {
      console.warn('resolveFileUrl failed for avatar:', err.message);
    }
  }
  if (resolvedImagesRef?.img) {
    try {
      resolvedImagesRef.img = await resolveFileUrl(resolvedImagesRef.img, 3600);
    } catch (err) {
      console.warn('resolveFileUrl failed for imagesRef.img:', err.message);
    }
  }

  return { resolvedAvatar, resolvedImagesRef };
}

async function cleanupLegacyStudentShadowUsers(student, cleanEmail) {
  if (!student || !student.schoolId) return;
  const studentSchoolId = String(student.schoolId).trim().toUpperCase();
  const studentAdm = String(student.admissionNumber || '').trim().toUpperCase();
  const studentId = String(student._id || student.id || '');
  const emailToClean = normalizeEmail(cleanEmail || student.email);

  if (checkFallback()) {
    const legacyUsers = (FallbackDb.find('users') || []).filter(
      (u) =>
        String(u.schoolId || '').trim().toUpperCase() === studentSchoolId &&
        (u.role === 'student' || u.role === 'parent') &&
        ((emailToClean && normalizeEmail(u.email) === emailToClean) ||
          (studentAdm && String(u.admissionNumber || '').toUpperCase() === studentAdm) ||
          (studentId && String(u.profileId || '') === studentId))
    );
    for (const legacy of legacyUsers) {
      FallbackDb.delete('users', legacy.id || legacy._id);
    }
    return;
  }

  const orTerms = [];
  if (emailToClean) orTerms.push({ email: emailToClean });
  if (studentAdm) orTerms.push({ admissionNumber: studentAdm });
  if (studentId) orTerms.push({ profileId: studentId });
  if (!orTerms.length) return;

  await User.deleteMany({
    schoolId: studentSchoolId,
    role: { $in: ['student', 'parent'] },
    $or: orTerms,
  })
    .setOptions({ skipTenantFilter: true })
    .catch(() => null);
}

async function loadAccountByIdAndModel(schoolId, userId, targetModel) {
  const cleanSchool = String(schoolId || '').trim().toUpperCase();
  const cleanId = String(userId || '').trim();
  if (!cleanId) return null;

  if (checkFallback()) {
    const collection = targetModel === 'Student' ? 'students' : 'users';
    const record = FallbackDb.findById(collection, cleanId);
    if (!record) return null;
    if (cleanSchool && String(record.schoolId || '').trim().toUpperCase() !== cleanSchool) {
      return null;
    }
    return {
      model: targetModel,
      doc:
        targetModel === 'Student'
          ? {
              ...record,
              role: 'student',
              username: (record.admissionNumber || record.email || '').toLowerCase(),
            }
          : record,
    };
  }

  if (targetModel === 'Student') {
    const stu = await Student.findOne({ _id: cleanId, ...(cleanSchool ? { schoolId: cleanSchool } : {}) })
      .setOptions({ skipTenantFilter: true });
    if (!stu) return null;
    stu.role = 'student';
    stu.username = (stu.admissionNumber || stu.email || '').toLowerCase();
    return { model: 'Student', doc: stu };
  }

  const usr = await User.findOne({
    _id: cleanId,
    role: { $nin: ['student', 'parent'] },
    ...(cleanSchool ? { schoolId: cleanSchool } : {}),
  }).setOptions({ skipTenantFilter: true });
  if (!usr) return null;
  return { model: 'User', doc: usr };
}

async function recordFailedLoginAttempt(user, targetModel) {
  const attempts = (Number(user.failedLoginAttempts) || 0) + 1;
  user.failedLoginAttempts = attempts;
  const isLockedNow = attempts >= MAX_LOGIN_ATTEMPTS;
  const lockUntil = isLockedNow ? new Date(Date.now() + LOCKOUT_DURATION_MS) : null;
  const targetId = user.id || user._id;

  if (checkFallback()) {
    const collection = targetModel === 'Student' ? 'students' : 'users';
    FallbackDb.update(collection, targetId, {
      failedLoginAttempts: attempts,
      ...(isLockedNow ? { lockUntil: lockUntil.toISOString() } : {}),
    });
  } else {
    const AuthModel = targetModel === 'Student' ? Student : User;
    await AuthModel.updateOne(
      { _id: targetId },
      {
        $set: {
          failedLoginAttempts: attempts,
          ...(isLockedNow ? { lockUntil } : {}),
        },
      }
    )
      .setOptions({ skipTenantFilter: true })
      .catch(() => null);
  }

  return { attempts, isLockedNow };
}

async function completeSuccessfulLogin({
  req,
  res,
  user,
  targetModel,
  schoolInfo,
  action = 'LOGIN',
  twoFactorActive = false,
}) {
  const { accessToken, refreshToken } = generateTokens(user, schoolInfo);
  const loginEntry = {
    ip: extractClientIp(req),
    userAgent: req.headers?.['user-agent'] || '',
    timestamp: new Date(),
  };
  const targetId = user.id || user._id;
  const loginHistory = [...(user.loginHistory || []), loginEntry].slice(-20);

  if (checkFallback()) {
    const collection = targetModel === 'Student' ? 'students' : 'users';
    FallbackDb.update(collection, targetId, {
      refreshToken,
      lastLogin: loginEntry.timestamp.toISOString(),
      loginHistory,
      failedLoginAttempts: 0,
      lockUntil: null,
      ...(targetModel === 'Student' ? { accountExpiryDate: null } : {}),
    });
  } else {
    const AuthModel = targetModel === 'Student' ? Student : User;
    await AuthModel.updateOne(
      { _id: targetId },
      {
        $set: {
          refreshToken,
          lastLogin: loginEntry.timestamp,
          loginHistory,
          failedLoginAttempts: 0,
          lockUntil: null,
          ...(targetModel === 'Student' ? { accountExpiryDate: null } : {}),
        },
      }
    ).setOptions({ skipTenantFilter: true });
    user.refreshToken = refreshToken;
    user.lastLogin = loginEntry.timestamp;
    user.loginHistory = loginHistory;
  }

  if (targetModel === 'Student') {
    await cleanupLegacyStudentShadowUsers(user, user.email);
  }

  await logActivity({
    schoolId: user.schoolId,
    userId: targetId,
    action,
    module: 'auth',
    details:
      action === 'LOGIN_2FA'
        ? `User ${user.name || user.username} completed 2FA email login`
        : `User ${user.name || user.username} logged in`,
    ipAddress: loginEntry.ip,
    userAgent: loginEntry.userAgent,
  });

  res.cookie('refreshToken', refreshToken, refreshCookieOptions());

  const { resolvedAvatar, resolvedImagesRef } = await resolveAvatarForResponse(user);

  return sendSuccess(res, 'Login successful', null, 200, {
    schoolId: user.schoolId || schoolInfo?.schoolId,
    accessToken,
    school: schoolInfo,
    user: {
      id: targetId,
      username:
        user.username || (user.admissionNumber ? String(user.admissionNumber).toLowerCase() : undefined),
      employeeId: user.employeeId,
      admissionNumber: user.admissionNumber,
      email: user.email,
      isEmailVerified: Boolean(user.isEmailVerified),
      role: user.role || (targetModel === 'Student' ? 'student' : 'teacher'),
      name: user.name,
      avatar: resolvedAvatar,
      photo: resolvedAvatar,
      imagesRef: resolvedImagesRef,
      profileId: user.profileId || (targetModel === 'Student' ? targetId : undefined),
      forcePasswordChange: user.forcePasswordChange || false,
      twoFactorEnabled: Boolean(user.twoFactorEnabled),
      schoolTwoFactorEnabled: Boolean(twoFactorActive && !user.twoFactorEnabled),
    },
  });
}

// Authenticates credentials and either issues tokens or initiates an Email OTP 2FA challenge.
export const login = async (req, res) => {
  const { username, password, schoolCode } = req.body || {};

  if (typeof username !== 'string' || !username.trim() || typeof password !== 'string' || !password) {
    return sendBadRequest(res, 'Please provide email/username and password');
  }

  try {
    const resolved = await resolveAuthCandidates({
      identifier: username,
      schoolCode: typeof schoolCode === 'string' && schoolCode.trim()
        ? schoolCode
        : req.headers?.['x-school-id'] ||
          req.headers?.['x-collection-name'] ||
          req.get?.('x-school-id') ||
          req.get?.('x-collection-name') ||
          '',
      allowContact: true,
    });

    if (!resolved.valid) {
      return sendBadRequest(res, resolved.error || 'Invalid login details');
    }
    if (resolved.isParent || req.body?.role === 'parent') {
      return sendForbidden(res, 'Parent login is not enabled in this system.');
    }
    if (resolved.schoolNotFound || !resolved.candidates.length) {
      return sendUnauthorized(res, 'Invalid credentials');
    }

    let picked = null;
    if (!resolved.ambiguousSchool) {
      picked = pickBestCandidate(resolved.candidates);
    } else {
      let lockedMatch = null;
      for (const candidate of resolved.candidates) {
        const isCandidateLocked =
          candidate.doc.lockUntil && new Date(candidate.doc.lockUntil) > new Date();
        if (!(await verifyAccountPassword(candidate.doc, password))) {
          continue;
        }
        if (isCandidateLocked) {
          if (!lockedMatch) lockedMatch = candidate;
          continue;
        }
        picked = candidate;
        break;
      }
      if (!picked && lockedMatch) {
        picked = lockedMatch;
      }
      if (!picked) {
        return res.status(409).json({
          success: false,
          requiresSchoolCode: true,
          message:
            'Multiple schools match this ID. Please enter your School Code or sign in with your registered email.',
        });
      }
    }

    if (!picked) {
      return sendUnauthorized(res, 'Invalid credentials');
    }

    const { model: targetModel, doc: user } = picked;

    if (user.lockUntil && new Date(user.lockUntil) > new Date()) {
      const remainingMinutes = Math.max(
        1,
        Math.ceil((new Date(user.lockUntil).getTime() - Date.now()) / (60 * 1000))
      );
      return res.status(429).json({
        success: false,
        isLocked: true,
        remainingMinutes,
        message: `Account is temporarily locked due to ${MAX_LOGIN_ATTEMPTS} failed login attempts. Please try again in ${remainingMinutes} minute(s).`,
      });
    }

    if (user.lockUntil && new Date(user.lockUntil) <= new Date()) {
      user.failedLoginAttempts = 0;
      user.lockUntil = null;
    }

    const isMatch = await verifyAccountPassword(user, password);
    if (!isMatch) {
      const { isLockedNow, attempts } = await recordFailedLoginAttempt(user, targetModel);
      if (isLockedNow) {
        return res.status(429).json({
          success: false,
          isLocked: true,
          remainingMinutes: 60,
          message: `Account has been locked for 1 hour due to ${MAX_LOGIN_ATTEMPTS} consecutive failed login attempts.`,
        });
      }
      const remainingAttempts = MAX_LOGIN_ATTEMPTS - attempts;
      return res.status(401).json({
        success: false,
        remainingAttempts,
        message: `Invalid credentials. You have ${remainingAttempts} attempt(s) remaining before account lockout.`,
      });
    }

    // Clear previous failed attempts once password succeeds
    user.failedLoginAttempts = 0;
    user.lockUntil = null;

    const statusErr = accountStatusError(user);
    if (statusErr) {
      return sendForbidden(res, statusErr);
    }

    let schoolInfo = null;
    let schoolDoc = null;
    if (user.schoolId) {
      req.schoolId = user.schoolId;
      req.usageSchoolId = String(user.schoolId);
      schoolDoc = await findSchoolAccess(String(user.schoolId));
      if (schoolDoc) {
        if (isSchoolHeld(schoolDoc)) return sendSchoolHold(res, schoolDoc);
        schoolInfo = buildSchoolPayload(schoolDoc, user.schoolId);
      }
    }

    const requiresTwoFactor = await isAccountTwoFactorEnabled(user, targetModel, user.schoolId);
    if (requiresTwoFactor) {
      if (!isDeliverableAccountEmail(user.email)) {
        return res.status(403).json({
          success: false,
          code: 'TWO_FACTOR_EMAIL_REQUIRED',
          message:
            'Two-factor authentication is enabled for this account, but no valid email address is registered. Please contact your school administrator.',
        });
      }

      const ipAddress = extractClientIp(req);
      const userAgent = req.headers?.['user-agent'] || '';
      const targetId = String(user.id || user._id);

      const challenge = await createChallengeRecord({
        purpose: 'login_2fa',
        schoolId: user.schoolId,
        userId: targetId,
        targetModel,
        email: user.email,
        ipAddress,
        userAgent,
      });

      const unusedBackupCount = await countUnusedBackupCodes({
        schoolId: user.schoolId,
        userId: targetId,
        targetModel,
      });
      const hasBackupCodes = unusedBackupCount > 0;
      let emailDeliveryError = null;

      try {
        await tenantContext.run(
          { schoolId: String(user.schoolId || '').toUpperCase(), schoolAccess: schoolDoc },
          () =>
            sendAuthOtpEmail({
              to: user.email,
              name: user.name || user.username || 'User',
              otp: challenge.otp,
              schoolId: user.schoolId,
              purpose: 'login_2fa',
              actor: { ...user, userId: targetId },
              expiryMinutes: Math.round(OTP_EXPIRY_SECONDS / 60),
            })
        );
      } catch (mailError) {
        if (!hasBackupCodes) {
          await deleteChallengeById(challenge.challengeId);
          return sendError(
            res,
            mailError?.statusCode === 429
              ? mailError.message
              : 'Unable to send your two-factor login verification email right now. Please try again shortly.',
            mailError?.statusCode || 503
          );
        }
        emailDeliveryError = mailError;
      }

      // Persist unlocked/cleared failed attempts while awaiting OTP
      if (checkFallback()) {
        FallbackDb.update(targetModel === 'Student' ? 'students' : 'users', targetId, {
          failedLoginAttempts: 0,
          lockUntil: null,
        });
      } else {
        const AuthModel = targetModel === 'Student' ? Student : User;
        await AuthModel.updateOne(
          { _id: targetId },
          { $set: { failedLoginAttempts: 0, lockUntil: null } }
        )
          .setOptions({ skipTenantFilter: true })
          .catch(() => null);
      }

      const twoFactorToken = signAuthChallengeToken(
        {
          tokenType: 'login_2fa',
          challengeId: challenge.challengeId,
          userId: targetId,
          schoolId: user.schoolId,
          targetModel,
        },
        OTP_EXPIRY_SECONDS
      );

      await logActivity({
        schoolId: user.schoolId,
        userId: targetId,
        action: 'LOGIN_2FA_OTP_SENT',
        module: 'auth',
        details: emailDeliveryError
          ? 'Issued 2FA login challenge with backup code fallback because email delivery failed'
          : `Sent 2FA login verification OTP to ${maskEmailAddress(user.email)}`,
        ipAddress,
        userAgent,
      });

      const maskedEmail = maskEmailAddress(user.email);
      return sendSuccess(
        res,
        emailDeliveryError
          ? `Could not deliver email to ${maskedEmail}, but you can sign in using one of your Backup Recovery Codes.`
          : `A 6-digit login verification code has been sent to ${maskedEmail}.`,
        null,
        200,
        {
          requiresTwoFactor: true,
          twoFactorMethod: 'email',
          twoFactorToken,
          maskedEmail,
          hasBackupCodes,
          emailSendFailed: Boolean(emailDeliveryError),
          expiresInSeconds: challenge.expiresInSeconds,
          resendAfterSeconds: challenge.resendAfterSeconds,
        }
      );
    }

    return completeSuccessfulLogin({
      req,
      res,
      user,
      targetModel,
      schoolInfo,
      action: 'LOGIN',
      twoFactorActive: Boolean(user.twoFactorEnabled),
    });
  } catch (error) {
    console.error('Login error:', error);
    return sendError(res, 'Server error during login', 500);
  }
};

async function finalizeTwoFactorLogin({ req, res, challenge, action = 'LOGIN_2FA' }) {
  const loaded = await loadAccountByIdAndModel(
    challenge.schoolId,
    challenge.userId,
    challenge.targetModel
  );
  if (!loaded) {
    return sendUnauthorized(res, 'Account is no longer available.');
  }

  const { model: targetModel, doc: user } = loaded;
  const statusErr = accountStatusError(user);
  if (statusErr) {
    return sendForbidden(res, statusErr);
  }

  if (user.lockUntil && new Date(user.lockUntil) > new Date()) {
    return sendForbidden(res, 'Account is temporarily locked. Please try again later.');
  }

  let schoolInfo = null;
  if (user.schoolId) {
    req.schoolId = user.schoolId;
    req.usageSchoolId = String(user.schoolId);
    const schoolDoc = await findSchoolAccess(String(user.schoolId));
    if (schoolDoc) {
      if (isSchoolHeld(schoolDoc)) return sendSchoolHold(res, schoolDoc);
      schoolInfo = buildSchoolPayload(schoolDoc, user.schoolId);
    }
  }

  return completeSuccessfulLogin({
    req,
    res,
    user,
    targetModel,
    schoolInfo,
    action,
    twoFactorActive: true,
  });
}

// Completes login after verifying the 6-digit Email OTP challenge for 2FA.
export const verifyLoginTwoFactorOtp = async (req, res) => {
  try {
    const { twoFactorToken, otp } = req.body || {};
    const decoded = verifyAuthChallengeToken(twoFactorToken, 'login_2fa');
    if (!decoded) {
      return sendUnauthorized(res, 'Your login verification session has expired. Please sign in again.');
    }

    if (typeof otp !== 'string' && typeof otp !== 'number') {
      return sendBadRequest(res, 'Enter the 6-digit verification code sent to your email.');
    }

    const result = await verifyAndConsumeOtpChallenge({
      challengeId: decoded.challengeId,
      purpose: 'login_2fa',
      otp: String(otp).trim(),
    });

    if (!result.ok) {
      if (result.reason === 'invalid_format') {
        return sendBadRequest(res, 'Please enter a valid 6-digit verification code.');
      }
      if (result.reason === 'locked') {
        return res.status(429).json({
          success: false,
          challengeExpired: true,
          message: 'Too many incorrect verification attempts. Please sign in again to get a new code.',
        });
      }
      if (result.reason === 'mismatch') {
        return res.status(401).json({
          success: false,
          remainingAttempts: result.remainingAttempts,
          message: `Invalid verification code. ${result.remainingAttempts} attempt(s) remaining.`,
        });
      }
      return sendUnauthorized(res, 'Verification code has expired or is no longer valid. Please sign in again.');
    }

    return finalizeTwoFactorLogin({ req, res, challenge: result.challenge, action: 'LOGIN_2FA' });
  } catch (error) {
    console.error('verifyLoginTwoFactorOtp error:', error);
    return sendError(res, 'Failed to verify login OTP', 500);
  }
};

// Completes login using a single-use Backup Recovery Code if the user lost email access.
export const verifyLoginTwoFactorBackupCode = async (req, res) => {
  try {
    const { twoFactorToken, backupCode } = req.body || {};
    const decoded = verifyAuthChallengeToken(twoFactorToken, 'login_2fa');
    if (!decoded) {
      return sendUnauthorized(res, 'Your login verification session has expired. Please sign in again.');
    }

    const result = await verifyAndConsumeLoginChallengeByBackupCode({
      challengeId: decoded.challengeId,
      rawCode: backupCode,
    });

    if (!result.ok) {
      if (result.reason === 'invalid_format') {
        return sendBadRequest(res, 'Enter a valid 8-character backup recovery code (e.g. ABCD-EFGH).');
      }
      if (result.reason === 'locked') {
        return res.status(429).json({
          success: false,
          challengeExpired: true,
          message: 'Too many incorrect recovery attempts. Please sign in again.',
        });
      }
      if (result.reason === 'mismatch') {
        return res.status(401).json({
          success: false,
          remainingAttempts: result.remainingAttempts,
          message: `Invalid or already used backup recovery code. ${result.remainingAttempts} attempt(s) remaining.`,
        });
      }
      return sendUnauthorized(res, 'Login verification session expired. Please sign in again.');
    }

    return finalizeTwoFactorLogin({
      req,
      res,
      challenge: result.challenge,
      action: 'LOGIN_2FA_BACKUP_CODE',
    });
  } catch (error) {
    console.error('verifyLoginTwoFactorBackupCode error:', error);
    return sendError(res, 'Failed to verify backup recovery code', 500);
  }
};

// Resends a fresh 6-digit Email OTP during an active 2FA login challenge.
export const resendLoginTwoFactorOtp = async (req, res) => {
  try {
    const { twoFactorToken } = req.body || {};
    const decoded = verifyAuthChallengeToken(twoFactorToken, 'login_2fa');
    if (!decoded) {
      return sendUnauthorized(res, 'Your login verification session has expired. Please sign in again.');
    }

    const refreshed = await refreshChallengeOtp({
      challengeId: decoded.challengeId,
      purpose: 'login_2fa',
      ipAddress: extractClientIp(req),
      userAgent: req.headers?.['user-agent'] || '',
    });

    if (!refreshed.ok) {
      if (refreshed.reason === 'cooldown') {
        return res.status(429).json({
          success: false,
          retryAfterSeconds: refreshed.retryAfterSeconds,
          message: `Please wait ${refreshed.retryAfterSeconds} second(s) before requesting a new code.`,
        });
      }
      if (refreshed.reason === 'max_resends') {
        return res.status(429).json({
          success: false,
          challengeExpired: true,
          message: 'Maximum OTP resend limit reached. Please sign in again.',
        });
      }
      return sendUnauthorized(res, 'Verification session has expired. Please sign in again.');
    }

    const loaded = await loadAccountByIdAndModel(
      refreshed.challenge.schoolId,
      refreshed.challenge.userId,
      refreshed.challenge.targetModel
    );
    if (!loaded || accountStatusError(loaded.doc)) {
      await deleteChallengeById(decoded.challengeId);
      return sendUnauthorized(res, 'Account is unavailable.');
    }

    const { doc: user } = loaded;
    const schoolDoc = user.schoolId ? await findSchoolAccess(String(user.schoolId)) : null;
    if (schoolDoc && isSchoolHeld(schoolDoc)) {
      return sendSchoolHold(res, schoolDoc);
    }

    await tenantContext.run(
      { schoolId: String(user.schoolId || '').toUpperCase(), schoolAccess: schoolDoc },
      () =>
        sendAuthOtpEmail({
          to: user.email,
          name: user.name || user.username || 'User',
          otp: refreshed.otp,
          schoolId: user.schoolId,
          purpose: 'login_2fa',
          actor: { ...user, userId: String(user.id || user._id) },
          expiryMinutes: Math.round(OTP_EXPIRY_SECONDS / 60),
        })
    );

    const maskedEmail = maskEmailAddress(user.email);
    return sendSuccess(
      res,
      `A fresh 6-digit verification code has been sent to ${maskedEmail}.`,
      null,
      200,
      {
        maskedEmail,
        expiresInSeconds: refreshed.expiresInSeconds,
        resendAfterSeconds: refreshed.resendAfterSeconds,
      }
    );
  } catch (error) {
    console.error('resendLoginTwoFactorOtp error:', error);
    return sendError(
      res,
      error?.statusCode === 429
        ? error.message
        : 'Unable to resend verification code right now.',
      error?.statusCode || 500
    );
  }
};

// Logs out the user by clearing the refreshToken cookie and database record.
export const logout = async (req, res) => {
  const refreshToken = req.cookies?.refreshToken;

  if (refreshToken) {
    if (checkFallback()) {
      const user =
        FallbackDb.findOne('users', { refreshToken }) ||
        FallbackDb.findOne('students', { refreshToken });
      if (user) {
        if (user.role === 'student') {
          FallbackDb.update('students', user.id, { refreshToken: null });
        } else {
          FallbackDb.update('users', user.id, { refreshToken: null });
        }
      }
    } else {
      try {
        let user = await User.findOne({ refreshToken }).setOptions({ skipTenantFilter: true });
        let isStudentRecord = false;
        if (!user) {
          user = await Student.findOne({ refreshToken }).setOptions({ skipTenantFilter: true });
          isStudentRecord = Boolean(user);
        }
        if (user) {
          const AuthModel = isStudentRecord ? Student : User;
          await AuthModel.updateOne(
            { _id: user._id },
            { $set: { refreshToken: null } }
          ).setOptions({ skipTenantFilter: true });
        }
      } catch (error) {
        console.error('Error clearing refresh token:', error);
      }
    }
  }

  res.clearCookie('refreshToken', refreshCookieOptions());
  return sendSuccess(res, 'Logged out successfully');
};

// Rotates access token using a valid refreshToken.
export const refresh = async (req, res) => {
  const refreshToken = req.cookies?.refreshToken;

  if (!refreshToken) {
    return sendUnauthorized(res, 'Refresh token missing');
  }

  try {
    let user = null;
    const claims = verifyRefreshToken(refreshToken);

    if (checkFallback()) {
      user =
        claims.role === 'student'
          ? FallbackDb.findOne('students', { refreshToken })
          : FallbackDb.findOne('users', { refreshToken });
      if (user && claims.role === 'student') user = { ...user, role: 'student' };
      if (!user) {
        return sendUnauthorized(res, 'Invalid refresh token');
      }
    } else {
      user = await User.findOne({ refreshToken }).setOptions({ skipTenantFilter: true });
      if (!user) {
        user = await Student.findOne({ refreshToken }).setOptions({ skipTenantFilter: true });
        if (user) {
          user.role = 'student';
          user.username = user.admissionNumber?.toLowerCase();
        }
      }
      if (!user) {
        return sendUnauthorized(res, 'Invalid refresh token');
      }
    }

    if (claims.role === 'student') {
      const accessError = studentAccessError(user);
      if (accessError) return sendForbidden(res, accessError);
      if ((claims.statusVersion || 0) !== (user.statusVersion || 0) || user.role !== 'student') {
        return sendUnauthorized(res, 'Sign in again to access your student account.');
      }
    }
    if (user.isActive === false || user.status === 'inactive') {
      return sendForbidden(res, 'This account is inactive.');
    }
    if (user.role !== 'student' && user.accountExpiryDate && new Date(user.accountExpiryDate) < new Date()) {
      return sendForbidden(res, 'Account has expired.');
    }
    if (user.lockUntil && new Date(user.lockUntil) > new Date()) {
      return sendForbidden(res, 'Account is temporarily locked.');
    }

    let schoolInfo = null;
    const schoolId = user.schoolId || claims.schoolId;
    if (schoolId) {
      req.usageSchoolId = String(schoolId);
      const school = await findSchoolAccess(String(schoolId));
      if (isSchoolHeld(school)) return sendSchoolHold(res, school);
      if (school) {
        schoolInfo = buildSchoolPayload(school, schoolId);
      }
    }
    const { accessToken, refreshToken: newRefreshToken } = generateTokens(user, schoolInfo);

    if (checkFallback()) {
      if (user.role === 'student') {
        FallbackDb.update('students', user.id, { refreshToken: newRefreshToken });
      } else {
        FallbackDb.update('users', user.id, { refreshToken: newRefreshToken });
      }
    } else {
      const AuthModel = user.role === 'student' ? Student : User;
      await AuthModel.updateOne(
        { _id: user._id },
        { $set: { refreshToken: newRefreshToken } }
      ).setOptions({ skipTenantFilter: true });
      user.refreshToken = newRefreshToken;
    }

    res.cookie('refreshToken', newRefreshToken, refreshCookieOptions());

    return res.json({
      success: true,
      accessToken,
      schoolId: user.schoolId || schoolInfo?.schoolId,
      school: schoolInfo,
    });
  } catch (error) {
    if (['TokenExpiredError', 'JsonWebTokenError'].includes(error.name)) {
      return sendUnauthorized(res, 'Invalid refresh token');
    }
    console.error('Refresh token error:', error);
    return sendUnauthorized(res, 'Session expired, please login again');
  }
};

// Returns currently authenticated user context.
export const getMe = async (req, res) => {
  if (!req.user) {
    return sendUnauthorized(res, 'User context missing');
  }

  let schoolInfo = null;
  const schoolId = req.user?.schoolId || req.schoolId;

  if (schoolId) {
    try {
      const school = checkFallback()
        ? FallbackDb.findById('schools', schoolId) || FallbackDb.findOne('schools', { schoolId })
        : await School.findOne({ $or: [{ _id: schoolId }, { schoolId }] }).lean();

      if (school) {
        schoolInfo = {
          schoolId: school.schoolId || school._id,
          schoolName: school.schoolName,
          schoolCode: school.schoolCode,
          schoolLogo: school.schoolLogo || '',
          schoolMotto: school.schoolMotto || '',
          contactEmail: school.contactEmail || '',
          schoolPhone: school.schoolPhone || '',
          address: school.address || {},
          board: school.board || 'CBSE',
          status: school.status || 'active',
        };
      }
    } catch (_err) {
      // ignore
    }
  }

  return sendSuccess(res, undefined, null, 200, {
    user: {
      id: req.user.id || req.user._id,
      username: req.user.username,
      employeeId: req.user.employeeId,
      admissionNumber: req.user.admissionNumber,
      email: req.user.email,
      isEmailVerified: Boolean(req.user.isEmailVerified),
      role: req.user.role || 'student',
      name: req.user.name,
      avatar: req.user.avatar || req.user.photo || req.user.imagesRef?.img || '',
      photo: req.user.photo || req.user.avatar || req.user.imagesRef?.img || '',
      imagesRef: req.user.imagesRef || {
        id: '',
        img: req.user.avatar || req.user.photo || '',
      },
      profileId:
        req.user.profileId || (req.user.role === 'student' ? req.user.id || req.user._id : undefined),
      forcePasswordChange: req.user.forcePasswordChange || false,
      twoFactorEnabled: req.user.twoFactorEnabled || false,
    },
    school: schoolInfo,
  });
};

export const signup = async (_req, res) => {
  return sendForbidden(
    res,
    'Public registration is disabled. Institutional onboarding is managed exclusively via the RGES Super Admin Portal.'
  );
};

export const getSetupStatus = async (_req, res) => {
  return sendSuccess(res, undefined, null, 200, {
    hasUsers: true,
    exists: true,
    isSetupRequired: false,
    registrationMode: 'admin-portal',
    message: 'Institutional onboarding is managed exclusively via RGES Super Admin Portal.',
  });
};

export const sendSetupOtp = async (_req, res) => {
  return sendForbidden(
    res,
    'Public registration is disabled. Institutional onboarding is managed exclusively via the RGES Super Admin Portal.'
  );
};

export const verifySetupOtp = async (_req, res) => {
  return sendForbidden(
    res,
    'Public registration is disabled. Institutional onboarding is managed exclusively via the RGES Super Admin Portal.'
  );
};

// Public endpoint to verify school status and metadata prior to user login.
export const checkSchoolStatus = async (req, res) => {
  try {
    const rawIdentifier =
      req.query.identifier ||
      req.body?.identifier ||
      req.query.schoolId ||
      req.body?.schoolId ||
      '';

    if (typeof rawIdentifier !== 'string' || !rawIdentifier.trim()) {
      return sendBadRequest(res, 'Identifier is required to verify school status');
    }

    const parsed = normalizeAuthIdentifier(rawIdentifier);
    if (!parsed.valid) {
      return sendBadRequest(res, parsed.error || 'Invalid identifier');
    }

    let school = null;
    if (checkFallback()) {
      school = (FallbackDb.find('schools') || []).find(
        (s) =>
          String(s.schoolId || '').toUpperCase() === parsed.cleanUpper ||
          String(s._id || '').toUpperCase() === parsed.cleanUpper ||
          String(s.schoolCode || '').toUpperCase() === parsed.cleanUpper ||
          String(s.collectionName || '').toLowerCase() === parsed.cleanLower
      );
    } else {
      school = await School.findOne({
        $or: [
          { schoolId: parsed.cleanUpper },
          { _id: parsed.cleanUpper },
          { schoolCode: parsed.cleanUpper },
          { collectionName: parsed.cleanLower },
          { schoolId: parsed.cleanLower },
        ],
      }).lean();
    }

    if (!school) {
      const resolved = await resolveAuthCandidates({
        identifier: parsed.trimmed,
        allowContact: true,
      });
      const picked = resolved.ambiguousSchool ? null : pickBestCandidate(resolved.candidates);
      if (picked?.schoolId) {
        school = await findSchoolForAuth(picked.schoolId);
      }
    }

    if (!school) {
      return res.status(200).json({
        success: true,
        status: 'unknown',
        schoolStatus: 'unknown',
        message: 'No school associated with this identifier yet.',
      });
    }

    const schoolId = school.schoolId || school._id;
    req.usageSchoolId = String(schoolId);

    if (isSchoolHeld(school)) {
      return sendSchoolHold(res, school, {
        schoolCode: school.schoolCode,
        schoolLogo: school.schoolLogo || '',
      });
    }

    return res.status(200).json({
      success: true,
      status: 'active',
      schoolStatus: 'active',
      schoolId,
      school: {
        schoolId,
        schoolName: school.schoolName,
        schoolCode: school.schoolCode,
        schoolLogo: school.schoolLogo || '',
        schoolMotto: school.schoolMotto || '',
        contactEmail: school.contactEmail || '',
        schoolPhone: school.schoolPhone || '',
        status: 'active',
      },
    });
  } catch (error) {
    console.error('checkSchoolStatus error:', error);
    return sendError(res, 'Failed to verify school status', 500);
  }
};

function createDummyForgotChallengeToken() {
  return signAuthChallengeToken(
    {
      tokenType: 'forgot_password_otp',
      challengeId: `dummy-${crypto.randomBytes(12).toString('hex')}`,
      dummy: true,
    },
    OTP_EXPIRY_SECONDS
  );
}

// Step 1 of Forgot Password: validates identifier, enforces throttling, and emails a 6-digit OTP.
export const requestForgotPasswordOtp = async (req, res) => {
  try {
    const { identifier, schoolCode } = req.body || {};
    const parsed = normalizeAuthIdentifier(identifier, typeof schoolCode === 'string' ? schoolCode : '');
    if (!parsed.valid) {
      return sendBadRequest(res, parsed.error || 'Please enter your registered email, username, or ID.');
    }

    const ipAddress = extractClientIp(req);
    const idRateKey = `${parsed.cleanLower}:${parsed.schoolCode || 'ANY'}`;
    const cooldownCheck = checkRateLimit(
      'forgot-password-otp-cooldown',
      idRateKey,
      1,
      OTP_RESEND_COOLDOWN_SECONDS * 1000
    );
    if (!cooldownCheck.allowed) {
      return res.status(429).json({
        success: false,
        retryAfterSeconds: cooldownCheck.retryAfterSeconds,
        message: `Please wait ${cooldownCheck.retryAfterSeconds} second(s) before requesting another verification code.`,
      });
    }

    const burstCheck = checkRateLimit('forgot-password-otp-burst', idRateKey, 5, 15 * 60 * 1000);
    if (!burstCheck.allowed) {
      return res.status(429).json({
        success: false,
        retryAfterSeconds: burstCheck.retryAfterSeconds,
        message: 'Too many password reset requests for this account. Please try again in a few minutes.',
      });
    }

    const resolved = await resolveAuthCandidates({
      identifier: parsed.trimmed,
      schoolCode: parsed.schoolCode,
      allowContact: false,
    });

    if (resolved.ambiguousSchool) {
      return res.status(409).json({
        success: false,
        requiresSchoolCode: true,
        message:
          'Multiple schools match this ID. Please enter your School Code or your registered email address.',
      });
    }

    const picked = pickBestCandidate(resolved.candidates);
    if (
      !picked ||
      resolved.isParent ||
      resolved.schoolNotFound ||
      accountStatusError(picked.doc) ||
      !isDeliverableAccountEmail(picked.doc.email)
    ) {
      // Anti-enumeration: identical 200 response shape without leaking existence or PII.
      return sendSuccess(res, FORGOT_GENERIC_MSG, null, 200, {
        challengeToken: createDummyForgotChallengeToken(),
        expiresInSeconds: OTP_EXPIRY_SECONDS,
        resendAfterSeconds: OTP_RESEND_COOLDOWN_SECONDS,
      });
    }

    const { model: targetModel, doc: user } = picked;
    const schoolDoc = user.schoolId ? await findSchoolAccess(String(user.schoolId)) : null;
    if (schoolDoc && isSchoolHeld(schoolDoc)) {
      return sendSchoolHold(res, schoolDoc);
    }

    const targetId = String(user.id || user._id);
    const userAgent = req.headers?.['user-agent'] || '';

    const challenge = await createChallengeRecord({
      purpose: 'forgot_password',
      schoolId: user.schoolId,
      userId: targetId,
      targetModel,
      email: user.email,
      ipAddress,
      userAgent,
    });

    try {
      await tenantContext.run(
        { schoolId: String(user.schoolId || '').toUpperCase(), schoolAccess: schoolDoc },
        () =>
          sendAuthOtpEmail({
            to: user.email,
            name: user.name || user.username || 'User',
            otp: challenge.otp,
            schoolId: user.schoolId,
            purpose: 'forgot_password',
            actor: { ...user, userId: targetId },
            expiryMinutes: Math.round(OTP_EXPIRY_SECONDS / 60),
          })
      );
    } catch (mailError) {
      await deleteChallengeById(challenge.challengeId);
      return sendError(
        res,
        mailError?.statusCode === 429
          ? mailError.message
          : 'Unable to send the password reset email right now. Please try again later.',
        mailError?.statusCode || 503
      );
    }

    await logActivity({
      schoolId: user.schoolId,
      userId: targetId,
      action: 'FORGOT_PASSWORD_OTP_SENT',
      module: 'auth',
      details: `Password reset OTP dispatched to ${maskEmailAddress(user.email)}`,
      ipAddress,
      userAgent,
    });

    const challengeToken = signAuthChallengeToken(
      {
        tokenType: 'forgot_password_otp',
        challengeId: challenge.challengeId,
      },
      OTP_EXPIRY_SECONDS
    );

    return sendSuccess(res, FORGOT_GENERIC_MSG, null, 200, {
      challengeToken,
      expiresInSeconds: challenge.expiresInSeconds,
      resendAfterSeconds: challenge.resendAfterSeconds,
    });
  } catch (error) {
    console.error('requestForgotPasswordOtp error:', error);
    return sendError(res, 'Failed to process password reset request', 500);
  }
};

// Step 2 of Forgot Password: verifies the 6-digit Email OTP and returns a single-use reset token.
export const verifyForgotPasswordOtp = async (req, res) => {
  try {
    const { challengeToken, otp } = req.body || {};
    const decoded = verifyAuthChallengeToken(challengeToken, 'forgot_password_otp');
    if (!decoded) {
      return sendBadRequest(res, 'Verification session expired. Please request a new code.');
    }

    const cleanOtp = typeof otp === 'string' || typeof otp === 'number' ? String(otp).trim() : '';
    if (!/^\d{6}$/.test(cleanOtp)) {
      return sendBadRequest(res, 'Please enter a valid 6-digit verification code.');
    }

    if (decoded.dummy) {
      return sendBadRequest(res, 'Invalid or expired verification code. Please check your details and try again.');
    }

    const result = await verifyAndConsumeOtpChallenge({
      challengeId: decoded.challengeId,
      purpose: 'forgot_password',
      otp: cleanOtp,
      upgradeToResetToken: true,
    });

    if (!result.ok) {
      if (result.reason === 'locked') {
        return res.status(429).json({
          success: false,
          challengeExpired: true,
          message: 'Too many incorrect verification attempts. Please request a new OTP.',
        });
      }
      if (result.reason === 'mismatch') {
        return res.status(401).json({
          success: false,
          remainingAttempts: result.remainingAttempts,
          message: `Invalid verification code. ${result.remainingAttempts} attempt(s) remaining.`,
        });
      }
      return sendBadRequest(res, 'Invalid or expired verification code. Please request a new code.');
    }

    const resetToken = signAuthChallengeToken(
      {
        tokenType: 'forgot_password_reset',
        challengeId: decoded.challengeId,
        resetSecret: result.resetSecret,
      },
      RESET_TOKEN_EXPIRY_SECONDS
    );

    return sendSuccess(res, 'Verification code confirmed. Enter your new password.', null, 200, {
      resetToken,
      expiresInSeconds: RESET_TOKEN_EXPIRY_SECONDS,
    });
  } catch (error) {
    console.error('verifyForgotPasswordOtp error:', error);
    return sendError(res, 'Failed to verify OTP', 500);
  }
};

// Resends a fresh 6-digit Email OTP for an active forgot-password challenge.
export const resendForgotPasswordOtp = async (req, res) => {
  try {
    const { challengeToken } = req.body || {};
    const decoded = verifyAuthChallengeToken(challengeToken, 'forgot_password_otp');
    if (!decoded) {
      return sendBadRequest(res, 'Verification session expired. Please start again.');
    }

    if (decoded.dummy) {
      const dummyCooldown = checkRateLimit(
        'forgot-dummy-resend',
        decoded.challengeId,
        1,
        OTP_RESEND_COOLDOWN_SECONDS * 1000
      );
      if (!dummyCooldown.allowed) {
        return res.status(429).json({
          success: false,
          retryAfterSeconds: dummyCooldown.retryAfterSeconds,
          message: `Please wait ${dummyCooldown.retryAfterSeconds} second(s) before requesting a new code.`,
        });
      }
      return sendSuccess(res, FORGOT_GENERIC_MSG, null, 200, {
        expiresInSeconds: OTP_EXPIRY_SECONDS,
        resendAfterSeconds: OTP_RESEND_COOLDOWN_SECONDS,
      });
    }

    const refreshed = await refreshChallengeOtp({
      challengeId: decoded.challengeId,
      purpose: 'forgot_password',
      ipAddress: extractClientIp(req),
      userAgent: req.headers?.['user-agent'] || '',
    });

    if (!refreshed.ok) {
      if (refreshed.reason === 'cooldown') {
        return res.status(429).json({
          success: false,
          retryAfterSeconds: refreshed.retryAfterSeconds,
          message: `Please wait ${refreshed.retryAfterSeconds} second(s) before requesting a new code.`,
        });
      }
      if (refreshed.reason === 'max_resends') {
        return res.status(429).json({
          success: false,
          challengeExpired: true,
          message: 'Maximum OTP resend limit reached. Please start over.',
        });
      }
      return sendBadRequest(res, 'Verification session expired. Please request a new OTP.');
    }

    const loaded = await loadAccountByIdAndModel(
      refreshed.challenge.schoolId,
      refreshed.challenge.userId,
      refreshed.challenge.targetModel
    );
    if (!loaded || accountStatusError(loaded.doc)) {
      await deleteChallengeById(decoded.challengeId);
      return sendSuccess(res, FORGOT_GENERIC_MSG, null, 200, {
        expiresInSeconds: OTP_EXPIRY_SECONDS,
        resendAfterSeconds: OTP_RESEND_COOLDOWN_SECONDS,
      });
    }

    const { doc: user } = loaded;
    const schoolDoc = user.schoolId ? await findSchoolAccess(String(user.schoolId)) : null;
    if (schoolDoc && isSchoolHeld(schoolDoc)) {
      return sendSchoolHold(res, schoolDoc);
    }

    await tenantContext.run(
      { schoolId: String(user.schoolId || '').toUpperCase(), schoolAccess: schoolDoc },
      () =>
        sendAuthOtpEmail({
          to: user.email,
          name: user.name || user.username || 'User',
          otp: refreshed.otp,
          schoolId: user.schoolId,
          purpose: 'forgot_password',
          actor: { ...user, userId: String(user.id || user._id) },
          expiryMinutes: Math.round(OTP_EXPIRY_SECONDS / 60),
        })
    );

    return sendSuccess(res, FORGOT_GENERIC_MSG, null, 200, {
      expiresInSeconds: refreshed.expiresInSeconds,
      resendAfterSeconds: refreshed.resendAfterSeconds,
    });
  } catch (error) {
    console.error('resendForgotPasswordOtp error:', error);
    return sendError(
      res,
      error?.statusCode === 429
        ? error.message
        : 'Unable to resend verification code right now.',
      error?.statusCode || 500
    );
  }
};

// Step 3 of Forgot Password: consumes single-use reset token, hashes password with bcrypt, and revokes active sessions.
export const resetPasswordWithOtp = async (req, res) => {
  try {
    const { resetToken, newPassword, confirmPassword } = req.body || {};
    const decoded = verifyAuthChallengeToken(resetToken, 'forgot_password_reset');
    if (!decoded) {
      return sendBadRequest(res, 'Your password reset session has expired. Please request a new OTP.');
    }

    const preview = await peekForgotPasswordResetChallenge({
      challengeId: decoded.challengeId,
      resetSecret: decoded.resetSecret,
    });
    if (!preview.ok) {
      return sendBadRequest(
        res,
        'Your password reset session has expired or was already used. Please request a new OTP.'
      );
    }

    const loaded = await loadAccountByIdAndModel(
      preview.challenge.schoolId,
      preview.challenge.userId,
      preview.challenge.targetModel
    );
    if (!loaded) {
      return sendBadRequest(res, 'Target account is no longer available.');
    }

    const { model: targetModel, doc: user } = loaded;
    const statusErr = accountStatusError(user);
    if (statusErr) {
      return sendForbidden(res, statusErr);
    }

    if (user.schoolId) {
      const schoolDoc = await findSchoolAccess(String(user.schoolId));
      if (schoolDoc && isSchoolHeld(schoolDoc)) {
        return sendSchoolHold(res, schoolDoc);
      }
    }

    const pwdCheck = validateStrongPassword(newPassword, confirmPassword, user);
    if (!pwdCheck.valid) {
      return sendBadRequest(res, pwdCheck.message);
    }

    const consumed = await consumeForgotPasswordResetChallenge({
      challengeId: decoded.challengeId,
      resetSecret: decoded.resetSecret,
    });
    if (!consumed.ok) {
      return sendBadRequest(
        res,
        'Your password reset session has expired or was already used. Please request a new OTP.'
      );
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    const targetId = String(user.id || user._id);

    if (checkFallback()) {
      const collection = targetModel === 'Student' ? 'students' : 'users';
      FallbackDb.update(collection, targetId, {
        password: hashedPassword,
        tempPassword: null,
        isEmailVerified: true,
        forcePasswordChange: false,
        failedLoginAttempts: 0,
        lockUntil: null,
        refreshToken: null,
      });
      if (targetModel === 'User') {
        const linkedTeacher = (FallbackDb.find('teachers') || []).find(
          (t) =>
            String(t.schoolId || '').toUpperCase() === String(user.schoolId || '').toUpperCase() &&
            (String(t.user || '') === targetId ||
              (user.employeeId && String(t.employeeId || '').toUpperCase() === String(user.employeeId).toUpperCase()))
        );
        if (linkedTeacher) {
          FallbackDb.update('teachers', linkedTeacher._id || linkedTeacher.id, {
            isEmailVerified: true,
            forcePasswordChange: false,
          });
        }
      }
    } else if (targetModel === 'Student') {
      await Student.updateOne(
        { _id: targetId },
        {
          $set: {
            password: hashedPassword,
            tempPassword: null,
            isEmailVerified: true,
            forcePasswordChange: false,
            failedLoginAttempts: 0,
            lockUntil: null,
            refreshToken: null,
          },
        }
      ).setOptions({ skipTenantFilter: true });
      await cleanupLegacyStudentShadowUsers(user, user.email);
    } else {
      await User.updateOne(
        { _id: targetId },
        {
          $set: {
            password: hashedPassword,
            tempPassword: null,
            isEmailVerified: true,
            forcePasswordChange: false,
            failedLoginAttempts: 0,
            lockUntil: null,
            refreshToken: null,
          },
        }
      ).setOptions({ skipTenantFilter: true });
      await Teacher.updateMany(
        {
          schoolId: user.schoolId,
          $or: [
            { user: targetId },
            ...(user.employeeId ? [{ employeeId: user.employeeId }] : []),
          ],
        },
        { $set: { isEmailVerified: true, forcePasswordChange: false } }
      )
        .setOptions({ skipTenantFilter: true })
        .catch(() => null);
    }

    await logActivity({
      schoolId: user.schoolId,
      userId: targetId,
      action: 'FORGOT_PASSWORD_RESET',
      module: 'auth',
      details: `Account password reset via Email OTP for ${user.name || user.username || user.email}`,
      ipAddress: extractClientIp(req),
      userAgent: req.headers?.['user-agent'] || '',
    });

    if (isDeliverableAccountEmail(user.email)) {
      tenantContext
        .run({ schoolId: String(user.schoolId || '').toUpperCase() }, () =>
          sendPasswordResetCompletedEmail({
            to: user.email,
            name: user.name || user.username || 'User',
            schoolId: user.schoolId,
            actor: { ...user, userId: targetId },
          })
        )
        .catch(() => null);
    }

    return sendSuccess(
      res,
      'Password reset successfully. You can now sign in with your new password.',
      null,
      200,
      {
        schoolId: user.schoolId,
        user: {
          username:
            user.username || (user.admissionNumber ? String(user.admissionNumber).toLowerCase() : undefined),
          admissionNumber: user.admissionNumber,
          employeeId: user.employeeId,
          name: user.name,
        },
      }
    );
  } catch (error) {
    console.error('resetPasswordWithOtp error:', error);
    return sendError(res, 'Failed to reset password', 500);
  }
};

// Rejects legacy unverified forgot/reset password requests that lack Email OTP verification.
export const legacyForgotPasswordDisabled = async (_req, res) => {
  return res.status(410).json({
    success: false,
    code: 'OTP_VERIFICATION_REQUIRED',
    message:
      'Direct unverified password reset has been disabled for security. Please verify an Email OTP before setting a new password.',
  });
};
