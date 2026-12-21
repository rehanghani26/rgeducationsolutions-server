import School from '../models/School.js';
import SchoolEmail, { emailStatuses } from '../models/SchoolEmail.js';
import { checkFallback } from '../config/db.js';
import { FallbackDb } from './dbFallback.js';
import {
  emailPeriods,
  emailPolicyError,
  emailSchoolFields,
  schoolEmailState,
} from './schoolEmailService.js';
import { escapeRegex } from '../utils/commonUtil.js';

const DEFAULT_PAGE_SIZE = 25;
const TREND_DAYS = 14;
const IST_OFFSET_MS = 330 * 60_000;

export const MODULE_LABELS = {
  verification: 'Student Verification',
  feeReminder: 'Fee Reminders',
  fees: 'Fees & Finance',
  notices: 'Notice Board',
  exams: 'Exams',
  results: 'Results',
  teachers: 'Teachers & Staff',
  custom: 'Personal Message',
  attendance: 'Attendance Alerts',
  leave: 'Leave Management',
  security: 'Account Security',
  birthday: 'Birthday Wishes',
  test: 'Configuration Test',
  general: 'General',
};

export const SOURCE_LABELS = {
  automated: 'Automated Trigger',
  mailing: 'Bulk Composer',
  direct: 'Direct Email',
  verification: 'Verification OTP',
  test: 'Test Send',
};

export function parsePage(query = {}, pageSize = DEFAULT_PAGE_SIZE) {
  const page = Number(query.page ?? 1);
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(page * pageSize)) {
    throw emailPolicyError('Choose a valid page.', 400);
  }
  return page;
}

export function parseDateBoundary(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw emailPolicyError('Enter a valid date.', 400);
  }
  const utc = new Date(value + 'T00:00:00Z');
  if (!Number.isFinite(+utc) || utc.toISOString().slice(0, 10) !== value) {
    throw emailPolicyError('Enter a valid date.', 400);
  }
  return new Date(value + 'T00:00:00+05:30');
}

const CANONICAL_MODULES = new Map(
  Object.keys(MODULE_LABELS).map((key) => [key.toLowerCase(), key])
);

const canonicalModule = (key) => {
  const clean = String(key || '').trim();
  if (!clean) return 'general';
  return CANONICAL_MODULES.get(clean.toLowerCase()) || clean;
};

export function resolveModuleKey(doc) {
  if (doc.module) return canonicalModule(doc.module);
  const raw = String(doc.event || '').trim();
  const ev = raw.toLowerCase();
  if (ev.startsWith('mailing.')) return canonicalModule(raw.split('.')[1] || 'custom');
  if (ev === 'student.verification_otp') return 'verification';
  if (ev === 'settings.test' || ev.endsWith('.test')) return 'test';
  if (ev.startsWith('fees.due') || ev.startsWith('fees.overdue')) return 'feeReminder';
  if (ev.startsWith('exams.results')) return 'results';
  return canonicalModule(ev.split('.')[0] || 'general');
}

function resolveSourceKey(doc) {
  if (doc.source) return doc.source;
  const ev = String(doc.event || '').toLowerCase();
  if (ev.startsWith('mailing.')) return 'mailing';
  if (ev.endsWith('.direct_email')) return 'direct';
  if (ev === 'student.verification_otp') return 'verification';
  if (ev === 'settings.test' || ev.endsWith('.test')) return 'test';
  return 'automated';
}

export function enrichEmailRecord(doc) {
  const moduleKey = resolveModuleKey(doc);
  const sourceKey = resolveSourceKey(doc);
  const actor = doc.actor?.name
    ? doc.actor
    : { userId: '', name: sourceKey === 'automated' ? 'System Automation' : 'School Staff', email: '', role: 'system' };
  return {
    ...doc,
    module: moduleKey,
    moduleLabel: MODULE_LABELS[moduleKey] || moduleKey,
    source: sourceKey,
    sourceLabel: SOURCE_LABELS[sourceKey] || sourceKey,
    actor,
  };
}

function istDayString(dateInput) {
  const ts = new Date(dateInput).getTime();
  if (!Number.isFinite(ts)) return '';
  return new Date(ts + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function buildEmptyTrend(days = TREND_DAYS) {
  const now = new Date();
  const buckets = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const day = istDayString(new Date(now.getTime() - i * 86_400_000));
    buckets.push({ day, accepted: 0, failed: 0, blocked: 0, attempts: 0 });
  }
  return buckets;
}

export function buildAnalyticsFromRecords(records, periods) {
  const dayStart = +new Date(periods.day + 'T00:00:00+05:30');
  const monthStart = +new Date(periods.month + '-01T00:00:00+05:30');

  const usage = {
    accepted: 0,
    today: 0,
    month: 0,
    failed: 0,
    blocked: 0,
    unresolved: 0,
    totalAttempts: records.length,
    totalRecipients: 0,
    lastSentAt: null,
  };

  const moduleMap = new Map();
  const sourceMap = new Map();
  const actorMap = new Map();
  const trendList = buildEmptyTrend(TREND_DAYS);
  const trendMap = new Map(trendList.map((b) => [b.day, b]));

  for (const raw of records) {
    const item = enrichEmailRecord(raw);
    const createdAtMs = +new Date(item.createdAt);
    const count = Number(item.count || item.recipients?.length || 1);
    const acceptedCount = Number(item.acceptedCount || 0);
    const failedCount = ['failed', 'partial'].includes(item.status) ? Math.max(0, count - acceptedCount) : 0;
    const blockedCount = item.status === 'blocked' ? count : 0;
    const unresolvedCount = ['pending', 'unknown'].includes(item.status) ? count : 0;

    usage.accepted += acceptedCount;
    usage.totalRecipients += count;
    if (createdAtMs >= dayStart) usage.today += acceptedCount;
    if (createdAtMs >= monthStart) usage.month += acceptedCount;
    usage.failed += failedCount;
    usage.blocked += blockedCount;
    usage.unresolved += unresolvedCount;
    if (!usage.lastSentAt || createdAtMs > +new Date(usage.lastSentAt)) {
      usage.lastSentAt = item.createdAt;
    }

    const mKey = item.module;
    const mEntry = moduleMap.get(mKey) || {
      key: mKey,
      label: item.moduleLabel,
      attempts: 0,
      accepted: 0,
      failed: 0,
      blocked: 0,
    };
    mEntry.attempts += 1;
    mEntry.accepted += acceptedCount;
    mEntry.failed += failedCount;
    mEntry.blocked += blockedCount;
    moduleMap.set(mKey, mEntry);

    const sKey = item.source;
    const sEntry = sourceMap.get(sKey) || {
      key: sKey,
      label: item.sourceLabel,
      attempts: 0,
      accepted: 0,
      failed: 0,
      blocked: 0,
    };
    sEntry.attempts += 1;
    sEntry.accepted += acceptedCount;
    sEntry.failed += failedCount;
    sEntry.blocked += blockedCount;
    sourceMap.set(sKey, sEntry);

    const actorKey = item.actor?.userId || item.actor?.email || item.actor?.name || 'system';
    const aEntry = actorMap.get(actorKey) || {
      key: actorKey,
      userId: item.actor?.userId || '',
      name: item.actor?.name || 'System Automation',
      email: item.actor?.email || '',
      role: item.actor?.role || 'system',
      attempts: 0,
      accepted: 0,
      failed: 0,
      lastAt: item.createdAt,
    };
    aEntry.attempts += 1;
    aEntry.accepted += acceptedCount;
    aEntry.failed += failedCount;
    if (createdAtMs > +new Date(aEntry.lastAt)) aEntry.lastAt = item.createdAt;
    actorMap.set(actorKey, aEntry);

    const dayKey = istDayString(createdAtMs);
    const bucket = trendMap.get(dayKey);
    if (bucket) {
      bucket.attempts += 1;
      bucket.accepted += acceptedCount;
      bucket.failed += failedCount;
      bucket.blocked += blockedCount;
    }
  }

  const deliveredBase = usage.accepted + usage.failed;
  usage.successRate = deliveredBase > 0 ? Math.round((usage.accepted / deliveredBase) * 1000) / 10 : 100;

  return {
    usage,
    byModule: [...moduleMap.values()].sort((a, b) => b.accepted + b.attempts - (a.accepted + a.attempts)),
    bySource: [...sourceMap.values()].sort((a, b) => b.attempts - a.attempts),
    byActor: [...actorMap.values()].sort((a, b) => b.attempts - a.attempts).slice(0, 12),
    dailyTrend: trendList,
  };
}

function buildMongoMessageFilter(schoolId, query = {}) {
  const { search, status, module, source, from, to, actor } = query;
  const filter = { schoolId };

  if (search) {
    if (typeof search !== 'string' || search.length > 250) {
      throw emailPolicyError('Enter a shorter search term.', 400);
    }
    const term = new RegExp(escapeRegex(search.trim()), 'i');
    filter.$or = [
      'recipients',
      'subject',
      'event',
      'messageId',
      'module',
      'entityLabel',
      'actor.name',
      'actor.email',
    ].map((key) => ({ [key]: term }));
  }

  if (status) {
    if (!emailStatuses.includes(status)) throw emailPolicyError('Unknown email status.', 400);
    filter.status = status;
  }

  if (module) {
    const cleanMod = String(module).trim();
    if (cleanMod) {
      filter.$and = filter.$and || [];
      if (cleanMod === 'test') {
        filter.$and.push({ $or: [{ module: 'test' }, { source: 'test' }] });
      } else {
        filter.$and.push({
          $or: [
            { module: cleanMod },
            { templateType: cleanMod },
            { event: new RegExp('^' + escapeRegex(cleanMod) + '\\b', 'i') },
            { event: new RegExp('^mailing\\.' + escapeRegex(cleanMod) + '$', 'i') },
          ],
        });
      }
    }
  }

  if (source) {
    const cleanSource = String(source).trim();
    if (cleanSource) {
      filter.source = cleanSource;
    }
  }

  if (actor) {
    const cleanActor = String(actor).trim();
    if (cleanActor) {
      filter.$and = filter.$and || [];
      filter.$and.push({
        $or: [
          { 'actor.userId': cleanActor },
          { 'actor.name': new RegExp('^' + escapeRegex(cleanActor) + '$', 'i') },
        ],
      });
    }
  }

  if (from || to) {
    filter.createdAt = {};
    if (from) filter.createdAt.$gte = parseDateBoundary(from);
    if (to) filter.createdAt.$lt = new Date(+parseDateBoundary(to) + 86_400_000);
    if (from && to && from > to) {
      throw emailPolicyError('The end date must follow the start date.', 400);
    }
  }

  return filter;
}

function filterFallbackRecords(records, schoolId, query = {}) {
  const { search, status, module, source, from, to, actor } = query;
  if (search && (typeof search !== 'string' || search.length > 250)) {
    throw emailPolicyError('Enter a shorter search term.', 400);
  }
  if (status && !emailStatuses.includes(status)) {
    throw emailPolicyError('Unknown email status.', 400);
  }
  let fromMs = null;
  let toMs = null;
  if (from) fromMs = +parseDateBoundary(from);
  if (to) toMs = +parseDateBoundary(to) + 86_400_000;
  if (from && to && from > to) {
    throw emailPolicyError('The end date must follow the start date.', 400);
  }

  const term = search ? search.trim().toLowerCase() : '';
  return records
    .filter((raw) => String(raw.schoolId || '').toUpperCase() === schoolId)
    .map(enrichEmailRecord)
    .filter((item) => {
      if (status && item.status !== status) return false;
      if (module) {
        if (module === 'test') {
          if (item.module !== 'test' && item.source !== 'test') return false;
        } else if (item.module !== module && item.templateType !== module) {
          return false;
        }
      }
      if (source && item.source !== source) return false;
      if (actor && item.actor?.userId !== actor && item.actor?.name !== actor) return false;
      const ts = +new Date(item.createdAt);
      if (fromMs !== null && ts < fromMs) return false;
      if (toMs !== null && ts >= toMs) return false;
      if (term) {
        const haystack = [
          ...(item.recipients || []),
          item.subject,
          item.event,
          item.messageId,
          item.module,
          item.moduleLabel,
          item.entityLabel,
          item.actor?.name,
          item.actor?.email,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(term)) return false;
      }
      return true;
    })
    .sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt));
}

export async function getSchoolEmailMonitoringReport(schoolId, query = {}, { pageSize = DEFAULT_PAGE_SIZE } = {}) {
  const cleanSchool = String(schoolId || '').trim().toUpperCase();
  const page = parsePage(query, pageSize);
  const periods = emailPeriods();

  if (checkFallback()) {
    const allSchoolRows = (FallbackDb.find('schoolEmails') || []).filter(
      (row) => String(row.schoolId || '').toUpperCase() === cleanSchool
    );
    const school = FallbackDb.findOne('schools', { schoolId: cleanSchool }) || {
      schoolId: cleanSchool,
      schoolName: cleanSchool,
      status: 'active',
    };
    const state = schoolEmailState(school, periods);
    const analytics = buildAnalyticsFromRecords(allSchoolRows, periods);
    const filtered = filterFallbackRecords(allSchoolRows, cleanSchool, query);
    const total = filtered.length;
    const messages = filtered.slice((page - 1) * pageSize, page * pageSize);
    const scopedAnalytics = query.module ? buildAnalyticsFromRecords(filtered, periods) : null;

    return {
      school: {
        schoolId: cleanSchool,
        name: school.schoolName || cleanSchool,
        ...state,
        overall: school.emailMeter?.overall != null ? state.overall : analytics.usage.accepted,
        usage: analytics.usage,
      },
      scopedUsage: scopedAnalytics ? scopedAnalytics.usage : null,
      ...analytics,
      messages,
      total,
      page,
      pageSize,
    };
  }

  const filter = buildMongoMessageFilter(cleanSchool, query);
  const trendSince = new Date(Date.now() - (TREND_DAYS - 1) * 86_400_000);
  const [school, messages, total, allSummaryRows] = await Promise.all([
    School.findOne({ schoolId: cleanSchool }).select(emailSchoolFields).lean(),
    SchoolEmail.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .lean(),
    SchoolEmail.countDocuments(filter),
    SchoolEmail.find({ schoolId: cleanSchool })
      .select('createdAt status count acceptedCount module source event actor')
      .sort({ createdAt: -1 })
      .limit(2000)
      .lean(),
  ]);

  const analytics = buildAnalyticsFromRecords(allSummaryRows, periods);
  // Ensure accurate total counts even if school has >2000 emails
  if (allSummaryRows.length >= 2000) {
    const day = new Date(periods.day + 'T00:00:00+05:30');
    const month = new Date(periods.month + '-01T00:00:00+05:30');
    const sumIf = (condition, amount) => ({ $sum: { $cond: [condition, amount, 0] } });
    const [agg] = await SchoolEmail.aggregate([
      { $match: { schoolId: cleanSchool } },
      {
        $group: {
          _id: '$schoolId',
          accepted: { $sum: '$acceptedCount' },
          today: sumIf({ $gte: ['$createdAt', day] }, '$acceptedCount'),
          month: sumIf({ $gte: ['$createdAt', month] }, '$acceptedCount'),
          failed: sumIf({ $in: ['$status', ['failed', 'partial']] }, { $subtract: ['$count', '$acceptedCount'] }),
          blocked: sumIf({ $eq: ['$status', 'blocked'] }, '$count'),
          unresolved: sumIf({ $in: ['$status', ['pending', 'unknown']] }, '$count'),
          totalAttempts: { $sum: 1 },
          totalRecipients: { $sum: '$count' },
          lastSentAt: { $max: '$createdAt' },
        },
      },
    ]);
    if (agg) {
      const deliveredBase = (agg.accepted || 0) + (agg.failed || 0);
      analytics.usage = {
        ...agg,
        successRate: deliveredBase > 0 ? Math.round((agg.accepted / deliveredBase) * 1000) / 10 : 100,
      };
    }
  }

  // Keep daily trend strictly bounded to last 14 days
  void trendSince;

  const state = school ? schoolEmailState(school, periods) : schoolEmailState({ schoolId: cleanSchool }, periods);
  const overallUsed =
    school?.emailMeter?.overall != null ? state.overall : analytics.usage.accepted;
  let scopedUsage = null;
  if (query.module) {
    const moduleOnlyRows = allSummaryRows.filter((raw) => {
      const item = enrichEmailRecord(raw);
      return query.module === 'test'
        ? item.module === 'test' || item.source === 'test'
        : item.module === query.module || item.templateType === query.module;
    });
    scopedUsage = buildAnalyticsFromRecords(moduleOnlyRows, periods).usage;
  }

  return {
    school: {
      id: school?._id,
      schoolId: cleanSchool,
      name: school?.schoolName || cleanSchool,
      code: school?.schoolCode,
      ...state,
      overall: overallUsed,
      usage: analytics.usage,
    },
    scopedUsage,
    ...analytics,
    messages: messages.map(enrichEmailRecord),
    total,
    page,
    pageSize,
  };
}
