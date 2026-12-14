import { performance } from 'node:perf_hooks';
import mongoose from 'mongoose';
import PlatformUsage from '../models/PlatformUsage.js';
import tenantContext from '../utils/tenantContext.js';
import { escapeRegex } from '../utils/commonUtil.js';

const pending = [];
let inFlight = [];
let isWriting = false;
const batchSize = 500;
const bufferSize = 10000;
let hasReportedDrop = false;

export function getIstDayStart(now = new Date()) {
  const offset = 330 * 60000;
  const istMidnight = Math.floor((now.getTime() + offset) / 86400000) * 86400000 - offset;
  return new Date(istMidnight);
}

export async function flushUsage() {
  if (isWriting || !pending.length || mongoose.connection.readyState !== 1) return;
  isWriting = true;
  const batch = pending.splice(0, batchSize);
  inFlight = batch;
  try {
    await PlatformUsage.insertMany(batch, { ordered: false });
  } catch (error) {
    console.error('Unable to write platform usage batch.', error.name, error.code);
  } finally {
    inFlight = [];
    isWriting = false;
  }
}

export function recordUsage(event) {
  if (pending.length >= bufferSize) {
    if (!hasReportedDrop) console.warn('Platform usage buffer is full. Some usage events were dropped.');
    hasReportedDrop = true;
    return;
  }
  hasReportedDrop = false;
  pending.push({ timestamp: new Date(), count: 1, ...event });
  if (pending.length >= batchSize) void flushUsage();
}

export function purgeSchoolUsageBuffer(schoolIds = []) {
  const targets = new Set((schoolIds || []).map((id) => String(id || '').trim().toUpperCase()).filter(Boolean));
  if (!targets.size || !pending.length) return 0;
  let removed = 0;
  for (let i = pending.length - 1; i >= 0; i -= 1) {
    const eventSid = String(pending[i]?.schoolId || '').trim().toUpperCase();
    if (eventSid && targets.has(eventSid)) {
      pending.splice(i, 1);
      removed += 1;
    }
  }
  return removed;
}

export function startUsageCollection() {
  setInterval(() => { void flushUsage(); }, 2000).unref();
  const shutdown = () => { void flushUsage(); };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export async function trackProviderUsage(kind, provider, operation, request) {
  const start = performance.now();
  const context = tenantContext.getStore();
  const entry = {
    kind,
    provider,
    operation,
    source: 'server',
    schoolId: context?.schoolId || null,
    userRole: context?.user?.role || null,
  };
  try {
    const result = await request();
    const usage = result.usage || result.usageMetadata;
    const outputTokens = usage?.completion_tokens ??
      (usage?.candidatesTokenCount == null && usage?.thoughtsTokenCount == null
        ? undefined : (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0));
    recordUsage({
      ...entry,
      status: result.status ?? 200,
      durationMs: Math.round(performance.now() - start),
      inputTokens: tokenCount(usage?.prompt_tokens ?? usage?.promptTokenCount),
      outputTokens: tokenCount(outputTokens),
    });
    return result;
  } catch (error) {
    recordUsage({ ...entry, status: error.status || 502, durationMs: Math.round(performance.now() - start) });
    throw error;
  }
}

export async function getSchoolDailyProviderUsage(schoolId, kind) {
  if (!schoolId) return { calls: 0, failures: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const since = getIstDayStart();
  const sid = String(schoolId);
  let dbTotals = { calls: 0, failures: 0, inputTokens: 0, outputTokens: 0 };

  if (mongoose.connection.readyState === 1) {
    const [row] = await PlatformUsage.aggregate([
      { $match: { schoolId: sid, kind, timestamp: { $gte: since } } },
      {
        $group: {
          _id: null,
          calls: { $sum: '$count' },
          failures: { $sum: { $cond: [{ $gte: ['$status', 400] }, '$count', 0] } },
          inputTokens: { $sum: '$inputTokens' },
          outputTokens: { $sum: '$outputTokens' },
        },
      },
    ]);
    if (row) dbTotals = row;
  }

  let calls = dbTotals.calls || 0;
  let failures = dbTotals.failures || 0;
  let inputTokens = dbTotals.inputTokens || 0;
  let outputTokens = dbTotals.outputTokens || 0;

  for (const item of [...inFlight, ...pending]) {
    if (item.schoolId === sid && item.kind === kind && item.timestamp >= since) {
      const count = item.count || 1;
      calls += count;
      if ((item.status || 0) >= 400) failures += count;
      if (Number.isFinite(item.inputTokens)) inputTokens += item.inputTokens;
      if (Number.isFinite(item.outputTokens)) outputTokens += item.outputTokens;
    }
  }

  return {
    calls,
    failures,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

export async function checkAiQuota(schoolId, schoolAccess) {
  const ai = schoolAccess?.aiSettings;
  if (!schoolId || (!ai?.dailyRequestLimit && !ai?.dailyTokenLimit)) return { allowed: true };
  const usage = await getSchoolDailyProviderUsage(schoolId, 'ai');
  if (ai.dailyRequestLimit > 0 && usage.calls >= ai.dailyRequestLimit) {
    return {
      allowed: false,
      code: 'AI_QUOTA_EXCEEDED',
      message: `Daily AI request limit (${ai.dailyRequestLimit}) reached for your school. Contact RGES support to increase the quota.`,
      usage,
    };
  }
  if (ai.dailyTokenLimit > 0 && usage.totalTokens >= ai.dailyTokenLimit) {
    return {
      allowed: false,
      code: 'AI_QUOTA_EXCEEDED',
      message: `Daily AI token limit (${ai.dailyTokenLimit.toLocaleString('en-IN')}) reached for your school. Contact RGES support to increase the quota.`,
      usage,
    };
  }
  return { allowed: true, usage };
}

export async function checkLocationQuota(schoolId, schoolAccess) {
  const loc = schoolAccess?.locationSettings;
  if (loc?.enabled === false) {
    return {
      allowed: false,
      code: 'LOCATION_API_DISABLED',
      message: 'Location and route mapping services are disabled for your school.',
    };
  }
  if (!schoolId || !loc?.dailyRequestLimit) return { allowed: true };
  const usage = await getSchoolDailyProviderUsage(schoolId, 'location');
  if (usage.calls >= loc.dailyRequestLimit) {
    return {
      allowed: false,
      code: 'LOCATION_QUOTA_EXCEEDED',
      message: `Daily location API limit (${loc.dailyRequestLimit}) reached for your school.`,
      usage,
    };
  }
  return { allowed: true, usage };
}

const isClientError = { $and: [{ $gte: ['$status', 400] }, { $lt: ['$status', 500] }] };
const isServerError = { $gte: ['$status', 500] };
const countWhen = (condition) => ({ $sum: { $cond: [condition, '$count', 0] } });
const trafficCounts = {
  requests: { $sum: '$count' },
  clientErrors: countWhen(isClientError),
  serverErrors: countWhen(isServerError),
  blockedRequests: countWhen({ $eq: ['$blocked', true] }),
  avgMs: { $avg: '$durationMs' },
  maxMs: { $max: '$durationMs' },
};

export async function readUsage({ days, schoolId, outcome = 'all', endpoint, method, search }) {
  const until = new Date();
  const since = new Date(until.getTime() - days * 86400000);
  const match = { timestamp: { $gte: since, $lte: until }, ...(schoolId && { schoolId: String(schoolId) }) };
  const api = { $match: { kind: 'api' } };
  const interval = days === 1 ? 'hour' : 'day';

  const recentMatch = {
    ...match,
    kind: 'api',
    ...(endpoint && { operation: endpoint }),
    ...(method && method !== 'ALL' && { method }),
    ...(search && { operation: new RegExp(escapeRegex(search), 'i') }),
  };
  if (outcome === 'errors') recentMatch.status = { $gte: 400 };
  if (outcome === 'server') recentMatch.status = { $gte: 500 };
  if (outcome === 'blocked') recentMatch.blocked = true;

  const [summaries, recent] = await Promise.all([
    PlatformUsage.aggregate([
      { $match: match },
      {
        $facet: {
          traffic: [api, { $group: { _id: null, ...trafficCounts } }],
          trend: [
            {
              $group: {
                _id: { $dateTrunc: { date: '$timestamp', unit: interval, timezone: 'Asia/Kolkata' } },
                requests: countWhen({ $eq: ['$kind', 'api'] }),
                clientErrors: countWhen({ $and: [{ $eq: ['$kind', 'api'] }, isClientError] }),
                serverErrors: countWhen({ $and: [{ $eq: ['$kind', 'api'] }, isServerError] }),
                aiCalls: countWhen({ $eq: ['$kind', 'ai'] }),
                locationCalls: countWhen({ $eq: ['$kind', 'location'] }),
              },
            },
            { $sort: { _id: 1 } },
          ],
          endpoints: [
            api,
            {
              $group: {
                _id: '$operation',
                method: { $first: '$method' },
                module: { $first: '$module' },
                schools: { $addToSet: '$schoolId' },
                ...trafficCounts,
              },
            },
            {
              $project: {
                method: 1,
                module: 1,
                requests: 1,
                clientErrors: 1,
                serverErrors: 1,
                blockedRequests: 1,
                avgMs: 1,
                maxMs: 1,
                schoolsCount: {
                  $size: {
                    $filter: { input: '$schools', as: 's', cond: { $ne: ['$$s', null] } },
                  },
                },
              },
            },
            { $sort: { requests: -1, _id: 1 } },
          ],
          modules: [
            api,
            {
              $group: {
                _id: { $ifNull: ['$module', 'other'] },
                ...trafficCounts,
              },
            },
            { $sort: { requests: -1, _id: 1 } },
          ],
          schools: [
            {
              $group: {
                _id: '$schoolId',
                requests: countWhen({ $eq: ['$kind', 'api'] }),
                clientErrors: countWhen({ $and: [{ $eq: ['$kind', 'api'] }, isClientError] }),
                serverErrors: countWhen({ $and: [{ $eq: ['$kind', 'api'] }, isServerError] }),
                blockedRequests: countWhen({ $and: [{ $eq: ['$kind', 'api'] }, { $eq: ['$blocked', true] }] }),
                avgMs: { $avg: { $cond: [{ $eq: ['$kind', 'api'] }, '$durationMs', null] } },
                aiCalls: countWhen({ $eq: ['$kind', 'ai'] }),
                aiFailures: countWhen({ $and: [{ $eq: ['$kind', 'ai'] }, { $gte: ['$status', 400] }] }),
                aiInputTokens: { $sum: { $cond: [{ $eq: ['$kind', 'ai'] }, { $ifNull: ['$inputTokens', 0] }, 0] } },
                aiOutputTokens: { $sum: { $cond: [{ $eq: ['$kind', 'ai'] }, { $ifNull: ['$outputTokens', 0] }, 0] } },
                locationCalls: countWhen({ $eq: ['$kind', 'location'] }),
                locationFailures: countWhen({ $and: [{ $eq: ['$kind', 'location'] }, { $gte: ['$status', 400] }] }),
                lastActiveAt: { $max: '$timestamp' },
              },
            },
            { $sort: { requests: -1, aiCalls: -1, locationCalls: -1, _id: 1 } },
          ],
          schoolEndpoints: [
            { $match: { kind: 'api', schoolId: { $ne: null } } },
            {
              $group: {
                _id: { schoolId: '$schoolId', operation: '$operation' },
                module: { $first: '$module' },
                ...trafficCounts,
              },
            },
            { $sort: { requests: -1 } },
            { $limit: 120 },
          ],
          providers: [
            { $match: { kind: { $in: ['ai', 'location'] } } },
            {
              $group: {
                _id: { kind: '$kind', provider: '$provider', operation: '$operation', source: '$source' },
                calls: { $sum: '$count' },
                failures: countWhen({ $gte: ['$status', 400] }),
                inputTokens: { $sum: '$inputTokens' },
                outputTokens: { $sum: '$outputTokens' },
                avgMs: { $avg: '$durationMs' },
                meteredCalls: countWhen({
                  $or: [{ $isNumber: '$inputTokens' }, { $isNumber: '$outputTokens' }],
                }),
              },
            },
            { $sort: { calls: -1 } },
          ],
          providerBySchool: [
            { $match: { kind: { $in: ['ai', 'location'] } } },
            {
              $group: {
                _id: {
                  schoolId: '$schoolId',
                  kind: '$kind',
                  provider: '$provider',
                  source: '$source',
                },
                calls: { $sum: '$count' },
                failures: countWhen({ $gte: ['$status', 400] }),
                inputTokens: { $sum: '$inputTokens' },
                outputTokens: { $sum: '$outputTokens' },
              },
            },
            { $sort: { calls: -1 } },
            { $limit: 120 },
          ],
        },
      },
    ]),
    PlatformUsage.find(recentMatch)
      .select('timestamp schoolId operation method module userRole status durationMs blocked blockedReason')
      .sort({ timestamp: -1, _id: -1 })
      .limit(50)
      .lean(),
  ]);

  const {
    traffic, trend, endpoints, modules, schools, schoolEndpoints, providers, providerBySchool,
  } = summaries[0];

  return {
    since,
    until,
    interval,
    trend,
    endpoints,
    modules,
    schools,
    schoolEndpoints,
    providers,
    providerBySchool,
    recent,
    traffic: traffic[0] || {
      requests: 0,
      clientErrors: 0,
      serverErrors: 0,
      blockedRequests: 0,
      avgMs: null,
      maxMs: null,
    },
  };
}
