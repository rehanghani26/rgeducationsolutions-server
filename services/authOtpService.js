import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { checkFallback } from '../config/db.js';
import AuthChallenge from '../models/AuthChallenge.js';
import School from '../models/School.js';
import Setting from '../models/Setting.js';
import Student from '../models/Student.js';
import Teacher from '../models/Teacher.js';
import User from '../models/User.js';
import { FallbackDb } from './dbFallback.js';
import { isValidEmailAddress } from './emailVerificationService.js';
import { findSchoolAccess } from './schoolAccessService.js';
import { normalizeEmail } from '../utils/commonUtil.js';

export const OTP_EXPIRY_SECONDS = 10 * 60; // 10 minutes
export const RESET_TOKEN_EXPIRY_SECONDS = 10 * 60; // 10 minutes
export const OTP_RESEND_COOLDOWN_SECONDS = 60;
export const MAX_OTP_ATTEMPTS = 5;
export const MAX_OTP_RESENDS = 3;

const COMMON_WEAK_PASSWORDS = new Set([
  'password',
  'password1',
  'password123',
  '12345678',
  '123456789',
  '1234567890',
  'qwerty123',
  'admin123',
  'welcome1',
  'welcome123',
  'school123',
  'student123',
  'teacher123',
  'letmein1',
  'abc12345',
]);

function getBaseJwtSecret() {
  return process.env.JWT_SECRET || 'super_secret_jwt_access_key_ChangeMe';
}

function getChallengeJwtSecret() {
  return crypto
    .createHmac('sha256', getBaseJwtSecret())
    .update('rges-auth-challenge-jwt-v1')
    .digest('hex');
}

function getChallengeOtpSecret() {
  return crypto
    .createHmac('sha256', getBaseJwtSecret())
    .update('rges-auth-challenge-otp-v1')
    .digest('hex');
}

export function hashOtpValue(challengeId, otp) {
  return crypto
    .createHmac('sha256', getChallengeOtpSecret())
    .update(`${String(challengeId)}:${String(otp)}`)
    .digest('hex');
}

export function hashOpaqueToken(rawToken) {
  return crypto
    .createHmac('sha256', getChallengeOtpSecret())
    .update(`token:${String(rawToken)}`)
    .digest('hex');
}

function safeEqualHex(leftHex, rightHex) {
  if (
    typeof leftHex !== 'string' ||
    typeof rightHex !== 'string' ||
    !leftHex ||
    leftHex.length !== rightHex.length
  ) {
    return false;
  }
  try {
    return crypto.timingSafeEqual(Buffer.from(leftHex, 'hex'), Buffer.from(rightHex, 'hex'));
  } catch {
    return false;
  }
}

export function safeEqualText(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const leftBuf = Buffer.from(left, 'utf8');
  const rightBuf = Buffer.from(right, 'utf8');
  if (leftBuf.length !== rightBuf.length) {
    // Compare dummy equal-length buffer to keep timing uniform
    crypto.timingSafeEqual(leftBuf, leftBuf);
    return false;
  }
  return crypto.timingSafeEqual(leftBuf, rightBuf);
}

export function isBcryptHash(value) {
  return typeof value === 'string' && /^\$2[aby]\$\d{2}\$/.test(value);
}

export async function verifyAccountPassword(account, enteredPassword) {
  if (!account || typeof enteredPassword !== 'string' || !enteredPassword) {
    return false;
  }
  if (isBcryptHash(account.password)) {
    try {
      return await bcrypt.compare(enteredPassword, account.password);
    } catch {
      return false;
    }
  }
  if (account.password && safeEqualText(enteredPassword, String(account.password))) {
    return true;
  }
  if (account.tempPassword && safeEqualText(enteredPassword, String(account.tempPassword))) {
    return true;
  }
  return false;
}

export function maskEmailAddress(email = '') {
  const clean = normalizeEmail(email);
  const atIndex = clean.indexOf('@');
  if (atIndex <= 0) return '';
  const local = clean.slice(0, atIndex);
  const domain = clean.slice(atIndex + 1);
  const dotIndex = domain.lastIndexOf('.');
  const domainName = dotIndex > 0 ? domain.slice(0, dotIndex) : domain;
  const domainTld = dotIndex > 0 ? domain.slice(dotIndex) : '';

  const maskedLocal =
    local.length <= 2
      ? `${local[0] || '*'}*`
      : `${local[0]}${'*'.repeat(Math.min(4, Math.max(2, local.length - 2)))}${local[local.length - 1]}`;
  const maskedDomain =
    domainName.length <= 2
      ? `${domainName[0] || '*'}*`
      : `${domainName[0]}${'*'.repeat(Math.min(3, Math.max(1, domainName.length - 2)))}${domainName[domainName.length - 1]}`;

  return `${maskedLocal}@${maskedDomain}${domainTld}`;
}

export function normalizeAuthIdentifier(rawIdentifier, rawSchoolCode = '') {
  if (typeof rawIdentifier !== 'string') {
    return { valid: false, error: 'Please enter a valid email, username, or ID.' };
  }
  const trimmed = rawIdentifier.trim();
  if (!trimmed || trimmed.length > 200) {
    return { valid: false, error: 'Please enter a valid email, username, or ID.' };
  }
  if (rawSchoolCode !== undefined && rawSchoolCode !== null && typeof rawSchoolCode !== 'string') {
    return { valid: false, error: 'Invalid school code format.' };
  }
  const schoolCode = typeof rawSchoolCode === 'string' ? rawSchoolCode.trim().toUpperCase() : '';
  if (schoolCode.length > 60) {
    return { valid: false, error: 'School code is too long.' };
  }
  const cleanLower = trimmed.toLowerCase();
  const cleanUpper = trimmed.toUpperCase();
  const isParentMarker = cleanLower.startsWith('par_') || cleanLower.includes('@parent.');

  return {
    valid: true,
    trimmed,
    cleanLower,
    cleanUpper,
    schoolCode,
    isParentMarker,
  };
}

export function validateStrongPassword(newPassword, confirmPassword, account = null) {
  if (typeof newPassword !== 'string') {
    return { valid: false, message: 'Password must be a valid string.' };
  }
  if (newPassword.includes('\0')) {
    return { valid: false, message: 'Password contains unsupported characters.' };
  }
  if (newPassword.length < 8) {
    return { valid: false, message: 'New password must be at least 8 characters long.' };
  }
  if (newPassword.length > 128) {
    return { valid: false, message: 'Password must not exceed 128 characters.' };
  }
  if (!/[A-Za-z]/.test(newPassword) || !/\d/.test(newPassword)) {
    return {
      valid: false,
      message: 'New password must contain at least one letter and one number.',
    };
  }
  if (COMMON_WEAK_PASSWORDS.has(newPassword.toLowerCase())) {
    return {
      valid: false,
      message: 'This password is too common. Please choose a stronger password.',
    };
  }
  if (account) {
    const blockedValues = [
      account.email,
      account.username,
      account.admissionNumber,
      account.employeeId,
    ]
      .filter(Boolean)
      .map((v) => String(v).trim().toLowerCase());
    if (blockedValues.includes(newPassword.trim().toLowerCase())) {
      return {
        valid: false,
        message: 'New password cannot match your email, username, or ID.',
      };
    }
  }
  if (confirmPassword !== undefined && confirmPassword !== newPassword) {
    return { valid: false, message: 'New password and confirmation password do not match.' };
  }
  return { valid: true };
}

export function signAuthChallengeToken(payload, expiresInSeconds = OTP_EXPIRY_SECONDS) {
  return jwt.sign(payload, getChallengeJwtSecret(), { expiresIn: expiresInSeconds });
}

export function verifyAuthChallengeToken(token, expectedTokenType) {
  if (typeof token !== 'string' || !token.trim() || token.length > 2048) {
    return null;
  }
  try {
    const decoded = jwt.verify(token.trim(), getChallengeJwtSecret());
    if (!decoded || decoded.tokenType !== expectedTokenType) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

export async function isSchoolTwoFactorEnabled(schoolId) {
  const cleanSchool = String(schoolId || '').trim().toUpperCase();
  if (!cleanSchool) return false;

  if (checkFallback()) {
    const settings = FallbackDb.getSettings() || {};
    if (settings.schoolId && String(settings.schoolId).trim().toUpperCase() !== cleanSchool) {
      return false;
    }
    return Boolean(settings.enableTwoFactor);
  }

  const setting = await Setting.findOne({ schoolId: cleanSchool })
    .select('enableTwoFactor')
    .setOptions({ skipTenantFilter: true })
    .lean()
    .catch(() => null);
  return Boolean(setting?.enableTwoFactor);
}

export async function isAccountTwoFactorEnabled(account, model, schoolId) {
  if (account?.twoFactorEnabled) return true;
  if (model === 'User') {
    const role = String(account?.role || '').trim().toLowerCase().replaceAll('_', '-');
    if (['teacher', 'head-teacher', 'hod', 'coordinator'].includes(role)) {
      const userId = String(account?._id || account?.id || '');
      let teacher = null;
      if (checkFallback()) {
        teacher = (FallbackDb.find('teachers') || []).find(
          (t) =>
            String(t.schoolId || '').trim().toUpperCase() ===
              String(schoolId || '').trim().toUpperCase() &&
            (String(t.user || '') === userId ||
              (account.employeeId && String(t.employeeId || '').toUpperCase() === String(account.employeeId).toUpperCase()))
        );
      } else if (userId) {
        teacher = await Teacher.findOne({
          schoolId: String(schoolId || '').trim().toUpperCase(),
          $or: [
            { user: userId },
            ...(account.employeeId ? [{ employeeId: account.employeeId }] : []),
          ],
        })
          .setOptions({ skipTenantFilter: true })
          .select('twoFactorEnabled')
          .lean()
          .catch(() => null);
      }
      if (teacher?.twoFactorEnabled) return true;
    }
  }
  return isSchoolTwoFactorEnabled(schoolId);
}

function sameSchoolId(record, schoolId) {
  return (
    String(record?.schoolId || '')
      .trim()
      .toUpperCase() === String(schoolId || '').trim().toUpperCase()
  );
}

function matchesStudentIdentifier(student, { cleanLower, cleanUpper, trimmed, allowContact }) {
  const stuEmail = normalizeEmail(student?.email);
  const stuAdm = String(student?.admissionNumber || '').trim().toUpperCase();
  const stuContact = String(student?.contactNumber || '').trim();
  return Boolean(
    (stuEmail && stuEmail === cleanLower) ||
      (stuAdm && stuAdm === cleanUpper) ||
      (allowContact && stuContact && (stuContact === trimmed || stuContact.toLowerCase() === cleanLower))
  );
}

function matchesUserIdentifier(user, { cleanLower, cleanUpper }) {
  const usrUsername = String(user?.username || '').trim().toLowerCase();
  const usrEmail = normalizeEmail(user?.email);
  const usrEmp = String(user?.employeeId || '').trim().toUpperCase();
  return Boolean(
    (usrUsername && usrUsername === cleanLower) ||
      (usrEmail && usrEmail === cleanLower) ||
      (usrEmp && usrEmp === cleanUpper)
  );
}

export async function resolveAuthCandidates({
  identifier,
  schoolCode = '',
  allowContact = false,
}) {
  const parsed = normalizeAuthIdentifier(identifier, schoolCode);
  if (!parsed.valid) {
    return { valid: false, error: parsed.error, candidates: [] };
  }
  if (parsed.isParentMarker) {
    return { valid: true, parsed, isParent: true, candidates: [] };
  }

  let scopedSchoolId = '';
  if (parsed.schoolCode) {
    const resolvedSchool = await findSchoolAccess(parsed.schoolCode);
    if (!resolvedSchool) {
      return { valid: true, parsed, schoolNotFound: true, candidates: [] };
    }
    scopedSchoolId = String(resolvedSchool.schoolId || resolvedSchool._id || '').trim().toUpperCase();
  }

  const candidates = [];
  let hasParentMatch = false;

  if (checkFallback()) {
    const students = (FallbackDb.find('students') || []).filter(
      (s) =>
        (!scopedSchoolId || sameSchoolId(s, scopedSchoolId)) &&
        matchesStudentIdentifier(s, { ...parsed, allowContact })
    );
    for (const s of students) {
      candidates.push({
        model: 'Student',
        doc: { ...s, role: 'student', username: (s.admissionNumber || parsed.cleanLower).toLowerCase() },
        schoolId: String(s.schoolId || '').trim().toUpperCase(),
      });
    }

    const users = (FallbackDb.find('users') || []).filter(
      (u) => (!scopedSchoolId || sameSchoolId(u, scopedSchoolId)) && matchesUserIdentifier(u, parsed)
    );
    for (const u of users) {
      const role = String(u.role || '').trim().toLowerCase();
      if (role === 'parent') {
        hasParentMatch = true;
        continue;
      }
      if (role === 'student') {
        // Ignore stale student shadow record if canonical Student record exists
        continue;
      }
      candidates.push({
        model: 'User',
        doc: u,
        schoolId: String(u.schoolId || '').trim().toUpperCase(),
      });
    }
  } else {
    const schoolFilter = scopedSchoolId ? { schoolId: scopedSchoolId } : {};

    const parentMatch = await User.findOne({
      ...schoolFilter,
      role: 'parent',
      $or: [{ username: parsed.cleanLower }, { email: parsed.cleanLower }],
    })
      .setOptions({ skipTenantFilter: true })
      .select('_id')
      .lean();
    if (parentMatch) hasParentMatch = true;

    const studentOr = [
      { email: parsed.cleanLower },
      { admissionNumber: parsed.cleanUpper },
      { admissionNumber: parsed.cleanLower },
    ];
    if (allowContact) {
      studentOr.push({ contactNumber: parsed.trimmed });
    }

    const [students, users] = await Promise.all([
      Student.find({ ...schoolFilter, $or: studentOr })
        .setOptions({ skipTenantFilter: true })
        .limit(10),
      User.find({
        ...schoolFilter,
        role: { $nin: ['student', 'parent'] },
        $or: [
          { username: parsed.cleanLower },
          { email: parsed.cleanLower },
          { employeeId: parsed.cleanUpper },
        ],
      })
        .setOptions({ skipTenantFilter: true })
        .limit(10),
    ]);

    for (const s of students) {
      s.role = 'student';
      s.username = (s.admissionNumber || parsed.cleanLower).toLowerCase();
      candidates.push({
        model: 'Student',
        doc: s,
        schoolId: String(s.schoolId || '').trim().toUpperCase(),
      });
    }

    for (const u of users) {
      candidates.push({
        model: 'User',
        doc: u,
        schoolId: String(u.schoolId || '').trim().toUpperCase(),
      });
    }
  }

  const distinctSchools = new Set(candidates.map((c) => c.schoolId).filter(Boolean));

  return {
    valid: true,
    parsed,
    isParent: hasParentMatch && candidates.length === 0,
    ambiguousSchool: !scopedSchoolId && distinctSchools.size > 1,
    candidates,
  };
}

export async function findSchoolForAuth(schoolId) {
  const cleanSchool = String(schoolId || '').trim().toUpperCase();
  if (!cleanSchool) return null;
  if (checkFallback()) {
    return (
      FallbackDb.find('schools').find(
        (s) =>
          String(s.schoolId || '').toUpperCase() === cleanSchool ||
          String(s._id || '').toUpperCase() === cleanSchool ||
          String(s.schoolCode || '').toUpperCase() === cleanSchool
      ) || null
    );
  }
  return (
    (await findSchoolAccess(cleanSchool)) ||
    (await School.findOne({ $or: [{ schoolId: cleanSchool }, { _id: cleanSchool }] }).lean())
  );
}

export async function createChallengeRecord({
  purpose,
  action = '',
  schoolId = '',
  userId = '',
  targetModel = '',
  email = '',
  ipAddress = '',
  userAgent = '',
}) {
  const challengeId = crypto.randomBytes(16).toString('hex');
  const otp = String(crypto.randomInt(100000, 1000000));
  const otpHash = hashOtpValue(challengeId, otp);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + OTP_EXPIRY_SECONDS * 1000);
  const cleanSchool = String(schoolId || '').trim().toUpperCase();
  const cleanUserId = String(userId || '').trim();
  const cleanEmail = normalizeEmail(email);

  const record = {
    challengeId,
    purpose,
    action,
    schoolId: cleanSchool,
    userId: cleanUserId,
    targetModel,
    email: cleanEmail,
    otpHash,
    resetTokenHash: '',
    stage: 'otp_pending',
    attempts: 0,
    maxAttempts: MAX_OTP_ATTEMPTS,
    resendCount: 0,
    lastSentAt: now,
    expiresAt,
    ipAddress: String(ipAddress || '').slice(0, 120),
    userAgent: String(userAgent || '').slice(0, 300),
  };

  if (checkFallback()) {
    await FallbackDb.transaction(['authChallenges'], ({ authChallenges }) => {
      const filtered = authChallenges.filter(
        (item) =>
          !(
            item.purpose === purpose &&
            item.schoolId === cleanSchool &&
            item.userId === cleanUserId &&
            item.stage === 'otp_pending'
          )
      );
      filtered.push({
        _id: challengeId,
        id: challengeId,
        ...record,
        lastSentAt: now.toISOString(),
        expiresAt: expiresAt.toISOString(),
        createdAt: now.toISOString(),
      });
      authChallenges.splice(0, authChallenges.length, ...filtered);
    });
  } else {
    await AuthChallenge.deleteMany({
      purpose,
      schoolId: cleanSchool,
      userId: cleanUserId,
      stage: 'otp_pending',
    });
    await AuthChallenge.create(record);
  }

  return {
    challengeId,
    otp,
    expiresInSeconds: OTP_EXPIRY_SECONDS,
    resendAfterSeconds: OTP_RESEND_COOLDOWN_SECONDS,
  };
}

export async function refreshChallengeOtp({
  challengeId,
  purpose,
  ipAddress = '',
  userAgent = '',
}) {
  const cleanId = String(challengeId || '').trim();
  if (!cleanId) return { ok: false, reason: 'invalid' };

  const now = new Date();
  const nextOtp = String(crypto.randomInt(100000, 1000000));
  const nextHash = hashOtpValue(cleanId, nextOtp);
  const nextExpires = new Date(now.getTime() + OTP_EXPIRY_SECONDS * 1000);

  if (checkFallback()) {
    return FallbackDb.transaction(['authChallenges'], ({ authChallenges }) => {
      const row = authChallenges.find(
        (item) => item.challengeId === cleanId && item.purpose === purpose
      );
      if (!row || row.stage !== 'otp_pending') {
        return { ok: false, reason: 'invalid' };
      }
      if (new Date(row.expiresAt) <= now) {
        return { ok: false, reason: 'expired' };
      }
      if ((row.resendCount || 0) >= MAX_OTP_RESENDS) {
        return { ok: false, reason: 'max_resends' };
      }
      const elapsedMs = now.getTime() - new Date(row.lastSentAt || row.createdAt).getTime();
      if (elapsedMs < OTP_RESEND_COOLDOWN_SECONDS * 1000) {
        return {
          ok: false,
          reason: 'cooldown',
          retryAfterSeconds: Math.ceil((OTP_RESEND_COOLDOWN_SECONDS * 1000 - elapsedMs) / 1000),
        };
      }
      row.otpHash = nextHash;
      row.attempts = 0;
      row.resendCount = (row.resendCount || 0) + 1;
      row.lastSentAt = now.toISOString();
      row.expiresAt = nextExpires.toISOString();
      row.ipAddress = String(ipAddress || row.ipAddress || '').slice(0, 120);
      row.userAgent = String(userAgent || row.userAgent || '').slice(0, 300);
      return {
        ok: true,
        otp: nextOtp,
        challenge: { ...row },
        expiresInSeconds: OTP_EXPIRY_SECONDS,
        resendAfterSeconds: OTP_RESEND_COOLDOWN_SECONDS,
      };
    });
  }

  const row = await AuthChallenge.findOne({ challengeId: cleanId, purpose });
  if (!row || row.stage !== 'otp_pending') {
    return { ok: false, reason: 'invalid' };
  }
  if (new Date(row.expiresAt) <= now) {
    await AuthChallenge.deleteOne({ _id: row._id }).catch(() => null);
    return { ok: false, reason: 'expired' };
  }
  if ((row.resendCount || 0) >= MAX_OTP_RESENDS) {
    return { ok: false, reason: 'max_resends' };
  }
  const elapsedMs = now.getTime() - new Date(row.lastSentAt || row.createdAt).getTime();
  if (elapsedMs < OTP_RESEND_COOLDOWN_SECONDS * 1000) {
    return {
      ok: false,
      reason: 'cooldown',
      retryAfterSeconds: Math.ceil((OTP_RESEND_COOLDOWN_SECONDS * 1000 - elapsedMs) / 1000),
    };
  }

  const updated = await AuthChallenge.findOneAndUpdate(
    { _id: row._id, stage: 'otp_pending' },
    {
      $set: {
        otpHash: nextHash,
        attempts: 0,
        lastSentAt: now,
        expiresAt: nextExpires,
        ipAddress: String(ipAddress || row.ipAddress || '').slice(0, 120),
        userAgent: String(userAgent || row.userAgent || '').slice(0, 300),
      },
      $inc: { resendCount: 1 },
    },
    { new: true }
  ).lean();

  if (!updated) {
    return { ok: false, reason: 'invalid' };
  }
  return {
    ok: true,
    otp: nextOtp,
    challenge: updated,
    expiresInSeconds: OTP_EXPIRY_SECONDS,
    resendAfterSeconds: OTP_RESEND_COOLDOWN_SECONDS,
  };
}

export async function verifyAndConsumeOtpChallenge({
  challengeId,
  purpose,
  otp,
  upgradeToResetToken = false,
}) {
  const cleanId = String(challengeId || '').trim();
  const cleanOtp = String(otp || '').trim();
  if (!cleanId || !/^\d{6}$/.test(cleanOtp)) {
    return { ok: false, reason: 'invalid_format' };
  }

  const now = new Date();
  const computedHash = hashOtpValue(cleanId, cleanOtp);

  if (checkFallback()) {
    return FallbackDb.transaction(['authChallenges'], ({ authChallenges }) => {
      const idx = authChallenges.findIndex(
        (item) => item.challengeId === cleanId && item.purpose === purpose
      );
      if (idx < 0) return { ok: false, reason: 'not_found' };
      const row = authChallenges[idx];
      if (row.stage !== 'otp_pending') return { ok: false, reason: 'not_found' };
      if (new Date(row.expiresAt) <= now) {
        authChallenges.splice(idx, 1);
        return { ok: false, reason: 'expired' };
      }

      if (!safeEqualHex(computedHash, row.otpHash)) {
        const nextAttempts = Number(row.attempts || 0) + 1;
        const maxAttempts = Number(row.maxAttempts || MAX_OTP_ATTEMPTS);
        if (nextAttempts >= maxAttempts) {
          authChallenges.splice(idx, 1);
          return { ok: false, reason: 'locked', remainingAttempts: 0 };
        }
        row.attempts = nextAttempts;
        return {
          ok: false,
          reason: 'mismatch',
          remainingAttempts: maxAttempts - nextAttempts,
        };
      }

      const snapshot = { ...row };
      if (upgradeToResetToken) {
        const resetSecret = crypto.randomBytes(24).toString('hex');
        row.stage = 'otp_verified';
        row.otpHash = '';
        row.resetTokenHash = hashOpaqueToken(resetSecret);
        row.expiresAt = new Date(now.getTime() + RESET_TOKEN_EXPIRY_SECONDS * 1000).toISOString();
        return { ok: true, challenge: snapshot, resetSecret };
      }

      authChallenges.splice(idx, 1);
      return { ok: true, challenge: snapshot };
    });
  }

  const row = await AuthChallenge.findOne({ challengeId: cleanId, purpose });
  if (!row || row.stage !== 'otp_pending') {
    return { ok: false, reason: 'not_found' };
  }
  if (new Date(row.expiresAt) <= now) {
    await AuthChallenge.deleteOne({ _id: row._id }).catch(() => null);
    return { ok: false, reason: 'expired' };
  }

  if (!safeEqualHex(computedHash, row.otpHash)) {
    const updated = await AuthChallenge.findOneAndUpdate(
      { _id: row._id, stage: 'otp_pending' },
      { $inc: { attempts: 1 } },
      { new: true }
    );
    const nextAttempts = Number(updated?.attempts || row.attempts + 1);
    const maxAttempts = Number(row.maxAttempts || MAX_OTP_ATTEMPTS);
    if (nextAttempts >= maxAttempts) {
      await AuthChallenge.deleteOne({ _id: row._id }).catch(() => null);
      return { ok: false, reason: 'locked', remainingAttempts: 0 };
    }
    return {
      ok: false,
      reason: 'mismatch',
      remainingAttempts: maxAttempts - nextAttempts,
    };
  }

  if (upgradeToResetToken) {
    const resetSecret = crypto.randomBytes(24).toString('hex');
    const resetTokenHash = hashOpaqueToken(resetSecret);
    const upgraded = await AuthChallenge.findOneAndUpdate(
      { _id: row._id, stage: 'otp_pending' },
      {
        $set: {
          stage: 'otp_verified',
          otpHash: '',
          resetTokenHash,
          expiresAt: new Date(now.getTime() + RESET_TOKEN_EXPIRY_SECONDS * 1000),
        },
      },
      { new: true }
    ).lean();
    if (!upgraded) return { ok: false, reason: 'not_found' };
    return { ok: true, challenge: upgraded, resetSecret };
  }

  const consumed = await AuthChallenge.findOneAndDelete({
    _id: row._id,
    stage: 'otp_pending',
  }).lean();
  if (!consumed) return { ok: false, reason: 'not_found' };
  return { ok: true, challenge: consumed };
}

export async function peekForgotPasswordResetChallenge({ challengeId, resetSecret }) {
  const cleanId = String(challengeId || '').trim();
  const cleanSecret = String(resetSecret || '').trim();
  if (!cleanId || !cleanSecret) {
    return { ok: false, reason: 'invalid' };
  }

  const expectedHash = hashOpaqueToken(cleanSecret);
  const now = new Date();

  let row = null;
  if (checkFallback()) {
    row =
      FallbackDb.find('authChallenges').find(
        (item) => item.challengeId === cleanId && item.purpose === 'forgot_password'
      ) || null;
  } else {
    row = await AuthChallenge.findOne({
      challengeId: cleanId,
      purpose: 'forgot_password',
      stage: 'otp_verified',
    }).lean();
  }

  if (!row || row.stage !== 'otp_verified') {
    return { ok: false, reason: 'invalid' };
  }
  if (new Date(row.expiresAt) <= now) {
    return { ok: false, reason: 'expired' };
  }
  if (!safeEqualHex(expectedHash, row.resetTokenHash)) {
    return { ok: false, reason: 'invalid' };
  }

  return { ok: true, challenge: row };
}

export async function consumeForgotPasswordResetChallenge({ challengeId, resetSecret }) {
  const cleanId = String(challengeId || '').trim();
  const cleanSecret = String(resetSecret || '').trim();
  if (!cleanId || !cleanSecret) {
    return { ok: false, reason: 'invalid' };
  }

  const expectedHash = hashOpaqueToken(cleanSecret);
  const now = new Date();

  if (checkFallback()) {
    return FallbackDb.transaction(['authChallenges'], ({ authChallenges }) => {
      const idx = authChallenges.findIndex(
        (item) => item.challengeId === cleanId && item.purpose === 'forgot_password'
      );
      if (idx < 0) return { ok: false, reason: 'invalid' };
      const row = authChallenges[idx];
      if (row.stage !== 'otp_verified') return { ok: false, reason: 'invalid' };
      if (new Date(row.expiresAt) <= now) {
        authChallenges.splice(idx, 1);
        return { ok: false, reason: 'expired' };
      }
      if (!safeEqualHex(expectedHash, row.resetTokenHash)) {
        return { ok: false, reason: 'invalid' };
      }
      const snapshot = { ...row };
      authChallenges.splice(idx, 1);
      return { ok: true, challenge: snapshot };
    });
  }

  const row = await AuthChallenge.findOneAndDelete({
    challengeId: cleanId,
    purpose: 'forgot_password',
    stage: 'otp_verified',
    resetTokenHash: expectedHash,
    expiresAt: { $gt: now },
  }).lean();

  if (!row) {
    return { ok: false, reason: 'invalid' };
  }
  return { ok: true, challenge: row };
}

export async function deleteChallengeById(challengeId) {
  const cleanId = String(challengeId || '').trim();
  if (!cleanId) return;
  if (checkFallback()) {
    await FallbackDb.transaction(['authChallenges'], ({ authChallenges }) => {
      const idx = authChallenges.findIndex((item) => item.challengeId === cleanId);
      if (idx >= 0) authChallenges.splice(idx, 1);
    }).catch(() => null);
  } else {
    await AuthChallenge.deleteOne({ challengeId: cleanId }).catch(() => null);
  }
}

export function isDeliverableAccountEmail(email) {
  const clean = normalizeEmail(email);
  return isValidEmailAddress(clean) && !clean.endsWith('@parent.school.local');
}

const BACKUP_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function normalizeBackupCode(rawCode = '') {
  if (typeof rawCode !== 'string' && typeof rawCode !== 'number') return '';
  return String(rawCode).trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function hashBackupCode(userId, normalizedCode) {
  return hashOpaqueToken(`backup:${String(userId).trim()}:${normalizedCode}`);
}

export function generateBackupRecoveryCodes(userId, count = 8) {
  const cleanUserId = String(userId || '').trim();
  const plaintextCodes = [];
  const hashedEntries = [];

  for (let i = 0; i < count; i += 1) {
    let raw = '';
    for (let c = 0; c < 8; c += 1) {
      raw += BACKUP_CODE_ALPHABET[crypto.randomInt(0, BACKUP_CODE_ALPHABET.length)];
    }
    const formatted = `${raw.slice(0, 4)}-${raw.slice(4)}`;
    plaintextCodes.push(formatted);
    hashedEntries.push({
      codeHash: hashBackupCode(cleanUserId, raw),
      usedAt: null,
    });
  }

  return { plaintextCodes, hashedEntries };
}

export async function saveBackupRecoveryCodes({ schoolId, userId, targetModel, hashedEntries }) {
  const cleanUserId = String(userId || '').trim();
  const cleanSchool = String(schoolId || '').trim().toUpperCase();
  if (!cleanUserId) return false;

  if (checkFallback()) {
    const collection = targetModel === 'Student' ? 'students' : 'users';
    return FallbackDb.transaction([collection], (draft) => {
      const list = draft[collection] || [];
      const row = list.find(
        (item) =>
          String(item._id || item.id) === cleanUserId &&
          (!cleanSchool || sameSchoolId(item, cleanSchool))
      );
      if (!row) return false;
      row.twoFactorBackupCodes = hashedEntries;
      row.updatedAt = new Date().toISOString();
      return true;
    });
  }

  const Model = targetModel === 'Student' ? Student : User;
  const doc = await Model.findById(cleanUserId).setOptions({ skipTenantFilter: true }).select('schoolId');
  if (!doc || (cleanSchool && !sameSchoolId(doc, cleanSchool))) {
    return false;
  }
  await Model.updateOne(
    { _id: doc._id },
    { $set: { twoFactorBackupCodes: hashedEntries } }
  ).setOptions({ skipTenantFilter: true });
  return true;
}

export async function countUnusedBackupCodes({ schoolId, userId, targetModel }) {
  const cleanUserId = String(userId || '').trim();
  const cleanSchool = String(schoolId || '').trim().toUpperCase();
  if (!cleanUserId) return 0;

  let doc = null;
  if (checkFallback()) {
    const collection = targetModel === 'Student' ? 'students' : 'users';
    doc = (FallbackDb.find(collection) || []).find(
      (item) =>
        String(item._id || item.id) === cleanUserId &&
        (!cleanSchool || sameSchoolId(item, cleanSchool))
    );
  } else {
    const Model = targetModel === 'Student' ? Student : User;
    const found = await Model.findById(cleanUserId)
      .setOptions({ skipTenantFilter: true })
      .select('schoolId +twoFactorBackupCodes')
      .lean()
      .catch(() => null);
    if (found && (!cleanSchool || sameSchoolId(found, cleanSchool))) {
      doc = found;
    }
  }

  const entries = Array.isArray(doc?.twoFactorBackupCodes) ? doc.twoFactorBackupCodes : [];
  return entries.filter((entry) => entry && entry.codeHash && !entry.usedAt).length;
}

export async function verifyAndConsumeBackupCode({ schoolId, userId, targetModel, rawCode }) {
  const cleanUserId = String(userId || '').trim();
  const cleanSchool = String(schoolId || '').trim().toUpperCase();
  const normalized = normalizeBackupCode(rawCode);
  if (!cleanUserId || normalized.length !== 8) {
    return { ok: false, reason: 'invalid_format' };
  }

  const expectedHash = hashBackupCode(cleanUserId, normalized);
  const usedTimestamp = new Date();

  if (checkFallback()) {
    const collection = targetModel === 'Student' ? 'students' : 'users';
    return FallbackDb.transaction([collection], (draft) => {
      const list = draft[collection] || [];
      const row = list.find(
        (item) =>
          String(item._id || item.id) === cleanUserId &&
          (!cleanSchool || sameSchoolId(item, cleanSchool))
      );
      if (!row) return { ok: false, reason: 'not_found' };
      const entries = Array.isArray(row.twoFactorBackupCodes) ? row.twoFactorBackupCodes : [];
      const match = entries.find(
        (entry) => entry && !entry.usedAt && safeEqualHex(expectedHash, entry.codeHash)
      );
      if (!match) {
        return { ok: false, reason: 'mismatch' };
      }
      match.usedAt = usedTimestamp.toISOString();
      row.updatedAt = usedTimestamp.toISOString();
      const remainingCodesCount = entries.filter((entry) => entry && !entry.usedAt).length;
      return { ok: true, remainingCodesCount };
    });
  }

  const Model = targetModel === 'Student' ? Student : User;
  const doc = await Model.findById(cleanUserId)
    .setOptions({ skipTenantFilter: true })
    .select('schoolId +twoFactorBackupCodes')
    .lean();
  if (!doc || (cleanSchool && !sameSchoolId(doc, cleanSchool))) {
    return { ok: false, reason: 'not_found' };
  }

  const entries = Array.isArray(doc.twoFactorBackupCodes) ? doc.twoFactorBackupCodes : [];
  const candidate = entries.find(
    (entry) => entry && !entry.usedAt && safeEqualHex(expectedHash, entry.codeHash)
  );
  if (!candidate) {
    return { ok: false, reason: 'mismatch' };
  }

  const updated = await Model.findOneAndUpdate(
    {
      _id: doc._id,
      twoFactorBackupCodes: {
        $elemMatch: { codeHash: expectedHash, usedAt: null },
      },
    },
    {
      $set: { 'twoFactorBackupCodes.$.usedAt': usedTimestamp },
    },
    { new: true }
  )
    .setOptions({ skipTenantFilter: true })
    .select('+twoFactorBackupCodes')
    .lean();

  if (!updated) {
    return { ok: false, reason: 'mismatch' };
  }

  const remainingCodesCount = (updated.twoFactorBackupCodes || []).filter(
    (entry) => entry && !entry.usedAt
  ).length;
  return { ok: true, remainingCodesCount };
}

export async function verifyAndConsumeLoginChallengeByBackupCode({ challengeId, rawCode }) {
  const cleanId = String(challengeId || '').trim();
  const normalized = normalizeBackupCode(rawCode);
  if (!cleanId || normalized.length !== 8) {
    return { ok: false, reason: 'invalid_format' };
  }

  const now = new Date();
  let challenge = null;

  if (checkFallback()) {
    challenge =
      (FallbackDb.find('authChallenges') || []).find(
        (item) => item.challengeId === cleanId && item.purpose === 'login_2fa'
      ) || null;
  } else {
    challenge = await AuthChallenge.findOne({
      challengeId: cleanId,
      purpose: 'login_2fa',
    }).lean();
  }

  if (!challenge || challenge.stage !== 'otp_pending') {
    return { ok: false, reason: 'not_found' };
  }
  if (new Date(challenge.expiresAt) <= now) {
    await deleteChallengeById(cleanId);
    return { ok: false, reason: 'expired' };
  }

  const codeResult = await verifyAndConsumeBackupCode({
    schoolId: challenge.schoolId,
    userId: challenge.userId,
    targetModel: challenge.targetModel,
    rawCode: normalized,
  });

  if (!codeResult.ok) {
    if (checkFallback()) {
      return FallbackDb.transaction(['authChallenges'], ({ authChallenges }) => {
        const idx = authChallenges.findIndex(
          (item) => item.challengeId === cleanId && item.purpose === 'login_2fa'
        );
        if (idx < 0) return { ok: false, reason: 'not_found' };
        const row = authChallenges[idx];
        const nextAttempts = Number(row.attempts || 0) + 1;
        const maxAttempts = Number(row.maxAttempts || MAX_OTP_ATTEMPTS);
        if (nextAttempts >= maxAttempts) {
          authChallenges.splice(idx, 1);
          return { ok: false, reason: 'locked', remainingAttempts: 0 };
        }
        row.attempts = nextAttempts;
        return {
          ok: false,
          reason: 'mismatch',
          remainingAttempts: maxAttempts - nextAttempts,
        };
      });
    }

    const updated = await AuthChallenge.findOneAndUpdate(
      { _id: challenge._id, stage: 'otp_pending' },
      { $inc: { attempts: 1 } },
      { new: true }
    );
    const nextAttempts = Number(updated?.attempts || challenge.attempts + 1);
    const maxAttempts = Number(challenge.maxAttempts || MAX_OTP_ATTEMPTS);
    if (nextAttempts >= maxAttempts) {
      await AuthChallenge.deleteOne({ _id: challenge._id }).catch(() => null);
      return { ok: false, reason: 'locked', remainingAttempts: 0 };
    }
    return {
      ok: false,
      reason: 'mismatch',
      remainingAttempts: maxAttempts - nextAttempts,
    };
  }

  await deleteChallengeById(cleanId);
  return {
    ok: true,
    challenge,
    remainingCodesCount: codeResult.remainingCodesCount,
  };
}
