import { createHash, randomInt } from 'node:crypto';
import { checkFallback } from '../config/db.js';
import Otp from '../models/Otp.js';
import Student from '../models/Student.js';
import Teacher from '../models/Teacher.js';
import User from '../models/User.js';
import { FallbackDb } from './dbFallback.js';
import { normalizeEmail } from '../utils/commonUtil.js';
import { isStudentVisible, studentVisibilityFilter } from '../utils/studentStatus.js';

const EMAIL_PATTERN = /^[^\s@,;<>"\\]+@[^\s@,;<>"\\]+\.[^\s@,;<>"\\]+$/;
const OTP_LIFETIME_MS = 10 * 60 * 1000;

export const AUTH_SECURITY_OTP_EVENTS = new Set([
  'auth.forgot_password_otp',
  'auth.login_2fa_otp',
  'auth.two_factor_setup_otp',
  'auth.email_change_otp',
]);

export const VERIFICATION_OTP_EVENTS = new Set([
  'platform.registration_otp',
  'student.verification_otp',
  'teacher.verification_otp',
  'user.verification_otp',
  ...AUTH_SECURITY_OTP_EVENTS,
]);

export function isAuthSecurityOtpEvent(event = '') {
  return AUTH_SECURITY_OTP_EVENTS.has(String(event || '').trim().toLowerCase());
}

export function isVerificationOtpEvent(event = '') {
  return VERIFICATION_OTP_EVENTS.has(String(event || '').trim().toLowerCase());
}

export function isValidEmailAddress(value = '') {
  const email = normalizeEmail(value);
  return Boolean(email && EMAIL_PATTERN.test(email));
}

const matchesFallbackSchool = (record, cleanSchool) =>
  String(record?.schoolId || 'IQRA_P01001').trim().toUpperCase() === cleanSchool;

// Loads the set of normalized verified email addresses belonging to active Users,
// Students, and Teachers in a school.
export async function loadVerifiedEmailSet(schoolId, candidates = null) {
  const cleanSchool = String(schoolId || '').trim().toUpperCase();
  if (!cleanSchool) return new Set();

  let candidateList = null;
  if (candidates !== null && candidates !== undefined) {
    candidateList = Array.from(
      new Set([candidates].flat().map((item) => normalizeEmail(item)).filter(isValidEmailAddress))
    );
    if (!candidateList.length) return new Set();
  }
  const candidateSet = candidateList ? new Set(candidateList) : null;
  const verified = new Set();

  const collect = (records = []) => {
    for (const row of records) {
      const email = normalizeEmail(row?.email);
      if (!isValidEmailAddress(email)) continue;
      if (candidateSet && !candidateSet.has(email)) continue;
      verified.add(email);
    }
  };

  if (checkFallback()) {
    const users = (FallbackDb.find('users') || []).filter(
      (u) =>
        matchesFallbackSchool(u, cleanSchool) &&
        u.isEmailVerified === true &&
        u.isActive !== false &&
        u.status !== 'inactive'
    );
    const students = (FallbackDb.find('students') || []).filter(
      (s) =>
        matchesFallbackSchool(s, cleanSchool) &&
        isStudentVisible(s) &&
        (!s.status || s.status === 'active') &&
        s.isEmailVerified === true
    );
    const teachers = (FallbackDb.find('teachers') || []).filter(
      (t) =>
        matchesFallbackSchool(t, cleanSchool) &&
        t.status !== 'inactive' &&
        t.isEmailVerified === true
    );
    collect(users);
    collect(students);
    collect(teachers);
    return verified;
  }

  const emailFilter = candidateList ? { email: { $in: candidateList } } : {};
  const [users, students, teachers] = await Promise.all([
    User.find({
      schoolId: cleanSchool,
      isEmailVerified: true,
      isActive: { $ne: false },
      ...emailFilter,
    })
      .setOptions({ skipTenantFilter: true })
      .select('email')
      .lean(),
    Student.find({
      schoolId: cleanSchool,
      isEmailVerified: true,
      ...emailFilter,
      $and: [
        studentVisibilityFilter,
        { $or: [{ status: 'active' }, { status: { $exists: false } }, { status: null }, { status: '' }] },
      ],
    })
      .setOptions({ skipTenantFilter: true })
      .select('email')
      .lean(),
    Teacher.find({
      schoolId: cleanSchool,
      isEmailVerified: true,
      status: { $ne: 'inactive' },
      ...emailFilter,
    })
      .setOptions({ skipTenantFilter: true })
      .select('email')
      .lean(),
  ]);

  collect(users);
  collect(students);
  collect(teachers);
  return verified;
}

export async function filterVerifiedEmails(schoolId, addresses = []) {
  const input = [addresses].flat().map((item) => normalizeEmail(item)).filter(isValidEmailAddress);
  if (!input.length) return [];
  const verifiedSet = await loadVerifiedEmailSet(schoolId, input);
  const seen = new Set();
  const allowed = [];
  for (const addr of input) {
    if (!verifiedSet.has(addr) || seen.has(addr)) continue;
    seen.add(addr);
    allowed.push(addr);
  }
  return allowed;
}

export async function isVerifiedSchoolEmail(schoolId, address) {
  const normalized = normalizeEmail(address);
  if (!isValidEmailAddress(normalized)) return false;
  const verifiedSet = await loadVerifiedEmailSet(schoolId, [normalized]);
  return verifiedSet.has(normalized);
}

const verificationPurpose = (targetType, schoolId) =>
  `${String(targetType || 'user').trim().toLowerCase()}-email-verification:${String(schoolId || '').trim().toUpperCase()}`;

export async function createEmailOtpChallenge({ schoolId, email, targetType = 'user' }) {
  const cleanSchool = String(schoolId || '').trim().toUpperCase();
  const cleanEmail = normalizeEmail(email);
  const purpose = verificationPurpose(targetType, cleanSchool);
  const otp = String(randomInt(100000, 1000000));
  const _id = createHash('sha256')
    .update(JSON.stringify([purpose, cleanSchool, cleanEmail]))
    .digest('hex')
    .slice(0, 24);
  const record = { schoolId: cleanSchool, email: cleanEmail, purpose, otp, createdAt: new Date() };

  if (checkFallback()) {
    await FallbackDb.transaction(['otps'], ({ otps }) => {
      const index = otps.findIndex((item) => item._id === _id);
      if (index >= 0) otps[index] = { _id, ...record };
      else otps.push({ _id, ...record });
    });
  } else {
    await Otp.updateOne({ _id }, { $set: record }, { upsert: true });
  }
  return otp;
}

export async function consumeEmailOtpChallenge({ schoolId, email, otp, targetType = 'user' }) {
  const cleanSchool = String(schoolId || '').trim().toUpperCase();
  const cleanEmail = normalizeEmail(email);
  const cleanOtp = String(otp || '').trim();
  const purpose = verificationPurpose(targetType, cleanSchool);
  const _id = createHash('sha256')
    .update(JSON.stringify([purpose, cleanSchool, cleanEmail]))
    .digest('hex')
    .slice(0, 24);
  const cutoff = new Date(Date.now() - OTP_LIFETIME_MS);

  if (checkFallback()) {
    return FallbackDb.transaction(['otps'], ({ otps }) => {
      const index = otps.findIndex(
        (item) =>
          item._id === _id &&
          item.email === cleanEmail &&
          item.purpose === purpose &&
          item.otp === cleanOtp &&
          +new Date(item.createdAt) > +cutoff
      );
      if (index < 0) return false;
      otps.splice(index, 1);
      return true;
    });
  }

  return Boolean(
    await Otp.findOneAndDelete({
      _id,
      email: cleanEmail,
      purpose,
      otp: cleanOtp,
      createdAt: { $gt: cutoff },
    })
  );
}
