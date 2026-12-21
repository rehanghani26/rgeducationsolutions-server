import mongoose from 'mongoose';
import addressparser from 'nodemailer/lib/addressparser/index.js';
import School from '../models/School.js';
import SchoolEmail from '../models/SchoolEmail.js';
import { checkFallback } from '../config/db.js';
import { FallbackDb } from './dbFallback.js';
import { isSchoolHeld } from './schoolAccessService.js';
import {
  isAuthSecurityOtpEvent,
  isVerificationOtpEvent,
  loadVerifiedEmailSet,
} from './emailVerificationService.js';
import { getTenantNotificationSettings } from './notifications/tenantSettings.js';
import { emailTypes, typeForEvent } from './notifications/emailTypes.js';
import { getEmailConfiguration } from './notifications/emailConfiguration.js';
import { findBlockedRecipientsForSchoolEmail } from './entityEmailService.js';
import tenantContext from '../utils/tenantContext.js';

export const emailSchoolFields = 'schoolId schoolName schoolCode schoolLogo status +emailPolicy +emailMeter';
const defaultPolicy = { enabled: true, dailyLimit: null, monthlyLimit: null, overallLimit: null, revision: 0 };
const istOffset = 330 * 60_000;
const validModuleIds = new Set(emailTypes.map((t) => t.id));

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
    overall: meter.overall ?? 0,
    held: isSchoolHeld(school),
  };
}

export function emailPolicyError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

function deniedReason(school, count, periods) {
  if (!school) return 'The sending school could not be found.';
  const { policy, daily, monthly, overall, held } = schoolEmailState(school, periods);
  if (held) return 'School access is on hold.';
  if (!policy.enabled) return 'School email access is paused.';
  if (policy.dailyLimit !== null && daily + count > policy.dailyLimit) return 'Daily school email limit reached.';
  if (policy.monthlyLimit !== null && monthly + count > policy.monthlyLimit) return 'Monthly school email limit reached.';
  if (policy.overallLimit !== null && overall + count > policy.overallLimit) return 'Overall school email limit reached.';
  return '';
}

function recipientsOf(to) {
  return [
    ...new Set(
      [to]
        .flat()
        .flatMap((value) =>
          typeof value === 'string'
            ? addressparser(value, { flatten: true }).map((item) => item.address)
            : [value?.address]
        )
        .filter(Boolean)
        .map((address) => address.trim())
    ),
  ];
}

const canonicalModules = new Map(
  emailTypes.map((type) => [type.id.toLowerCase(), type.id])
);

function inferModuleFromEvent(event = '') {
  const raw = String(event || '').trim();
  const key = raw.toLowerCase();
  if (key.startsWith('mailing.')) {
    const sub = raw.split('.')[1] || 'custom';
    return canonicalModules.get(sub.toLowerCase()) || sub;
  }
  if (key.endsWith('.verification_otp')) return 'verification';
  if (key.startsWith('auth.') && key.endsWith('_otp')) return 'security';
  if (key === 'settings.test' || key.endsWith('.test')) return 'test';
  if (key.startsWith('fees.due') || key.startsWith('fees.overdue')) return 'feeReminder';
  if (key.startsWith('exams.results')) return 'results';
  const prefix = key.split('.')[0];
  return canonicalModules.get(prefix) || prefix || 'general';
}

function inferSourceFromEvent(event = '') {
  const key = String(event || '').toLowerCase();
  if (key.startsWith('mailing.')) return 'mailing';
  if (key.endsWith('.direct_email')) return 'direct';
  if (key.endsWith('.verification_otp') || (key.startsWith('auth.') && key.endsWith('_otp'))) return 'verification';
  if (key === 'settings.test' || key.endsWith('.test')) return 'test';
  return 'automated';
}

export function normalizeEmailActor(explicitActor = null) {
  const source = explicitActor || tenantContext.getUser();
  if (!source) {
    return { userId: '', name: 'System Automation', email: '', role: 'system' };
  }
  const userId = String(source.userId || source._id || source.id || '').trim();
  const name = String(source.name || source.username || source.email || 'User').trim();
  const email = String(source.email || '').trim().toLowerCase();
  const role = String(source.role || 'user').trim().toLowerCase();
  return { userId, name, email, role };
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
  const overall = { $add: [count, { $ifNull: ['$emailMeter.overall', 0] }] };
  const within = (limit, value) => ({
    $or: [{ $eq: [{ $ifNull: [limit, null] }, null] }, { $lte: [value, limit] }],
  });
  const result = await School.updateOne(
    {
      schoolId,
      status: { $nin: ['suspended', 'SUSPENDED'] },
      'emailPolicy.enabled': { $ne: false },
      $expr: {
        $and: [
          within('$emailPolicy.dailyLimit', daily),
          within('$emailPolicy.monthlyLimit', monthly),
          within('$emailPolicy.overallLimit', overall),
        ],
      },
    },
    [{ $set: { emailMeter: { day, month, daily, monthly, overall } } }],
    { timestamps: false, updatePipeline: true }
  );
  if (result.matchedCount) return '';
  const school = await School.findOne({ schoolId }).select(emailSchoolFields).lean();
  return deniedReason(school, count, emailPeriods()) || 'Email policy changed before this send.';
}

async function finish(attempt, changes) {
  const completedAt = new Date();
  const durationMs = Math.max(0, completedAt.getTime() - attempt.startedAt);
  const update = { ...changes, completedAt, durationMs };
  if (attempt.fallback) {
    return FallbackDb.transaction(['schoolEmails'], ({ schoolEmails }) => {
      const row = schoolEmails.find((item) => item._id === attempt.id);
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
  const attempt = { id: String(id), schoolId: row.schoolId, fallback, startedAt: +row.createdAt };
  let reason;
  if (fallback) {
    reason = await FallbackDb.transaction(['schools', 'schoolEmails'], ({ schools, schoolEmails }) => {
      const school = schools.find((item) => item.schoolId === row.schoolId);
      const periods = emailPeriods();
      const blocked = deniedReason(school, row.count, periods);
      if (!blocked) {
        const { daily, monthly, overall } = schoolEmailState(school, periods);
        school.emailMeter = {
          ...periods,
          daily: daily + row.count,
          monthly: monthly + row.count,
          overall: overall + row.count,
        };
      }
      schoolEmails.push({
        ...row,
        _id: attempt.id,
        ...(blocked && { status: 'blocked', reason: blocked, completedAt: new Date(), durationMs: 0 }),
      });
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

async function recordBlockedAttempt(row, reason) {
  try {
    const blockedDoc = {
      ...row,
      status: 'blocked',
      reason,
      acceptedCount: 0,
      completedAt: new Date(),
      durationMs: 0,
    };
    if (checkFallback()) {
      await FallbackDb.transaction(['schoolEmails'], ({ schoolEmails }) => {
        schoolEmails.push({
          ...blockedDoc,
          _id: String(new mongoose.Types.ObjectId()),
        });
      });
    } else if (!process.env.MONGODB_URI?.trim() || mongoose.connection?.readyState === 1) {
      await SchoolEmail.create({ ...blockedDoc, _id: new mongoose.Types.ObjectId() });
    }
  } catch (err) {
    console.error('Unable to log blocked email attempt', err?.message || err);
  }
}

export async function trackSchoolEmail(
  {
    schoolId,
    event,
    to,
    sender,
    replyTo,
    subject,
    sensitiveSubject,
    module,
    source,
    templateType,
    templatePreset,
    templateName,
    layout,
    actor,
    entityType,
    entityId,
    entityLabel,
    previewText,
  },
  submit
) {
  const contextSchool = tenantContext.getSchoolId();
  const sid = String(schoolId || contextSchool || '').trim().toUpperCase();
  if (!sid || (contextSchool && sid !== String(contextSchool).toUpperCase())) {
    throw emailPolicyError('A matching school context is required for email.', 403);
  }
  const recipients = recipientsOf(to);
  if (!recipients.length) throw emailPolicyError('An email recipient is required.', 400);

  let deliverableRecipients = recipients;
  if (!isVerificationOtpEvent(event)) {
    const verifiedSet = await loadVerifiedEmailSet(sid, recipients);
    deliverableRecipients = recipients.filter((address) => verifiedSet.has(address.toLowerCase()));
    if (!deliverableRecipients.length) {
      throw emailPolicyError('Only verified user, student, or teacher email addresses can receive emails.', 403);
    }
  }

  let resolvedModuleId =
    (templateType && validModuleIds.has(templateType) ? templateType : null) || typeForEvent(event);
  const safeActor = normalizeEmailActor(actor);
  const resolvedModule = String(module || inferModuleFromEvent(event)).trim();
  const resolvedSource = String(source || inferSourceFromEvent(event)).trim();
  const safePreview = sensitiveSubject
    ? 'One-time verification code sent securely.'
    : String(previewText || '').replace(/\s+/g, ' ').trim().slice(0, 220);

  if (event !== 'platform.registration_otp' && !isAuthSecurityOtpEvent(event)) {
    const tenantSettings = await getTenantNotificationSettings(sid);
    if (tenantSettings.enableEmailAlerts === false) {
      throw emailPolicyError('Email sending is disabled for this school.', 403);
    }
    const emailConfig = getEmailConfiguration(tenantSettings.emailConfiguration);
    if (emailConfig.disabledModules.includes(resolvedModuleId)) {
      const modLabel = emailTypes.find((t) => t.id === resolvedModuleId)?.label || resolvedModuleId;
      throw emailPolicyError(`Email sending is disabled for the ${modLabel} module.`, 403);
    }
  }

  if (!isVerificationOtpEvent(event) && !isAuthSecurityOtpEvent(event)) {
    const { blockedReasonsByEmail, allowedRecipients } =
      await findBlockedRecipientsForSchoolEmail(sid, deliverableRecipients, resolvedModuleId || resolvedModule);
    if (!allowedRecipients.length) {
      const firstBlockedEmail = String(deliverableRecipients[0] || '').trim().toLowerCase();
      const reason =
        blockedReasonsByEmail.get(firstBlockedEmail) ||
        'Email service is turned off for this recipient.';
      await recordBlockedAttempt(
        {
          schoolId: sid,
          createdAt: new Date(),
          event,
          module: resolvedModule,
          source: resolvedSource,
          templateType: templateType || resolvedModule,
          templatePreset: templatePreset ? String(templatePreset) : '',
          templateName: templateName ? String(templateName) : '',
          layout: layout ? String(layout) : '',
          sender,
          ...(replyTo ? { replyTo } : {}),
          recipients: deliverableRecipients,
          count: deliverableRecipients.length,
          subject: sensitiveSubject ? 'Verification code' : subject,
          ...(safePreview ? { previewText: safePreview } : {}),
          actor: safeActor,
          ...(entityType ? { entityType: String(entityType) } : {}),
          ...(entityId ? { entityId: String(entityId) } : {}),
          ...(entityLabel && !sensitiveSubject
            ? { entityLabel: String(entityLabel).slice(0, 140) }
            : {}),
        },
        reason
      );
      throw emailPolicyError(reason, 403);
    }
    deliverableRecipients = allowedRecipients;
  }

  const attempt = await reserve({
    schoolId: sid,
    createdAt: new Date(),
    event,
    module: resolvedModule,
    source: resolvedSource,
    templateType: templateType || resolvedModule,
    templatePreset: templatePreset ? String(templatePreset) : '',
    templateName: templateName ? String(templateName) : '',
    layout: layout ? String(layout) : '',
    sender,
    ...(replyTo ? { replyTo } : {}),
    recipients: deliverableRecipients,
    count: deliverableRecipients.length,
    subject: sensitiveSubject ? 'Verification code' : subject,
    ...(safePreview ? { previewText: safePreview } : {}),
    actor: safeActor,
    ...(entityType ? { entityType: String(entityType) } : {}),
    ...(entityId ? { entityId: String(entityId) } : {}),
    ...(entityLabel && !sensitiveSubject ? { entityLabel: String(entityLabel).slice(0, 140) } : {}),
    status: 'pending',
    acceptedCount: 0,
  });

  let info;
  try {
    info = await submit(deliverableRecipients);
  } catch (error) {
    const uncertain =
      ['ETIMEDOUT', 'ECONNECTION', 'ESOCKET', 'ECONNRESET', 'EPIPE'].includes(error.code) &&
      !error.responseCode;
    error.smtpOutcomeUnknown = uncertain;
    const detail =
      error.code === 'EDNS' && error.hostname
        ? `EDNS (${error.hostname})`
        : [error.code || 'SMTP error', error.responseCode].filter(Boolean).join(' ');
    await recordOutcome(attempt, {
      status: uncertain ? 'unknown' : 'failed',
      reason: String(detail || 'SMTP error').slice(0, 180),
    });
    throw error;
  }
  const rejected = recipientsOf(info.rejected || []);
  const acceptedCount = Array.isArray(info.accepted)
    ? recipientsOf(info.accepted).length
    : deliverableRecipients.length - rejected.length;
  await recordOutcome(attempt, {
    status: acceptedCount === 0 ? 'failed' : acceptedCount < deliverableRecipients.length ? 'partial' : 'accepted',
    acceptedCount,
    rejected,
    messageId: info.messageId,
  });
  if (!acceptedCount) throw emailPolicyError('The mail service rejected all recipients.', 502);
  return info;
}
