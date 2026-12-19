import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import express from 'express';
import mongoose from 'mongoose';
import { trackSchoolEmail, emailPeriods } from '../services/schoolEmailService.js';
import { resolveModuleKey } from '../services/emailMonitoringService.js';
import adminRoutes from '../routes/adminRoutes.js';
import School from '../models/School.js';
import SchoolEmail from '../models/SchoolEmail.js';
import RGESAdmin from '../models/RGESAdmin.js';
import { generateTokens } from '../middleware/auth.js';

test('email quota periods roll over at midnight in India', () => {
  assert.deepEqual(emailPeriods(new Date('2026-12-31T18:30:00Z')), { day: '2027-01-01', month: '2027-01' });
});

test('resolveModuleKey maps mailing and scheduled event keys accurately', () => {
  assert.equal(resolveModuleKey({ event: 'mailing.feeReminder' }), 'feeReminder');
  assert.equal(resolveModuleKey({ event: 'fees.due_reminder' }), 'feeReminder');
  assert.equal(resolveModuleKey({ event: 'student.verification_otp' }), 'verification');
  assert.equal(resolveModuleKey({ event: 'exams.results_published' }), 'results');
});

// Set RGES_TEST_MONGOD to a mongod executable. This suite starts its own empty
// database on loopback and never uses the application's database or SMTP server.
test('platform email controls, school isolation and atomic concurrent admission', { skip: !process.env.RGES_TEST_MONGOD }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rges-mail-db-'));
  const portProbe = net.createServer().listen(0, '127.0.0.1');
  await once(portProbe, 'listening');
  const port = portProbe.address().port;
  await new Promise(resolve => portProbe.close(resolve));
  const db = spawn(process.env.RGES_TEST_MONGOD, ['--dbpath', dir, '--port', String(port), '--bind_ip', '127.0.0.1',
    '--logpath', path.join(dir, 'mongo.log'), '--wiredTigerCacheSizeGB', '0.25'], { windowsHide: true, stdio: 'ignore' });
  t.after(async () => {
    mongoose.connection.removeAllListeners('disconnected');
    await mongoose.disconnect();
    if (db.exitCode == null && db.signalCode == null) {
      const stopped = once(db, 'exit');
      db.kill();
      await stopped;
    }
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  process.env.JWT_SECRET = 'isolated-email-integration-test';
  await mongoose.connect('mongodb://127.0.0.1:' + port + '/email_test', { serverSelectionTimeoutMS: 20000 });
  await Promise.all([School.init(), SchoolEmail.init(), RGESAdmin.init()]);
  for (const schoolId of ['MAIL-A', 'MAIL-B']) {
    await School.create({ _id: schoolId, schoolId, schoolCode: schoolId, schoolName: schoolId, contactEmail: 'example@example.invalid' });
  }
  async function createAdmin(role) {
    const user = await RGESAdmin.create({ name: role, role, email: role + '@example.invalid', password: 'local-test' });
    return generateTokens(user).accessToken;
  }
  const operator = await createAdmin('admin-operator');
  const support = await createAdmin('support');
  const schoolToken = generateTokens({ _id: new mongoose.Types.ObjectId(), role: 'school-admin', schoolId: 'MAIL-A' }).accessToken;
  const api = express().use(express.json()).use('/admin', adminRoutes).listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(() => { api.closeAllConnections(); api.close(); });
  async function request(route, token = operator, body, expected = 200) {
    const response = await fetch('http://127.0.0.1:' + api.address().port + '/admin/' + route, {
      method: body ? 'PATCH' : 'GET', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result.data;
  }
  const route = 'schools/MAIL-A/email';
  const policy = { enabled: true, dailyLimit: 3, monthlyLimit: null, revision: 0, reason: 'Initial quota' };
  await request('operations/email', schoolToken, undefined, 401);
  await request(route, support, policy, 403);
  await request(route, operator, { ...policy, monthlyLimit: -1 }, 400);
  await request(route, operator, policy);
  await request(route, operator, policy, 409);
  const submit = async () => ({ messageId: 'example-id', accepted: ['test@example.invalid'] });
  const send = (schoolId = 'MAIL-A', action = submit, extra = {}) => trackSchoolEmail({
    schoolId, event: 'attendance.test', sender: 'erp@example.invalid', subject: 'Fixture test',
    to: 'test@example.invalid', ...extra,
  }, action);
  const results = await Promise.allSettled(Array.from({ length: 9 }, () => send()));
  assert.equal(results.filter(row => row.status === 'fulfilled').length, 3);
  assert.equal(results.filter(row => row.reason?.statusCode === 429).length, 6);
  const { school, messages } = await request(route, support);
  assert.equal(school.usage.accepted, 3);
  assert.equal(school.daily, 3);
  assert.equal(school.usage.blocked, 6);
  assert.equal(messages.length, 9);
  await request(route, operator, { ...policy, enabled: false, revision: 1 });
  await assert.rejects(send(), { statusCode: 403 });
  await request(route, operator, { ...policy, dailyLimit: null, monthlyLimit: 3, revision: 2 });
  await assert.rejects(send(), { statusCode: 429 });
  await request(route, operator, { ...policy, dailyLimit: 0, monthlyLimit: null, revision: 3 });
  await assert.rejects(send(), { statusCode: 429 });

  await send('MAIL-B', submit, { subject: '123456', sensitiveSubject: true, event: 'student.verification_otp' });
  await assert.rejects(send('MAIL-B', async () => { throw Object.assign(new Error('test'), { code: 'EAUTH' }); }));
  await send('MAIL-B', async () => ({ accepted: ['a@example.invalid'], rejected: ['b@example.invalid'] }), {
    to: ['a@example.invalid', 'b@example.invalid'],
  });
  const other = await request('schools/MAIL-B/email');
  assert.equal(other.school.usage.accepted, 2);
  assert.equal(other.school.usage.failed, 2);
  assert.equal(other.school.daily, 4);
  assert.equal(JSON.stringify(other).includes('123456'), false);
  assert.equal((await request('schools/MAIL-B/email?status=partial&search=b%40example.invalid')).total, 1);
  await School.updateOne({ _id: 'MAIL-B' }, { $set: { status: 'suspended' } });
  await assert.rejects(send('MAIL-B'), { statusCode: 403 });
  await request('schools/MAIL-B/email?from=2026-02-31', operator, undefined, 400);
  assert.equal((await request('operations/email?search=MAIL-B')).schools.length, 1);
});
