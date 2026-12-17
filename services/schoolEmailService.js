import mongoose from 'mongoose';
import addressparser from 'nodemailer/lib/addressparser/index.js';
import School from '../models/School.js';
import SchoolEmail from '../models/SchoolEmail.js';
import { checkFallback } from '../config/db.js';
import { FallbackDb } from './dbFallback.js';
import { isSchoolHeld } from './schoolAccessService.js';
import tenantContext from '../utils/tenantContext.js';

export const emailSchoolFields = 'schoolId schoolName schoolCode status +emailPolicy +emailMeter';
const defaultPolicy = { enabled: true, dailyLimit: null, monthlyLimit: null, revision: 0 };
const istOffset = 330 * 60_000;

export function emailPeriods(now = new Date()) {
  const day = new Date(now.getTime() + istOffset).toISOString().slice(0, 10);
  return { day, month: day.slice(0, 7) };
}

export function schoolEmailState(school, periods = emailPeriods()) {
  const meter = school.emailMeter || {};
  return {
    policy: { ...defaultPolicy, ...school.emailPolicy },
    daily: meter.day === periods.day ? meter.daily : 0,
    monthly: meter.month === periods.month ? meter.monthly : 0,
    held: isSchoolHeld(school),
  };
}

export function emailPolicyError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

function deniedReason(school, count, periods) {
  if (!school) return 'The sending school could not be found.';
  const { policy, daily, monthly, held } = schoolEmailState(school, periods);
  if (held) return 'School access is on hold.';
  if (!policy.enabled) return 'School email access is paused.';
  if (policy.dailyLimit !== null && daily + count > policy.dailyLimit) return 'Daily school email limit reached.';
  if (policy.monthlyLimit !== null && monthly + count > policy.monthlyLimit) return 'Monthly school email limit reached.';
  return '';
}

function recipientsOf(to) {
  return [...new Set([to].flat().flatMap(value => typeof value === 'string'
    ? addressparser(value, { flatten: true }).map(item => item.address)
    : [value?.address]).filter(Boolean).map(address => address.trim()))];
}

// Re-evaluate limits and increment both counters in one school-document write.
// MongoDB serializes this write with policy edits and other sending processes.
async function reserveMongo(schoolId, count) {
  const day = { $dateToString: { date: '$$NOW', format: '%Y-%m-%d', timezone: 'Asia/Kolkata' } };
  const month = { $dateToString: { date: '$$NOW', format: '%Y-%m', timezone: 'Asia/Kolkata' } };
  const next = (periodField, period, usedField) => ({
    $add: [count, { $cond: [{ $eq: [periodField, period] }, { $ifNull: [usedField, 0] }, 0] }],
  });
  const daily = next('$emailMeter.day', day, '$emailMeter.daily');
  const monthly = next('$emailMeter.month', month, '$emailMeter.monthly');
  const within = (limit, value) => ({
    $or: [{ $eq: [{ $ifNull: [limit, null] }, null] }, { $lte: [value, limit] }],
  });
  const result = await School.updateOne({
    schoolId, status: { $nin: ['suspended', 'SUSPENDED'] }, 'emailPolicy.enabled': { $ne: false },
    $expr: { $and: [within('$emailPolicy.dailyLimit', daily), within('$emailPolicy.monthlyLimit', monthly)] },
  }, [{ $set: { emailMeter: { day, month, daily, monthly } } }], { timestamps: false, updatePipeline: true });
  if (result.matchedCount) return '';
  const school = await School.findOne({ schoolId }).select(emailSchoolFields).lean();
  return deniedReason(school, count, emailPeriods()) || 'Email policy changed before this send.';
}

async function finish(attempt, changes) {
  const update = { ...changes, completedAt: new Date() };
  if (attempt.fallback) {
    return FallbackDb.transaction(['schoolEmails'], ({ schoolEmails }) => {
      const row = schoolEmails.find(item => item._id === attempt.id);
      if (row?.status === 'pending') Object.assign(row, update);
    });
  }
  await SchoolEmail.updateOne({ _id: attempt.id, schoolId: attempt.schoolId, status: 'pending' }, { $set: update });
}

async function reserve(row) {
  const fallback = checkFallback();
  if (fallback && process.env.MONGODB_URI?.trim()) {
    throw emailPolicyError('School email controls are temporarily unavailable.', 503);
  }
  const id = new mongoose.Types.ObjectId();
  const attempt = { id: String(id), schoolId: row.schoolId, fallback };
  let reason;
  if (fallback) {
    reason = await FallbackDb.transaction(['schools', 'schoolEmails'], ({ schools, schoolEmails }) => {
      const school = schools.find(item => item.schoolId === row.schoolId);
      const periods = emailPeriods();
      const blocked = deniedReason(school, row.count, periods);
      if (!blocked) {
        const { daily, monthly } = schoolEmailState(school, periods);
        school.emailMeter = { ...periods, daily: daily + row.count, monthly: monthly + row.count };
      }
      schoolEmails.push({ ...row, _id: attempt.id, ...(blocked && { status: 'blocked', reason: blocked }) });
      return blocked;
    });
  } else {
    await SchoolEmail.create({ ...row, _id: id });
    try {
      reason = await reserveMongo(row.schoolId, row.count);
    } catch (error) {
      console.error('School email reservation failed', attempt.id, error.name, error.code);
      await recordOutcome(attempt, { status: 'failed', reason: 'Quota check unavailable before SMTP submission.' });
      throw emailPolicyError('School email controls are temporarily unavailable.', 503);
    }
    if (reason) await finish(attempt, { status: 'blocked', reason });
  }
  if (reason) throw emailPolicyError(reason, reason.includes('limit reached') ? 429 : 403);
  return attempt;
}

// A recording failure after SMTP acceptance must never cause a caller to resend.
async function recordOutcome(attempt, changes) {
  try {
    await finish(attempt, changes);
  } catch (error) {
    console.error('Unable to finalize school email attempt', attempt.id, error.name);
  }
}

export async function trackSchoolEmail({ schoolId, event, to, sender, subject, sensitiveSubject }, submit) {
  const contextSchool = tenantContext.getSchoolId();
  const sid = String(schoolId || contextSchool || '').trim().toUpperCase();
  if (!sid || (contextSchool && sid !== String(contextSchool).toUpperCase())) {
    throw emailPolicyError('A matching school context is required for email.', 403);
  }
  const recipients = recipientsOf(to);
  if (!recipients.length) throw emailPolicyError('An email recipient is required.', 400);
  const attempt = await reserve({
    schoolId: sid, createdAt: new Date(), event, sender, recipients, count: recipients.length,
    subject: sensitiveSubject ? 'Verification code' : subject, status: 'pending', acceptedCount: 0,
  });
  let info;
  try {
    info = await submit();
  } catch (error) {
    const uncertain = ['ETIMEDOUT', 'ECONNECTION', 'ESOCKET', 'ECONNRESET', 'EPIPE'].includes(error.code) && !error.responseCode;
    error.smtpOutcomeUnknown = uncertain;
    const detail = error.code === 'EDNS' && error.hostname
      ? `EDNS (${error.hostname})`
      : [error.code || 'SMTP error', error.responseCode].filter(Boolean).join(' ');
    await recordOutcome(attempt, {
      status: uncertain ? 'unknown' : 'failed',
      reason: String(detail || 'SMTP error').slice(0, 180),
    });
    throw error;
  }
  const rejected = recipientsOf(info.rejected || []);
  const acceptedCount = Array.isArray(info.accepted) ? recipientsOf(info.accepted).length : recipients.length - rejected.length;
  await recordOutcome(attempt, {
    status: acceptedCount === 0 ? 'failed' : acceptedCount < recipients.length ? 'partial' : 'accepted',
    acceptedCount, rejected, messageId: info.messageId,
  });
  if (!acceptedCount) throw emailPolicyError('The mail service rejected all recipients.', 502);
  return info;
}
