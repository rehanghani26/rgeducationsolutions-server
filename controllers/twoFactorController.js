import { checkFallback } from '../config/db.js';
import School from '../models/School.js';
import Setting from '../models/Setting.js';
import Student from '../models/Student.js';
import Teacher from '../models/Teacher.js';
import User from '../models/User.js';
import {
  countUnusedBackupCodes,
  createChallengeRecord,
  deleteChallengeById,
  generateBackupRecoveryCodes,
  isAccountTwoFactorEnabled,
  isDeliverableAccountEmail,
  isSchoolTwoFactorEnabled,
  maskEmailAddress,
  OTP_EXPIRY_SECONDS,
  OTP_RESEND_COOLDOWN_SECONDS,
  saveBackupRecoveryCodes,
  signAuthChallengeToken,
  verifyAccountPassword,
  verifyAndConsumeOtpChallenge,
  verifyAuthChallengeToken,
} from '../services/authOtpService.js';
import { FallbackDb } from '../services/dbFallback.js';
import { isEmailConfigured, sendAuthOtpEmail } from '../services/emailService.js';
import { allowsRoleAccess, normalizeRole } from '../services/roleAccessService.js';
import { saveSchoolSettings } from '../services/schoolSettingsService.js';
import { logActivity } from '../utils/activityLogger.js';
import { normalizeEmail } from '../utils/commonUtil.js';
import { checkRateLimit, extractClientIp } from '../utils/rateLimiter.js';
import {
  sendBadRequest,
  sendError,
  sendForbidden,
  sendNotFound,
  sendSuccess,
} from '../utils/responseUtil.js';
import { isStudentVisible } from '../utils/studentStatus.js';
import tenantContext from '../utils/tenantContext.js';

function getActorContext(req) {
  const schoolId = String(req.schoolId || req.user?.schoolId || '')
    .trim()
    .toUpperCase();
  const userId = String(req.user?.id || req.user?._id || '').trim();
  const role = normalizeRole(req.user?.role || 'student');
  const targetModel = role === 'student' ? 'Student' : 'User';
  return { schoolId, userId, role, targetModel };
}

function sameSchool(left, right) {
  return (
    String(left || '').trim().toUpperCase() ===
    String(right || '').trim().toUpperCase()
  );
}

async function loadFreshAccount(schoolId, userId, targetModel) {
  if (!userId) return null;
  if (checkFallback()) {
    const collection = targetModel === 'Student' ? 'students' : 'users';
    const row = FallbackDb.findById(collection, userId);
    if (!row) return null;
    if (schoolId && !sameSchool(row.schoolId, schoolId)) return null;
    return row;
  }

  const Model = targetModel === 'Student' ? Student : User;
  const doc = await Model.findById(userId)
    .setOptions({ skipTenantFilter: true })
    .lean();
  if (!doc) return null;
  if (schoolId && !sameSchool(doc.schoolId, schoolId)) return null;
  return doc;
}

async function persistTwoFactorPreference({ schoolId, userId, targetModel, enabled, verifyEmail = false }) {
  const patch = {
    twoFactorEnabled: Boolean(enabled),
    ...(verifyEmail ? { isEmailVerified: true } : {}),
  };

  if (checkFallback()) {
    const collection = targetModel === 'Student' ? 'students' : 'users';
    const existing = FallbackDb.findById(collection, userId);
    if (!existing || (schoolId && !sameSchool(existing.schoolId, schoolId))) return null;
    const updated = FallbackDb.update(collection, userId, patch);
    if (targetModel === 'User' && updated) {
      const linkedTeacher = (FallbackDb.find('teachers') || []).find(
        (t) =>
          sameSchool(t.schoolId, schoolId) &&
          (String(t.user || '') === userId ||
            (updated.employeeId &&
              String(t.employeeId || '').toUpperCase() === String(updated.employeeId).toUpperCase()))
      );
      if (linkedTeacher) {
        FallbackDb.update('teachers', linkedTeacher._id || linkedTeacher.id, patch);
      }
    }
    return updated;
  }

  const existing = await loadFreshAccount(schoolId, userId, targetModel);
  if (!existing) return null;

  if (targetModel === 'Student') {
    return Student.findByIdAndUpdate(
      existing._id,
      { $set: patch },
      { new: true }
    )
      .setOptions({ skipTenantFilter: true })
      .lean();
  }

  const updated = await User.findByIdAndUpdate(
    existing._id,
    { $set: patch },
    { new: true }
  )
    .setOptions({ skipTenantFilter: true })
    .lean();

  if (updated) {
    await Teacher.updateMany(
      {
        schoolId: updated.schoolId,
        $or: [
          { user: updated._id },
          ...(updated.employeeId ? [{ employeeId: updated.employeeId }] : []),
        ],
      },
      { $set: patch }
    )
      .setOptions({ skipTenantFilter: true })
      .catch(() => null);
  }
  return updated;
}

async function countAccountsWithoutDeliverableEmail(schoolId) {
  if (!schoolId) return 0;
  if (checkFallback()) {
    const usersMissing = (FallbackDb.find('users') || []).filter(
      (u) =>
        String(u.schoolId || '').trim().toUpperCase() === schoolId &&
        u.isActive !== false &&
        u.status !== 'inactive' &&
        !['student', 'parent'].includes(normalizeRole(u.role)) &&
        !isDeliverableAccountEmail(u.email)
    ).length;
    const studentsMissing = (FallbackDb.find('students') || []).filter(
      (s) =>
        String(s.schoolId || '').trim().toUpperCase() === schoolId &&
        isStudentVisible(s) &&
        (!s.status || s.status === 'active') &&
        !isDeliverableAccountEmail(s.email)
    ).length;
    return usersMissing + studentsMissing;
  }

  const [users, students] = await Promise.all([
    User.find({
      schoolId,
      isActive: { $ne: false },
      role: { $nin: ['student', 'parent'] },
    })
      .setOptions({ skipTenantFilter: true })
      .select('email')
      .lean(),
    Student.find({
      schoolId,
      $or: [{ status: 'active' }, { status: { $exists: false } }, { status: null }, { status: '' }],
    })
      .setOptions({ skipTenantFilter: true })
      .select('email')
      .lean(),
  ]);

  return [...users, ...students].filter((row) => !isDeliverableAccountEmail(row.email)).length;
}

// Returns personal & school-wide 2FA configuration for the signed-in user.
export const getTwoFactorStatus = async (req, res) => {
  try {
    const { schoolId, userId, role, targetModel } = getActorContext(req);
    const account = await loadFreshAccount(schoolId, userId, targetModel);
    if (!account) {
      return sendNotFound(res, 'Account not found.');
    }

    const [schoolPolicyEnabled, effectiveEnabled, remainingBackupCodesCount] = await Promise.all([
      isSchoolTwoFactorEnabled(schoolId),
      isAccountTwoFactorEnabled(account, targetModel, schoolId),
      countUnusedBackupCodes({ schoolId, userId, targetModel }),
    ]);

    const email = String(account.email || '').trim().toLowerCase();
    const hasValidEmail = isDeliverableAccountEmail(email);
    const canManageSchoolPolicy =
      role === 'super-admin' ||
      allowsRoleAccess(req.roleAccess, 'settings', 'UPDATE_SETTINGS');

    return sendSuccess(res, undefined, null, 200, {
      twoFactor: {
        personalEnabled: Boolean(account.twoFactorEnabled),
        schoolPolicyEnabled: Boolean(schoolPolicyEnabled),
        effectiveEnabled: Boolean(effectiveEnabled),
        method: 'email',
        email: hasValidEmail ? email : '',
        maskedEmail: hasValidEmail ? maskEmailAddress(email) : '',
        hasValidEmail,
        isEmailVerified: Boolean(account.isEmailVerified),
        canManageSchoolPolicy,
        canChangeOwnEmail: role === 'super-admin',
        remainingBackupCodesCount,
        emailConfigured: isEmailConfigured(),
      },
    });
  } catch (error) {
    console.error('getTwoFactorStatus error:', error);
    return sendError(res, 'Failed to load two-factor authentication settings.', 500);
  }
};

// Sends a 6-digit verification OTP to the authenticated user's email to enable or disable 2FA.
export const sendTwoFactorSettingsOtp = async (req, res) => {
  try {
    const { schoolId, userId, targetModel } = getActorContext(req);
    const action = String(req.body?.action || 'enable').trim().toLowerCase();
    if (!['enable', 'disable'].includes(action)) {
      return sendBadRequest(res, "Action must be 'enable' or 'disable'.");
    }

    const account = await loadFreshAccount(schoolId, userId, targetModel);
    if (!account) {
      return sendNotFound(res, 'Account not found.');
    }

    if (!isDeliverableAccountEmail(account.email)) {
      return sendBadRequest(
        res,
        'A valid email address must be registered on your account before enabling Email Two-Factor Authentication.'
      );
    }

    const rateKey = `${schoolId}:${userId}:${action}`;
    const cooldown = checkRateLimit(
      'two-factor-settings-cooldown',
      rateKey,
      1,
      OTP_RESEND_COOLDOWN_SECONDS * 1000
    );
    if (!cooldown.allowed) {
      return res.status(429).json({
        success: false,
        retryAfterSeconds: cooldown.retryAfterSeconds,
        message: `Please wait ${cooldown.retryAfterSeconds} second(s) before requesting another verification code.`,
      });
    }

    const ipAddress = extractClientIp(req);
    const userAgent = req.headers?.['user-agent'] || '';

    const challenge = await createChallengeRecord({
      purpose: 'toggle_2fa',
      action,
      schoolId,
      userId,
      targetModel,
      email: account.email,
      ipAddress,
      userAgent,
    });

    try {
      await tenantContext.run({ schoolId, schoolAccess: req.schoolAccess }, () =>
        sendAuthOtpEmail({
          to: account.email,
          name: account.name || account.username || 'User',
          otp: challenge.otp,
          schoolId,
          purpose: 'toggle_2fa',
          action,
          actor: req.user,
          expiryMinutes: Math.round(OTP_EXPIRY_SECONDS / 60),
        })
      );
    } catch (mailError) {
      await deleteChallengeById(challenge.challengeId);
      return sendError(
        res,
        mailError?.statusCode === 429
          ? mailError.message
          : 'Unable to send verification code to your email right now.',
        mailError?.statusCode || 503
      );
    }

    const challengeToken = signAuthChallengeToken(
      {
        tokenType: 'toggle_2fa',
        challengeId: challenge.challengeId,
        userId,
        schoolId,
        action,
      },
      OTP_EXPIRY_SECONDS
    );

    const maskedEmail = maskEmailAddress(account.email);
    return sendSuccess(
      res,
      `A 6-digit verification code has been sent to ${maskedEmail}.`,
      null,
      200,
      {
        challengeToken,
        maskedEmail,
        expiresInSeconds: challenge.expiresInSeconds,
        resendAfterSeconds: challenge.resendAfterSeconds,
      }
    );
  } catch (error) {
    console.error('sendTwoFactorSettingsOtp error:', error);
    return sendError(res, 'Failed to send two-factor verification OTP.', 500);
  }
};

// Verifies the Email OTP and enables personal Email 2FA on the user's account.
export const enableTwoFactorAuth = async (req, res) => {
  try {
    const { schoolId, userId, targetModel } = getActorContext(req);
    const { challengeToken, otp } = req.body || {};

    const decoded = verifyAuthChallengeToken(challengeToken, 'toggle_2fa');
    if (
      !decoded ||
      String(decoded.userId) !== userId ||
      String(decoded.schoolId || '').toUpperCase() !== schoolId ||
      decoded.action !== 'enable'
    ) {
      return sendBadRequest(res, 'Verification session expired or invalid. Please request a new OTP.');
    }

    const cleanOtp = typeof otp === 'string' || typeof otp === 'number' ? String(otp).trim() : '';
    const verified = await verifyAndConsumeOtpChallenge({
      challengeId: decoded.challengeId,
      purpose: 'toggle_2fa',
      otp: cleanOtp,
    });

    if (!verified.ok) {
      if (verified.reason === 'invalid_format') {
        return sendBadRequest(res, 'Enter the 6-digit verification code sent to your email.');
      }
      if (verified.reason === 'locked') {
        return res.status(429).json({
          success: false,
          challengeExpired: true,
          message: 'Too many incorrect attempts. Please request a new verification code.',
        });
      }
      if (verified.reason === 'mismatch') {
        return res.status(400).json({
          success: false,
          remainingAttempts: verified.remainingAttempts,
          message: `Invalid verification code. ${verified.remainingAttempts} attempt(s) remaining.`,
        });
      }
      return sendBadRequest(res, 'Verification code has expired. Please request a new one.');
    }

    const updated = await persistTwoFactorPreference({
      schoolId,
      userId,
      targetModel,
      enabled: true,
      verifyEmail: true,
    });
    if (!updated) {
      return sendNotFound(res, 'Account not found.');
    }

    const { plaintextCodes, hashedEntries } = generateBackupRecoveryCodes(userId, 8);
    await saveBackupRecoveryCodes({
      schoolId,
      userId,
      targetModel,
      hashedEntries,
    });

    await logActivity({
      schoolId,
      userId,
      action: 'ENABLE_TWO_FACTOR',
      module: 'profile',
      recordId: userId,
      details: `${updated.name || updated.email || userId} enabled Email Two-Factor Authentication`,
      ipAddress: extractClientIp(req),
      userAgent: req.headers?.['user-agent'] || '',
    });

    return sendSuccess(
      res,
      'Two-factor authentication via Email OTP is now enabled for your account.',
      null,
      200,
      {
        twoFactorEnabled: true,
        isEmailVerified: true,
        backupCodes: plaintextCodes,
        remainingBackupCodesCount: plaintextCodes.length,
      }
    );
  } catch (error) {
    console.error('enableTwoFactorAuth error:', error);
    return sendError(res, 'Failed to enable two-factor authentication.', 500);
  }
};

// Disables personal Email 2FA after verifying either current password or an Email OTP.
export const disableTwoFactorAuth = async (req, res) => {
  try {
    const { schoolId, userId, targetModel } = getActorContext(req);
    const { currentPassword, challengeToken, otp } = req.body || {};

    const account = await loadFreshAccount(schoolId, userId, targetModel);
    if (!account) {
      return sendNotFound(res, 'Account not found.');
    }

    if (challengeToken || otp) {
      const decoded = verifyAuthChallengeToken(challengeToken, 'toggle_2fa');
      if (
        !decoded ||
        String(decoded.userId) !== userId ||
        String(decoded.schoolId || '').toUpperCase() !== schoolId ||
        decoded.action !== 'disable'
      ) {
        return sendBadRequest(res, 'Verification session expired or invalid. Please request a new OTP.');
      }

      const cleanOtp = typeof otp === 'string' || typeof otp === 'number' ? String(otp).trim() : '';
      const verified = await verifyAndConsumeOtpChallenge({
        challengeId: decoded.challengeId,
        purpose: 'toggle_2fa',
        otp: cleanOtp,
      });

      if (!verified.ok) {
        if (verified.reason === 'invalid_format') {
          return sendBadRequest(res, 'Enter the 6-digit verification code sent to your email.');
        }
        if (verified.reason === 'locked') {
          return res.status(429).json({
            success: false,
            challengeExpired: true,
            message: 'Too many incorrect attempts. Please request a new verification code.',
          });
        }
        if (verified.reason === 'mismatch') {
          return res.status(400).json({
            success: false,
            remainingAttempts: verified.remainingAttempts,
            message: `Invalid verification code. ${verified.remainingAttempts} attempt(s) remaining.`,
          });
        }
        return sendBadRequest(res, 'Verification code has expired. Please request a new one.');
      }
    } else if (typeof currentPassword === 'string' && currentPassword) {
      const matches = await verifyAccountPassword(account, currentPassword);
      if (!matches) {
        return sendBadRequest(res, 'Current password is incorrect.');
      }
    } else {
      return sendBadRequest(
        res,
        'Verify with your current password or Email OTP to disable two-factor authentication.'
      );
    }

    await persistTwoFactorPreference({
      schoolId,
      userId,
      targetModel,
      enabled: false,
    });
    await saveBackupRecoveryCodes({
      schoolId,
      userId,
      targetModel,
      hashedEntries: [],
    });

    const schoolPolicyEnabled = await isSchoolTwoFactorEnabled(schoolId);

    await logActivity({
      schoolId,
      userId,
      action: 'DISABLE_TWO_FACTOR',
      module: 'profile',
      recordId: userId,
      details: `${account.name || account.email || userId} disabled personal Email Two-Factor Authentication`,
      ipAddress: extractClientIp(req),
      userAgent: req.headers?.['user-agent'] || '',
    });

    return sendSuccess(
      res,
      schoolPolicyEnabled
        ? 'Personal two-factor toggle disabled, though your school-wide 2FA policy still requires Email OTP on sign-in.'
        : 'Two-factor authentication has been disabled for your account.',
      null,
      200,
      {
        twoFactorEnabled: false,
        schoolPolicyEnabled,
      }
    );
  } catch (error) {
    console.error('disableTwoFactorAuth error:', error);
    return sendError(res, 'Failed to disable two-factor authentication.', 500);
  }
};

// Updates school-wide Email OTP 2FA enforcement (Setting.enableTwoFactor) for authorized admins.
export const updateSchoolTwoFactorPolicy = async (req, res) => {
  try {
    const { schoolId, userId } = getActorContext(req);
    if (typeof req.body?.enableTwoFactor !== 'boolean') {
      return sendBadRequest(res, 'enableTwoFactor must be a boolean value.');
    }

    const enableTwoFactor = req.body.enableTwoFactor;
    await saveSchoolSettings(req, { enableTwoFactor });
    const accountsWithoutEmailCount = enableTwoFactor
      ? await countAccountsWithoutDeliverableEmail(schoolId)
      : 0;

    await logActivity({
      schoolId,
      userId,
      action: 'UPDATE_SCHOOL_TWO_FACTOR_POLICY',
      module: 'settings',
      recordId: schoolId,
      details: `${req.user?.name || req.user?.username || userId} ${enableTwoFactor ? 'enabled' : 'disabled'} mandatory school-wide Email 2FA`,
      ipAddress: extractClientIp(req),
      userAgent: req.headers?.['user-agent'] || '',
    });

    return sendSuccess(
      res,
      enableTwoFactor
        ? 'School-wide Email Two-Factor Authentication is now enabled for all logins.'
        : 'School-wide mandatory Two-Factor Authentication has been disabled.',
      null,
      200,
      {
        schoolPolicyEnabled: enableTwoFactor,
        accountsWithoutEmailCount,
      }
    );
  } catch (error) {
    console.error('updateSchoolTwoFactorPolicy error:', error);
    return sendError(res, 'Failed to update school-wide two-factor policy.', 500);
  }
};

// Regenerates 8 single-use Backup Recovery Codes after confirming current password.
export const regenerateTwoFactorBackupCodes = async (req, res) => {
  try {
    const { schoolId, userId, targetModel } = getActorContext(req);
    const { currentPassword } = req.body || {};
    if (typeof currentPassword !== 'string' || !currentPassword) {
      return sendBadRequest(res, 'Enter your current password to generate new backup recovery codes.');
    }

    const account = await loadFreshAccount(schoolId, userId, targetModel);
    if (!account) {
      return sendNotFound(res, 'Account not found.');
    }

    const effectiveEnabled = await isAccountTwoFactorEnabled(account, targetModel, schoolId);
    if (!account.twoFactorEnabled && !effectiveEnabled) {
      return sendBadRequest(res, 'Enable two-factor authentication before generating backup recovery codes.');
    }

    const matches = await verifyAccountPassword(account, currentPassword);
    if (!matches) {
      return sendBadRequest(res, 'Current password is incorrect.');
    }

    const { plaintextCodes, hashedEntries } = generateBackupRecoveryCodes(userId, 8);
    await saveBackupRecoveryCodes({
      schoolId,
      userId,
      targetModel,
      hashedEntries,
    });

    await logActivity({
      schoolId,
      userId,
      action: 'REGENERATE_TWO_FACTOR_BACKUP_CODES',
      module: 'profile',
      recordId: userId,
      details: `${account.name || account.email || userId} regenerated 2FA backup recovery codes`,
      ipAddress: extractClientIp(req),
      userAgent: req.headers?.['user-agent'] || '',
    });

    return sendSuccess(
      res,
      'New backup recovery codes generated. Previous unused codes have been invalidated.',
      null,
      200,
      {
        backupCodes: plaintextCodes,
        remainingBackupCodesCount: plaintextCodes.length,
      }
    );
  } catch (error) {
    console.error('regenerateTwoFactorBackupCodes error:', error);
    return sendError(res, 'Failed to regenerate backup recovery codes.', 500);
  }
};

async function findEmailConflictInSchool({ schoolId, cleanEmail, excludeUserId }) {
  if (!schoolId || !cleanEmail) return false;
  if (checkFallback()) {
    const userHit = (FallbackDb.find('users') || []).find(
      (u) =>
        sameSchool(u.schoolId, schoolId) &&
        String(u._id || u.id) !== excludeUserId &&
        normalizeEmail(u.email) === cleanEmail
    );
    if (userHit) return true;
    const studentHit = (FallbackDb.find('students') || []).find(
      (s) =>
        sameSchool(s.schoolId, schoolId) &&
        String(s._id || s.id) !== excludeUserId &&
        normalizeEmail(s.email) === cleanEmail
    );
    return Boolean(studentHit);
  }

  const [userHit, studentHit] = await Promise.all([
    User.findOne({
      schoolId,
      _id: { $ne: excludeUserId },
      email: cleanEmail,
    })
      .setOptions({ skipTenantFilter: true })
      .select('_id')
      .lean(),
    Student.findOne({
      schoolId,
      _id: { $ne: excludeUserId },
      email: cleanEmail,
    })
      .setOptions({ skipTenantFilter: true })
      .select('_id')
      .lean(),
  ]);
  return Boolean(userHit || studentHit);
}

// Sends an OTP to the NEW email after verifying current password so a Super Admin who lost old email can update it safely.
export const sendSuperAdminEmailChangeOtp = async (req, res) => {
  try {
    const { schoolId, userId, role, targetModel } = getActorContext(req);
    if (role !== 'super-admin') {
      return sendForbidden(res, 'Only a school Super Admin can use this email recovery change flow.');
    }

    const { currentPassword, newEmail } = req.body || {};
    const cleanNewEmail = normalizeEmail(newEmail);
    if (!isDeliverableAccountEmail(cleanNewEmail)) {
      return sendBadRequest(res, 'Enter a valid new email address.');
    }
    if (typeof currentPassword !== 'string' || !currentPassword) {
      return sendBadRequest(res, 'Enter your current account password to verify this change.');
    }

    const account = await loadFreshAccount(schoolId, userId, targetModel);
    if (!account) {
      return sendNotFound(res, 'Account not found.');
    }

    const matches = await verifyAccountPassword(account, currentPassword);
    if (!matches) {
      return sendBadRequest(res, 'Current password is incorrect.');
    }

    if (normalizeEmail(account.email) === cleanNewEmail) {
      return sendBadRequest(res, 'New email address matches your current email address.');
    }

    const hasConflict = await findEmailConflictInSchool({
      schoolId,
      cleanEmail: cleanNewEmail,
      excludeUserId: userId,
    });
    if (hasConflict) {
      return res.status(409).json({
        success: false,
        message: 'Another account in this school is already using that email address.',
      });
    }

    const rateKey = `${schoolId}:${userId}:change_email`;
    const cooldown = checkRateLimit(
      'two-factor-email-change-cooldown',
      rateKey,
      1,
      OTP_RESEND_COOLDOWN_SECONDS * 1000
    );
    if (!cooldown.allowed) {
      return res.status(429).json({
        success: false,
        retryAfterSeconds: cooldown.retryAfterSeconds,
        message: `Please wait ${cooldown.retryAfterSeconds} second(s) before requesting another verification code.`,
      });
    }

    const challenge = await createChallengeRecord({
      purpose: 'change_email',
      action: 'change_email',
      schoolId,
      userId,
      targetModel,
      email: cleanNewEmail,
      ipAddress: extractClientIp(req),
      userAgent: req.headers?.['user-agent'] || '',
    });

    try {
      await tenantContext.run({ schoolId, schoolAccess: req.schoolAccess }, () =>
        sendAuthOtpEmail({
          to: cleanNewEmail,
          name: account.name || account.username || 'Super Admin',
          otp: challenge.otp,
          schoolId,
          purpose: 'change_email',
          actor: req.user,
          expiryMinutes: Math.round(OTP_EXPIRY_SECONDS / 60),
        })
      );
    } catch (mailError) {
      await deleteChallengeById(challenge.challengeId);
      return sendError(
        res,
        mailError?.statusCode === 429
          ? mailError.message
          : 'Unable to send verification OTP to the new email address right now.',
        mailError?.statusCode || 503
      );
    }

    const challengeToken = signAuthChallengeToken(
      {
        tokenType: 'change_email',
        challengeId: challenge.challengeId,
        userId,
        schoolId,
        newEmail: cleanNewEmail,
      },
      OTP_EXPIRY_SECONDS
    );

    const maskedNewEmail = maskEmailAddress(cleanNewEmail);
    return sendSuccess(
      res,
      `A 6-digit verification code has been sent to ${maskedNewEmail}.`,
      null,
      200,
      {
        challengeToken,
        maskedNewEmail,
        expiresInSeconds: challenge.expiresInSeconds,
        resendAfterSeconds: challenge.resendAfterSeconds,
      }
    );
  } catch (error) {
    console.error('sendSuperAdminEmailChangeOtp error:', error);
    return sendError(res, 'Failed to send verification OTP to the new email address.', 500);
  }
};

// Verifies OTP sent to the NEW email and updates Super Admin email (syncing School.primaryAdmin).
export const confirmSuperAdminEmailChange = async (req, res) => {
  try {
    const { schoolId, userId, role, targetModel } = getActorContext(req);
    if (role !== 'super-admin') {
      return sendForbidden(res, 'Only a school Super Admin can use this email recovery change flow.');
    }

    const { challengeToken, otp, syncSchoolContactEmail = false } = req.body || {};
    const decoded = verifyAuthChallengeToken(challengeToken, 'change_email');
    if (
      !decoded ||
      String(decoded.userId) !== userId ||
      !sameSchool(decoded.schoolId, schoolId) ||
      !isDeliverableAccountEmail(decoded.newEmail)
    ) {
      return sendBadRequest(res, 'Email change session expired or invalid. Please start again.');
    }

    const cleanOtp = typeof otp === 'string' || typeof otp === 'number' ? String(otp).trim() : '';
    const verified = await verifyAndConsumeOtpChallenge({
      challengeId: decoded.challengeId,
      purpose: 'change_email',
      otp: cleanOtp,
    });

    if (!verified.ok) {
      if (verified.reason === 'invalid_format') {
        return sendBadRequest(res, 'Enter the 6-digit verification code sent to your new email.');
      }
      if (verified.reason === 'locked') {
        return res.status(429).json({
          success: false,
          challengeExpired: true,
          message: 'Too many incorrect verification attempts. Please request a new code.',
        });
      }
      if (verified.reason === 'mismatch') {
        return res.status(400).json({
          success: false,
          remainingAttempts: verified.remainingAttempts,
          message: `Invalid verification code. ${verified.remainingAttempts} attempt(s) remaining.`,
        });
      }
      return sendBadRequest(res, 'Verification code has expired. Please request a new one.');
    }

    const cleanNewEmail = normalizeEmail(decoded.newEmail);
    const account = await loadFreshAccount(schoolId, userId, targetModel);
    if (!account) {
      return sendNotFound(res, 'Account not found.');
    }

    const hasConflict = await findEmailConflictInSchool({
      schoolId,
      cleanEmail: cleanNewEmail,
      excludeUserId: userId,
    });
    if (hasConflict) {
      return res.status(409).json({
        success: false,
        message: 'Another account in this school is already using that email address.',
      });
    }

    const oldEmail = normalizeEmail(account.email);
    const oldUsername = String(account.username || '').trim().toLowerCase();
    const shouldSyncUsername = !oldUsername || oldUsername === oldEmail || oldUsername.includes('@');
    let nextUsername = account.username;

    if (shouldSyncUsername) {
      let usernameTaken = false;
      if (checkFallback()) {
        usernameTaken = (FallbackDb.find('users') || []).some(
          (u) =>
            sameSchool(u.schoolId, schoolId) &&
            String(u._id || u.id) !== userId &&
            String(u.username || '').trim().toLowerCase() === cleanNewEmail
        );
      } else {
        usernameTaken = Boolean(
          await User.findOne({
            schoolId: account.schoolId,
            _id: { $ne: account._id },
            username: cleanNewEmail,
          })
            .setOptions({ skipTenantFilter: true })
            .select('_id')
            .lean()
        );
      }
      if (!usernameTaken) {
        nextUsername = cleanNewEmail;
      }
    }

    const userPatch = {
      email: cleanNewEmail,
      isEmailVerified: true,
      ...(nextUsername ? { username: nextUsername } : {}),
    };

    if (checkFallback()) {
      FallbackDb.update('users', userId, userPatch);
      const schoolDoc = (FallbackDb.find('schools') || []).find((s) => sameSchool(s.schoolId || s._id, schoolId));
      if (schoolDoc) {
        const pa = schoolDoc.primaryAdmin || {};
        if (!pa.userId || String(pa.userId) === userId || normalizeEmail(pa.email) === oldEmail) {
          FallbackDb.update('schools', schoolDoc._id || schoolDoc.id, {
            primaryAdmin: { ...pa, email: cleanNewEmail, userId },
            ...(syncSchoolContactEmail ? { contactEmail: cleanNewEmail } : {}),
          });
        } else if (syncSchoolContactEmail) {
          FallbackDb.update('schools', schoolDoc._id || schoolDoc.id, { contactEmail: cleanNewEmail });
        }
      }
      if (syncSchoolContactEmail) {
        const currentSettings = FallbackDb.getSettings() || {};
        if (!currentSettings.schoolId || sameSchool(currentSettings.schoolId, schoolId)) {
          FallbackDb.updateSettings({ contactEmail: cleanNewEmail });
        }
      }
    } else {
      try {
        await User.findByIdAndUpdate(account._id, { $set: userPatch }).setOptions({ skipTenantFilter: true });
      } catch (err) {
        if (err?.code === 11000) {
          return res.status(409).json({
            success: false,
            message: 'Another account in this school already uses that email or username.',
          });
        }
        throw err;
      }

      const schoolDoc = await School.findOne({ $or: [{ schoolId }, { _id: schoolId }] }).lean();
      if (schoolDoc) {
        const pa = schoolDoc.primaryAdmin || {};
        const schoolPatch = {};
        if (!pa.userId || String(pa.userId) === userId || normalizeEmail(pa.email) === oldEmail) {
          schoolPatch['primaryAdmin.email'] = cleanNewEmail;
          schoolPatch['primaryAdmin.userId'] = userId;
        }
        if (syncSchoolContactEmail) {
          schoolPatch.contactEmail = cleanNewEmail;
        }
        if (Object.keys(schoolPatch).length) {
          await School.updateOne({ _id: schoolDoc._id }, { $set: schoolPatch });
        }
      }
      if (syncSchoolContactEmail) {
        await Setting.updateOne(
          { schoolId: account.schoolId },
          { $set: { contactEmail: cleanNewEmail } }
        ).setOptions({ skipTenantFilter: true });
      }
    }

    await logActivity({
      schoolId,
      userId,
      action: 'SUPER_ADMIN_EMAIL_CHANGED',
      module: 'profile',
      recordId: userId,
      details: `Super Admin updated account email from ${maskEmailAddress(oldEmail) || 'unset'} to ${maskEmailAddress(cleanNewEmail)}`,
      ipAddress: extractClientIp(req),
      userAgent: req.headers?.['user-agent'] || '',
    });

    return sendSuccess(
      res,
      `Super Admin email updated to ${cleanNewEmail}. Future logins & OTPs will use your new email.`,
      null,
      200,
      {
        email: cleanNewEmail,
        username: nextUsername,
        isEmailVerified: true,
        syncedSchoolContactEmail: Boolean(syncSchoolContactEmail),
      }
    );
  } catch (error) {
    console.error('confirmSuperAdminEmailChange error:', error);
    return sendError(res, 'Failed to update Super Admin email.', 500);
  }
};
