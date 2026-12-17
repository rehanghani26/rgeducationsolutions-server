import { checkFallback } from '../config/db.js';
import School from '../models/School.js';
import Setting from '../models/Setting.js';
import { getEmailConfiguration, emailEvents } from '../services/notifications/emailConfiguration.js';
import { activeEmailTemplate, emailTypes } from '../services/notifications/emailTypes.js';
import SchoolEmail, { emailStatuses } from '../models/SchoolEmail.js';
import { emailPeriods, emailPolicyError, emailSchoolFields, schoolEmailState } from '../services/schoolEmailService.js';
import { escapeRegex } from '../utils/commonUtil.js';
import { logActivity } from '../utils/activityLogger.js';
import { sendError, sendSuccess } from '../utils/responseUtil.js';

function emailOperation(handler) {
  return async (req, res) => {
    if (checkFallback()) return sendError(res, 'Platform email management requires MongoDB.', 503);
    try {
      return sendSuccess(res, undefined, await handler(req));
    } catch (error) {
      if (!error.statusCode) console.error('Platform email operation failed', error.name, error.code);
      return sendError(res, error.statusCode ? error.message : 'Unable to complete the email operation.', error.statusCode || 500);
    }
  };
}

const pageSize = 25;
function getPage(query) {
  const page = Number(query.page ?? 1);
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(page * pageSize)) {
    throw emailPolicyError('Choose a valid page.', 400);
  }
  return page;
}

function searchFilter(search, fields) {
  if (!search) return {};
  if (typeof search !== 'string' || search.length > 250) throw emailPolicyError('Enter a shorter search term.', 400);
  const term = new RegExp(escapeRegex(search.trim()), 'i');
  return { $or: fields.map(key => ({ [key]: term })) };
}

async function findSchool(id) {
  const school = await School.findById(id).select(emailSchoolFields).lean();
  if (!school) throw emailPolicyError('School not found.', 404);
  return school;
}

async function usageBySchool(ids, periods) {
  const day = new Date(periods.day + 'T00:00:00+05:30');
  const month = new Date(periods.month + '-01T00:00:00+05:30');
  const sumIf = (condition, amount) => ({ $sum: { $cond: [condition, amount, 0] } });
  const rows = await SchoolEmail.aggregate([
    { $match: { schoolId: { $in: ids } } },
    { $group: {
      _id: '$schoolId', accepted: { $sum: '$acceptedCount' },
      today: sumIf({ $gte: ['$createdAt', day] }, '$acceptedCount'),
      month: sumIf({ $gte: ['$createdAt', month] }, '$acceptedCount'),
      failed: sumIf({ $in: ['$status', ['failed', 'partial']] }, { $subtract: ['$count', '$acceptedCount'] }),
      blocked: sumIf({ $eq: ['$status', 'blocked'] }, '$count'),
      unresolved: sumIf({ $in: ['$status', ['pending', 'unknown']] }, '$count'),
    } },
  ]);
  return new Map(rows.map(row => [row._id, row]));
}

function describe(school, totals, periods) {
  const usage = totals.get(school.schoolId) || { accepted: 0, today: 0, month: 0, failed: 0, blocked: 0, unresolved: 0 };
  return {
    id: school._id, schoolId: school.schoolId, name: school.schoolName, code: school.schoolCode,
    ...schoolEmailState(school, periods), usage,
  };
}

export const listSchoolEmailUsage = emailOperation(async req => {
  const page = getPage(req.query);
  const filter = searchFilter(req.query.search, ['schoolName', 'schoolId', 'schoolCode']);
  const [schools, total] = await Promise.all([
    School.find(filter).select(emailSchoolFields).sort({ schoolName: 1, _id: 1 }).skip((page - 1) * pageSize).limit(pageSize).lean(),
    School.countDocuments(filter),
  ]);
  const periods = emailPeriods();
  const totals = await usageBySchool(schools.map(school => school.schoolId), periods);
  return { schools: schools.map(school => describe(school, totals, periods)), total, page, pageSize };
});

function dateBoundary(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw emailPolicyError('Enter a valid date.', 400);
  const utc = new Date(value + 'T00:00:00Z');
  if (!Number.isFinite(+utc) || utc.toISOString().slice(0, 10) !== value) throw emailPolicyError('Enter a valid date.', 400);
  return new Date(value + 'T00:00:00+05:30');
}

export const readSchoolEmails = emailOperation(async req => {
  const school = await findSchool(req.params.id);
  const { search, status, from, to } = req.query;
  const page = getPage(req.query);
  const filter = { schoolId: school.schoolId, ...searchFilter(search, ['recipients', 'subject', 'event', 'messageId']) };
  if (status) {
    if (!emailStatuses.includes(status)) throw emailPolicyError('Unknown email status.', 400);
    filter.status = status;
  }
  if (from || to) {
    filter.createdAt = {};
    if (from) filter.createdAt.$gte = dateBoundary(from);
    if (to) filter.createdAt.$lt = new Date(+dateBoundary(to) + 86400000);
    if (from && to && from > to) throw emailPolicyError('The end date must follow the start date.', 400);
  }
  const periods = emailPeriods();
  const [messages, total, totals, settings] = await Promise.all([
    SchoolEmail.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * pageSize).limit(pageSize).lean(),
    SchoolEmail.countDocuments(filter), usageBySchool([school.schoolId], periods),
    Setting.findOne({ schoolId: school.schoolId }).select('enableEmailAlerts +emailConfiguration').lean(),
  ]);
  const config = getEmailConfiguration(settings?.emailConfiguration);
  const configuration = { template: config.template, emailEnabled: settings?.enableEmailAlerts !== false,
    types: emailTypes.map(type => ({ id: type.id, label: type.label, preset: activeEmailTemplate(config, type.id) })),
    mutedEvents: emailEvents.filter(e => config.disabledEvents.includes(e.key)).map(e => e.group + ' / ' + e.label) };
  return { school: describe(school, totals, periods), configuration, messages, total, page, pageSize };
});

export const updateSchoolEmailPolicy = emailOperation(async req => {
  const { enabled, dailyLimit, monthlyLimit, revision, reason } = req.body || {};
  if (typeof enabled !== 'boolean' || !Number.isSafeInteger(revision) || revision < 0 ||
      ![dailyLimit, monthlyLimit].every(n => n === null || (Number.isSafeInteger(n) && n >= 0))) {
    throw emailPolicyError('Enter whole non-negative limits or leave them blank for unlimited sending.', 400);
  }
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 300) {
    throw emailPolicyError('Enter an audit reason of 1 to 300 characters.', 400);
  }
  const school = await findSchool(req.params.id);
  const previous = schoolEmailState(school).policy;
  const policy = { enabled, dailyLimit, monthlyLimit, revision: revision + 1, reason: reason.trim(),
    updatedAt: new Date(), updatedBy: req.user.name || String(req.user._id) };
  const result = await School.updateOne({
    _id: school._id, $expr: { $eq: [{ $ifNull: ['$emailPolicy.revision', 0] }, revision] },
  }, { $set: { emailPolicy: policy } });
  if (!result.matchedCount) throw emailPolicyError('School email controls changed. Refresh before saving again.', 409);
  await logActivity({ schoolId: school.schoolId, userId: req.user._id, action: 'UPDATE', module: 'platform-school-access',
    recordId: school._id, ipAddress: req.ip, details: 'Email access or sending limits updated',
    metadata: { reason: policy.reason, emailPolicy: { from: previous, to: policy } } });
  return { policy };
});
