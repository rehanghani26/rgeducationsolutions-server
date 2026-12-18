import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// Keep all test records in memory, including the fallback database writes.
const basename = fileURLToPath(new URL('../uploads/fallback_db.json', import.meta.url));
const originalFs = {
  existsSync: fs.existsSync,
  readFileSync: fs.readFileSync,
  writeFileSync: fs.writeFileSync,
  renameSync: fs.renameSync,
};
const files = new Map();
const matches = (file) => typeof file === 'string' && file.startsWith(basename);
fs.existsSync = (file) => matches(file) ? files.has(file) : originalFs.existsSync(file);
fs.readFileSync = (file, ...args) => matches(file) ? files.get(file) : originalFs.readFileSync(file, ...args);
fs.writeFileSync = (file, value, ...args) => matches(file) ? files.set(file, value) : originalFs.writeFileSync(file, value, ...args);
fs.renameSync = (file, target) => {
  if (!matches(target)) return originalFs.renameSync(file, target);
  files.set(target, files.get(file));
  files.delete(file);
};
delete process.env.MONGODB_URI;

try {
  const { FallbackDb } = await import('../services/dbFallback.js');
  const { generateTokens } = await import('../middleware/auth.js');
  const { tenantMiddleware } = await import('../middleware/tenant.js');
  const { errorHandler } = await import('../middleware/errorHandler.js');
  const { default: erpRoutes } = await import('../routes/erpRoutes.js');
  const { runNoticeSchedulerTick } = await import('../services/noticeSchedulerService.js');
  const { runFeeSchedulerTick } = await import('../services/feeSchedulerService.js');
  const { runAcademicRolloverTick } = await import('../services/sessionRolloverService.js');
  const { schedulerDefaults } = await import('../services/schedulerSettingsService.js');

  const schoolA = 'SCHEDULER-A';
  const schoolB = 'SCHEDULER-B';
  const now = new Date();
  const dueAt = new Date(now.getTime() - 60_000).toISOString();
  const sessionStart = `${now.getUTCFullYear() - 1}-01-01`;
  const sessionEnd = `${now.getUTCFullYear() + 1}-12-31`;

  function seedSchool(schoolId) {
    FallbackDb.create('schools', { schoolId, schoolName: schoolId, status: 'active', schoolCode: schoolId });
    const session = FallbackDb.create('academicSessions', {
      schoolId, sessionName: 'Current', startDate: sessionStart, endDate: sessionEnd, isCurrent: true, status: 'active',
    });
    const admin = FallbackDb.create('users', { schoolId, name: 'Admin', role: 'school-admin', isActive: true });
    return { admin, session };
  }
  const a = seedSchool(schoolA);
  const b = seedSchool(schoolB);
  const teacher = FallbackDb.create('users', { schoolId: schoolA, name: 'Teacher', role: 'teacher', isActive: true });

  function seedNotice(schoolId, sessionId) {
    return FallbackDb.create('notices', {
      schoolId, sessionId, title: 'Scheduled notice', content: 'Test notice', status: 'scheduled', active: false,
      publishAt: dueAt, targetRoles: ['all'], notificationConfig: { sendNotification: false },
    });
  }
  const noticeA = seedNotice(schoolA, a.session._id);
  const noticeB = seedNotice(schoolB, b.session._id);
  const student = FallbackDb.create('students', { schoolId: schoolA, name: 'Student', status: 'active' });
  const invoice = FallbackDb.create('feeInvoices', {
    schoolId: schoolA, sessionId: a.session._id, studentId: student._id, title: 'Tuition', invoiceNumber: 'INV-TEST',
    status: 'unpaid', dueDate: new Date(now.getTime() + 86_400_000).toISOString(), balanceDue: 100,
    items: [{ itemKey: 'tuition', baseAmount: 100, netAmount: 100, balanceDue: 100 }],
  });

  const app = express();
  app.use(express.json());
  app.use('/api/v1/erp', tenantMiddleware, erpRoutes);
  app.use(errorHandler);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1/erp`;

  async function request(user, path, body, schoolId = user.schoolId) {
    return fetch(baseUrl + path, {
      method: body ? 'PUT' : 'GET',
      headers: {
        Authorization: `Bearer ${generateTokens(user).accessToken}`,
        'x-school-id': schoolId,
        'Content-Type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }

  try {
    const path = '/settings/scheduler';
    const initial = await request(a.admin, path);
    assert.equal(initial.status, 200);
    assert.deepEqual((await initial.json()).data, schedulerDefaults);

    const paused = { ...schedulerDefaults, enabled: false, notice: { enabled: true, intervalMinutes: 2 } };
    assert.equal((await request(a.admin, path, paused)).status, 200);
    assert.equal((await request(teacher, path, paused)).status, 403);
    assert.equal((await request(a.admin, path, paused, schoolB)).status, 403);
    assert.equal((await request(a.admin, path, { ...paused, fees: { enabled: true, intervalMinutes: 0 } })).status, 400);
    assert.equal((await (await request(b.admin, path)).json()).data.enabled, true);

    // School A is paused while the other school can still publish its due notice.
    await runNoticeSchedulerTick({ now });
    await runFeeSchedulerTick({ now });
    await runAcademicRolloverTick({ now });
    assert.equal(FallbackDb.findById('notices', noticeA._id).status, 'scheduled');
    assert.equal(FallbackDb.findById('notices', noticeB._id).status, 'published');
    assert.equal(FallbackDb.findById('feeInvoices', invoice._id).lastReminderDay, undefined);
    assert.equal(FallbackDb.find('academicSessions').filter((row) => row.schoolId === schoolA).length, 1);

    const board = await request(a.admin, '/notices?view=board');
    assert.equal(board.status, 200);
    assert.ok(!(await board.json()).notices.some((row) => row.id === noticeA._id));
    assert.equal(FallbackDb.findById('notices', noticeA._id).status, 'scheduled');

    // Resume only notice publishing, and verify the configured interval is respected.
    const resumed = {
      ...paused, enabled: true,
      fees: { enabled: false, intervalMinutes: 0.5 },
      rollover: { enabled: false, intervalMinutes: 1 },
    };
    assert.equal((await request(a.admin, path, resumed)).status, 200);
    await runNoticeSchedulerTick({ now });
    assert.equal(FallbackDb.findById('notices', noticeA._id).status, 'published');
    const nextNotice = seedNotice(schoolA, a.session._id);
    await runNoticeSchedulerTick({ now: new Date(now.getTime() + 60_000) });
    assert.equal(FallbackDb.findById('notices', nextNotice._id).status, 'scheduled');
    await runNoticeSchedulerTick({ now: new Date(now.getTime() + 120_000) });
    assert.equal(FallbackDb.findById('notices', nextNotice._id).status, 'published');

    const changedInterval = { ...resumed, notice: { enabled: true, intervalMinutes: 0.5 } };
    assert.equal((await request(a.admin, path, changedInterval)).status, 200);
    const thirdNotice = seedNotice(schoolA, a.session._id);
    await runNoticeSchedulerTick({ now: new Date(now.getTime() + 150_000) });
    assert.equal(FallbackDb.findById('notices', thirdNotice._id).status, 'published');

    await runFeeSchedulerTick({ now });
    assert.equal(FallbackDb.findById('feeInvoices', invoice._id).lastReminderDay, undefined);
    await runAcademicRolloverTick({ now });
    assert.equal(FallbackDb.find('academicSessions').filter((row) => row.schoolId === schoolA).length, 1);
    assert.equal((await request(a.admin, path, { ...changedInterval, rollover: { enabled: true, intervalMinutes: 1 } })).status, 200);
    await runAcademicRolloverTick({ now });
    assert.equal(FallbackDb.find('academicSessions').filter((row) => row.schoolId === schoolA).length, 2);

    // Enable fees and confirm that repeated checks send one reminder per invoice and day.
    assert.equal((await request(a.admin, path, {
      ...changedInterval, rollover: { enabled: true, intervalMinutes: 1 }, fees: { enabled: true, intervalMinutes: 0.5 },
    })).status, 200);
    await runFeeSchedulerTick({ now });
    await runFeeSchedulerTick({ now: new Date(now.getTime() + 30_000) });
    assert.equal(FallbackDb.findById('feeInvoices', invoice._id).lastReminderDay, now.toISOString().slice(0, 10));
    assert.equal(FallbackDb.find('notifications').filter((row) => row.entityId === invoice._id).length, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
} finally {
  Object.assign(fs, originalFs);
}
