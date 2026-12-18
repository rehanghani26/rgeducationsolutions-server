import { checkFallback } from '../config/db.js';
import School from '../models/School.js';
import Setting from '../models/Setting.js';
import { getEmailConfiguration, emailEvents } from '../services/notifications/emailConfiguration.js';
import { activeEmailTemplate, emailTypes } from '../services/notifications/emailTypes.js';
import SchoolEmail from '../models/SchoolEmail.js';
import {
  emailPeriods,
  emailPolicyError,
  emailSchoolFields,
  schoolEmailState,
} from '../services/schoolEmailService.js';
import {
  MODULE_LABELS,
  getSchoolEmailMonitoringReport,
  parsePage,
} from '../services/emailMonitoringService.js';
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
      return sendError(
        res,
        error.statusCode ? error.message : 'Unable to complete the email operation.',
        error.statusCode || 500
      );
    }
  };
}

const pageSize = 25;

function searchFilter(search, fields) {
  if (!search) return {};
  if (typeof search !== 'string' || search.length > 250) {
    throw emailPolicyError('Enter a shorter search term.', 400);
  }
  const term = new RegExp(escapeRegex(search.trim()), 'i');
  return { $or: fields.map((key) => ({ [key]: term })) };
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
    {
      $group: {
        _id: '$schoolId',
        accepted: { $sum: '$acceptedCount' },
        today: sumIf({ $gte: ['$createdAt', day] }, '$acceptedCount'),
        month: sumIf({ $gte: ['$createdAt', month] }, '$acceptedCount'),
        failed: sumIf(
          { $in: ['$status', ['failed', 'partial']] },
          { $subtract: ['$count', '$acceptedCount'] }
        ),
        blocked: sumIf({ $eq: ['$status', 'blocked'] }, '$count'),
        unresolved: sumIf({ $in: ['$status', ['pending', 'unknown']] }, '$count'),
        totalAttempts: { $sum: 1 },
        lastSentAt: { $max: '$createdAt' },
      },
    },
  ]);
  return new Map(rows.map((row) => [row._id, row]));
}

async function topModuleBySchool(ids) {
  const rows = await SchoolEmail.aggregate([
    { $match: { schoolId: { $in: ids } } },
    {
      $group: {
        _id: { schoolId: '$schoolId', module: { $ifNull: ['$module', '$event'] } },
        count: { $sum: 1 },
      },
    },
    { $sort: { count: -1 } },
    {
      $group: {
        _id: '$_id.schoolId',
        topModule: { $first: '$_id.module' },
      },
    },
  ]);
  return new Map(rows.map((row) => [row._id, row.topModule]));
}

function describe(school, totals, topModules, periods) {
  const usage = totals.get(school.schoolId) || {
    accepted: 0,
    today: 0,
    month: 0,
    failed: 0,
    blocked: 0,
    unresolved: 0,
    totalAttempts: 0,
    lastSentAt: null,
  };
  const topMod = topModules?.get(school.schoolId) || '';
  const topModKey = topMod.includes('.') ? topMod.split('.')[0] : topMod;
  const deliveredBase = (usage.accepted || 0) + (usage.failed || 0);
  return {
    id: school._id,
    schoolId: school.schoolId,
    name: school.schoolName,
    code: school.schoolCode,
    ...schoolEmailState(school, periods),
    usage: {
      ...usage,
      successRate: deliveredBase > 0 ? Math.round((usage.accepted / deliveredBase) * 1000) / 10 : 100,
    },
    topModule: topModKey ? MODULE_LABELS[topModKey] || topModKey : '',
  };
}

export const listSchoolEmailUsage = emailOperation(async (req) => {
  const page = parsePage(req.query, pageSize);
  const filter = searchFilter(req.query.search, ['schoolName', 'schoolId', 'schoolCode']);
  const [schools, total] = await Promise.all([
    School.find(filter)
      .select(emailSchoolFields)
      .sort({ schoolName: 1, _id: 1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .lean(),
    School.countDocuments(filter),
  ]);
  const periods = emailPeriods();
  const schoolIds = schools.map((school) => school.schoolId);
  const [totals, topModules, platformAgg] = await Promise.all([
    usageBySchool(schoolIds, periods),
    topModuleBySchool(schoolIds),
    SchoolEmail.aggregate([
      {
        $group: {
          _id: null,
          accepted: { $sum: '$acceptedCount' },
          today: {
            $sum: {
              $cond: [
                { $gte: ['$createdAt', new Date(periods.day + 'T00:00:00+05:30')] },
                '$acceptedCount',
                0,
              ],
            },
          },
          month: {
            $sum: {
              $cond: [
                { $gte: ['$createdAt', new Date(periods.month + '-01T00:00:00+05:30')] },
                '$acceptedCount',
                0,
              ],
            },
          },
          failed: {
            $sum: {
              $cond: [
                { $in: ['$status', ['failed', 'partial']] },
                { $subtract: ['$count', '$acceptedCount'] },
                0,
              ],
            },
          },
          blocked: {
            $sum: { $cond: [{ $eq: ['$status', 'blocked'] }, '$count', 0] },
          },
          totalAttempts: { $sum: 1 },
        },
      },
    ]),
  ]);

  const platform = platformAgg[0] || {
    accepted: 0,
    today: 0,
    month: 0,
    failed: 0,
    blocked: 0,
    totalAttempts: 0,
  };

  return {
    schools: schools.map((school) => describe(school, totals, topModules, periods)),
    platformSummary: platform,
    total,
    page,
    pageSize,
  };
});

export const readSchoolEmails = emailOperation(async (req) => {
  const school = await findSchool(req.params.id);
  const [report, settings] = await Promise.all([
    getSchoolEmailMonitoringReport(school.schoolId, req.query, { pageSize }),
    Setting.findOne({ schoolId: school.schoolId })
      .select('enableEmailAlerts schoolLogo companyLogo +emailConfiguration')
      .lean(),
  ]);
  const config = getEmailConfiguration(settings?.emailConfiguration);
  const configuration = {
    template: config.template,
    branding: config.branding,
    hasSchoolLogo: Boolean(school.schoolLogo || settings?.schoolLogo || settings?.companyLogo),
    emailEnabled: settings?.enableEmailAlerts !== false,
    types: emailTypes.map((type) => ({
      id: type.id,
      label: type.label,
      preset: activeEmailTemplate(config, type.id),
    })),
    mutedEvents: emailEvents
      .filter((e) => config.disabledEvents.includes(e.key))
      .map((e) => e.group + ' / ' + e.label),
  };

  return {
    school: {
      ...report.school,
      id: school._id,
      code: school.schoolCode,
      name: school.schoolName,
    },
    configuration,
    byModule: report.byModule,
    bySource: report.bySource,
    byActor: report.byActor,
    dailyTrend: report.dailyTrend,
    messages: report.messages,
    total: report.total,
    page: report.page,
    pageSize: report.pageSize,
  };
});

export const updateSchoolEmailPolicy = emailOperation(async (req) => {
  const { enabled, dailyLimit, monthlyLimit, revision, reason } = req.body || {};
  if (
    typeof enabled !== 'boolean' ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    ![dailyLimit, monthlyLimit].every(
      (n) => n === null || (Number.isSafeInteger(n) && n >= 0)
    )
  ) {
    throw emailPolicyError(
      'Enter whole non-negative limits or leave them blank for unlimited sending.',
      400
    );
  }
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 300) {
    throw emailPolicyError('Enter an audit reason of 1 to 300 characters.', 400);
  }
  const school = await findSchool(req.params.id);
  const previous = schoolEmailState(school).policy;
  const policy = {
    enabled,
    dailyLimit,
    monthlyLimit,
    revision: revision + 1,
    reason: reason.trim(),
    updatedAt: new Date(),
    updatedBy: req.user.name || String(req.user._id),
  };
  const result = await School.updateOne(
    {
      _id: school._id,
      $expr: { $eq: [{ $ifNull: ['$emailPolicy.revision', 0] }, revision] },
    },
    { $set: { emailPolicy: policy } }
  );
  if (!result.matchedCount) {
    throw emailPolicyError('School email controls changed. Refresh before saving again.', 409);
  }
  await logActivity({
    schoolId: school.schoolId,
    userId: req.user._id,
    action: 'UPDATE',
    module: 'platform-school-access',
    recordId: school._id,
    ipAddress: req.ip,
    details: 'Email access or sending limits updated',
    metadata: { reason: policy.reason, emailPolicy: { from: previous, to: policy } },
  });
  return { policy };
});
