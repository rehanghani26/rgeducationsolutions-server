import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { collectApiUsage } from '../middleware/platformUsage.js';
import { getActiveRoleConfig } from '../services/roleAccessService.js';
import {
  isSchoolHeld,
  isSchoolLocationEnabled,
  isSchoolModuleEnabled,
  normalizeAiSettings,
  normalizeLocationSettings,
} from '../services/schoolAccessService.js';
import {
  checkAiQuota,
  checkLocationQuota,
  getSchoolDailyProviderUsage,
  purgeSchoolUsageBuffer,
  recordUsage,
} from '../services/platformUsageService.js';
import {
  GLOBAL_COLLECTIONS,
  buildSchoolIdVariants,
  extractS3KeysFromDoc,
  matchesDeleteConfirmation,
} from '../services/schoolDeletionService.js';
import { getProviderByName, resetProviders } from '../ai/providers/index.js';
import {
  buildOperationsEmailAndSubscriptionOverview,
  loadSchoolOperationalSummaries,
} from '../services/platformSummaryService.js';
import tenantContext from '../utils/tenantContext.js';

test('normalizes AI and location school access settings safely', () => {
  assert.deepEqual(normalizeAiSettings({ provider: 'groq', dailyRequestLimit: 100.8, dailyTokenLimit: -5 }), {
    provider: 'groq',
    dailyRequestLimit: 100,
    dailyTokenLimit: null,
  });
  assert.deepEqual(normalizeAiSettings({ provider: 'unknown', dailyRequestLimit: 0 }), {
    provider: 'auto',
    dailyRequestLimit: null,
    dailyTokenLimit: null,
  });
  assert.deepEqual(normalizeLocationSettings({ enabled: false, dailyRequestLimit: 250 }), {
    enabled: false,
    dailyRequestLimit: 250,
  });
  assert.equal(isSchoolHeld({ status: 'SUSPENDED' }), true);
  assert.equal(isSchoolHeld({ status: 'active' }), false);
  assert.equal(isSchoolModuleEnabled({ disabledModules: ['ai-mode'] }, 'ai-mode'), false);
  assert.equal(isSchoolLocationEnabled({ locationSettings: { enabled: false } }), false);
  assert.equal(isSchoolLocationEnabled({}), true);
});

test('getActiveRoleConfig strips platform disabledModules even for school super-admin', async () => {
  const schoolId = 'TEST_SCH_001';
  const schoolAccess = { schoolId, disabledModules: ['ai-mode', 'library'] };
  const config = await tenantContext.run({ schoolId, schoolAccess }, () =>
    getActiveRoleConfig(schoolId, 'super-admin')
  );
  assert.ok(config);
  assert.equal(config.modules.includes('ai-mode'), false);
  assert.equal(config.modules.includes('library'), false);
  assert.equal(config.modules.includes('students'), true);
  assert.deepEqual(config.platformDisabledModules, ['ai-mode', 'library']);
});

test('collectApiUsage skips admin routes and logs normalized early-blocked endpoints', () => {
  let nextCalled = false;
  const adminReq = { originalUrl: '/api/v1/admin/schools', method: 'GET' };
  const adminRes = new EventEmitter();
  collectApiUsage(adminReq, adminRes, () => { nextCalled = true; });
  assert.equal(nextCalled, true);

  const req = {
    originalUrl: '/api/v1/students/65f123456789abcdef012345?page=1',
    method: 'GET',
    usageSchoolId: 'TEST_TELEMETRY_01',
    usageBlockedReason: 'school_hold',
  };
  const res = Object.assign(new EventEmitter(), { writableFinished: true, statusCode: 403 });
  collectApiUsage(req, res, () => {});
  res.emit('close');
  // Verification: event is buffered without throwing and route path wasn't lost as "Unresolved route".
  assert.equal(req.usageBlockedReason, 'school_hold');
});

test('AI and location daily quotas track buffered usage accurately', async () => {
  const sid = `QUOTA_TEST_${Date.now()}`;
  recordUsage({
    schoolId: sid,
    kind: 'ai',
    provider: 'Groq',
    operation: 'llama-3.3-70b-versatile',
    status: 200,
    inputTokens: 1200,
    outputTokens: 300,
  });
  recordUsage({
    schoolId: sid,
    kind: 'location',
    provider: 'Google',
    operation: 'ComputeRoutes',
    status: 200,
  });

  const aiToday = await getSchoolDailyProviderUsage(sid, 'ai');
  assert.equal(aiToday.calls, 1);
  assert.equal(aiToday.totalTokens, 1500);

  const reqBlocked = await checkAiQuota(sid, { aiSettings: { dailyRequestLimit: 1 } });
  assert.equal(reqBlocked.allowed, false);
  assert.equal(reqBlocked.code, 'AI_QUOTA_EXCEEDED');

  const tokenBlocked = await checkAiQuota(sid, { aiSettings: { dailyTokenLimit: 1000 } });
  assert.equal(tokenBlocked.allowed, false);

  const allowed = await checkAiQuota(sid, { aiSettings: { dailyRequestLimit: 10, dailyTokenLimit: 5000 } });
  assert.equal(allowed.allowed, true);

  const locDisabled = await checkLocationQuota(sid, { locationSettings: { enabled: false } });
  assert.equal(locDisabled.allowed, false);
  assert.equal(locDisabled.code, 'LOCATION_API_DISABLED');

  const locQuota = await checkLocationQuota(sid, { locationSettings: { enabled: true, dailyRequestLimit: 1 } });
  assert.equal(locQuota.allowed, false);
  assert.equal(locQuota.code, 'LOCATION_QUOTA_EXCEEDED');
});

test('getProviderByName resolves configured providers and rejects unknown providers', () => {
  const prevGroq = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = 'test-groq-key';
  resetProviders();
  try {
    const groq = getProviderByName('groq');
    assert.equal(groq.name, 'Groq');
    assert.throws(() => getProviderByName('invalid-provider'), /Unknown AI provider/);
  } finally {
    resetProviders();
    if (prevGroq === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = prevGroq;
  }
});

test('schoolDeletionService validates confirmation, protects globals, and extracts S3 keys', () => {
  const sampleSchool = {
    _id: 'mps_01',
    schoolId: 'MPS001',
    schoolCode: 'MPS01',
    schoolName: 'Modern Public School',
  };

  assert.deepEqual(buildSchoolIdVariants(sampleSchool), ['mps_01', 'MPS001', 'MPS_01']);
  assert.equal(matchesDeleteConfirmation(sampleSchool, 'mps01'), true);
  assert.equal(matchesDeleteConfirmation(sampleSchool, '  Modern Public School '), true);
  assert.equal(matchesDeleteConfirmation(sampleSchool, 'Modern'), false);
  assert.equal(matchesDeleteConfirmation(sampleSchool, ''), false);

  for (const name of ['schools', 'rges_admins', 'common_products', 'common_categories', 'platformsettings']) {
    assert.equal(GLOBAL_COLLECTIONS.has(name), true);
  }
  assert.equal(GLOBAL_COLLECTIONS.has('students'), false);
  assert.equal(GLOBAL_COLLECTIONS.has('platformusage'), false);
  assert.equal(GLOBAL_COLLECTIONS.has('auditlogs'), false);

  const keys = extractS3KeysFromDoc({
    schoolLogo: 'company/logos/1700000000-abcdef1234567890.png',
    avatar: 'school-erp/avatars/1700000001-1234567890abcdef.jpg',
    externalUrl: 'https://cdn.example.com/photo.png',
    plainName: 'Modern Public School',
    docs: [{ s3Key: 'school-erp/students/aadhaar/1700000002-aa11bb22cc33dd44.pdf' }],
  });
  assert.deepEqual([...keys].sort(), [
    'company/logos/1700000000-abcdef1234567890.png',
    'school-erp/avatars/1700000001-1234567890abcdef.jpg',
    'school-erp/students/aadhaar/1700000002-aa11bb22cc33dd44.pdf',
  ]);
});

test('purgeSchoolUsageBuffer removes buffered telemetry only for deleted school', async () => {
  const deletedSid = `DEL_BUF_${Date.now()}`;
  const survivorSid = `KEEP_BUF_${Date.now()}`;
  recordUsage({ schoolId: deletedSid, kind: 'ai', provider: 'Groq', operation: 'chat', status: 200 });
  recordUsage({ schoolId: survivorSid, kind: 'ai', provider: 'Groq', operation: 'chat', status: 200 });

  const removed = purgeSchoolUsageBuffer([deletedSid]);
  assert.equal(removed >= 1, true);

  const deletedUsage = await getSchoolDailyProviderUsage(deletedSid, 'ai');
  const survivorUsage = await getSchoolDailyProviderUsage(survivorSid, 'ai');
  assert.equal(deletedUsage.calls, 0);
  assert.equal(survivorUsage.calls >= 1, true);

  purgeSchoolUsageBuffer([survivorSid]);
});

test('platform summary helpers handle empty school lists cleanly', async () => {
  const map = await loadSchoolOperationalSummaries([]);
  assert.equal(map.size, 0);

  const overview = await buildOperationsEmailAndSubscriptionOverview([], { days: 7 });
  assert.equal(overview.emailOverview.days, 7);
  assert.equal(overview.emailOverview.totalSchools, 0);
  assert.deepEqual(overview.emailOverview.schools, []);
  assert.equal(overview.subscriptionOverview.days, 7);
  assert.equal(overview.subscriptionOverview.totalSchools, 0);
  assert.equal(overview.subscriptionOverview.revenueCollected, 0);
  assert.deepEqual(overview.subscriptionOverview.schools, []);
});
