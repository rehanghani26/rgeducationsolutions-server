import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import nodemailer from 'nodemailer';

test('school email settings, previews, tests and real notification rules', async t => {
  const originalPath = fileURLToPath(new URL('../uploads/fallback_db.json', import.meta.url));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rges-email-test-'));
  const redirect = file => typeof file === 'string' && file.startsWith(originalPath)
    ? path.join(directory, path.basename(file)) : file;
  for (const method of ['existsSync', 'readFileSync', 'writeFileSync', 'renameSync']) {
    const original = fs[method];
    t.mock.method(fs, method, (file, ...args) => original(redirect(file),
      ...(method === 'renameSync' ? args.map(redirect) : args)));
  }
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const messages = [];
  t.mock.method(nodemailer, 'createTransport', () => ({
    async sendMail(mail) { messages.push(mail); return { messageId: 'test-message' }; },
  }));
  Object.assign(process.env, {
    SES_SMTP_HOST: 'localhost', SES_SMTP_USER: 'test', SES_SMTP_PASS: 'test',
    EMAIL_FROM: 'sender@example.invalid', JWT_SECRET: 'isolated-email-test-secret',
  });
  const { default: routes } = await import('../routes/erpRoutes.js');
  const { FallbackDb } = await import('../services/dbFallback.js');
  const { generateTokens } = await import('../middleware/auth.js');
  const { dispatchNotification } = await import('../services/notificationService.js');
  function user(schoolId, role) {
    FallbackDb.create('schools', { _id: schoolId, schoolId, schoolName: schoolId, status: 'active', createdAt: new Date() });
    return generateTokens(FallbackDb.create('users', { schoolId, role, name: role })).accessToken;
  }
  const first = user('EMAIL-A', 'school-admin');
  const second = user('EMAIL-B', 'school-admin');
  const teacher = user('EMAIL-C', 'teacher');
  const app = express();
  app.use(express.json());
  app.use('/erp', routes);
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  async function request(token, method, suffix = '', body, expected = 200) {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/erp/settings/email' + suffix, {
      method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    assert.equal(res.status, expected, json.message);
    return json.data;
  }
  await request(teacher, 'GET', '', undefined, 403);
  const { configuration } = await request(first, 'GET');
  configuration.template.heading = 'Hello <school> {{title}}';
  configuration.disabledEvents = ['attendance.student.late'];
  const payload = { configuration, event: 'attendance.student.late', recipient: 'tester@example.invalid' };
  const preview = await request(first, 'POST', '/preview', payload);
  assert.match(preview.subject, /EMAIL-A/);
  assert.match(preview.html, /Hello &lt;school&gt; Student late/);
  assert.equal(messages.length, 0);
  await request(first, 'POST', '/test', payload);
  assert.equal(messages[0].html, preview.html);
  await request(first, 'POST', '/test', { ...payload, recipient: 'invalid' }, 400);
  await request(first, 'PUT', '', configuration);
  await request(first, 'PUT', '', configuration, 409);
  assert.deepEqual((await request(first, 'GET')).configuration.disabledEvents, configuration.disabledEvents);
  assert.deepEqual((await request(second, 'GET')).configuration.disabledEvents, ['exams.scheduled', 'exams.results_published']);

  async function publish(eventKey) {
    const result = await dispatchNotification({
      schoolId: 'EMAIL-A', module: 'attendance', eventKey, title: 'Attendance', message: 'Sample',
      recipients: [{ email: payload.recipient }], channelsOverride: { email: true, inApp: false, push: false, sms: false },
    });
    return result.deliveryPromise;
  }
  assert.equal((await publish('attendance.student.late')).email.sent, 0);
  assert.equal((await publish('attendance.student.absent')).email.sent, 1);
  assert.equal(messages.length, 2);
  assert.match(messages[1].html, /Hello &lt;school&gt; Attendance/);

  const library = await request(first, 'GET');
  assert.equal(library.types.length, 11);
  for (const type of library.types) {
    assert.equal(new Set(type.presets.map(p => p.name)).size, 5);
    for (const preset of type.presets) {
      const config = { ...library.configuration, byType: { [type.id]: { active: preset.id, edits: {} } } };
      const preview = await request(first, 'POST', '/preview', { type: type.id, configuration: config });
      assert.ok(preview.html.includes('EMAIL-A'));
      assert.doesNotMatch(preview.html + preview.subject, /\{\{\w+\}\}/);
    }
  }
  const verification = library.types.find(type => type.id === 'verification').presets[1];
  const fields = { ...verification, body: 'Hello {{name}}, enter {{otp}} to sign in to {{school}}.' };
  const next = { ...library.configuration, byType: {
    verification: { active: verification.id, edits: { [verification.id]: fields } },
    custom: { active: '2', edits: {} },
  } };
  await request(first, 'PUT', '', next);
  await request(first, 'POST', '/preview', { type: 'verification', configuration: {
    ...next, byType: { verification: { active: '2', edits: { '2': { ...fields, body: 'No code' } } } },
  } }, 400);
  const { sendStudentOtpEmail } = await import('../services/emailService.js');
  await sendStudentOtpEmail({ to: 'student@example.invalid', schoolId: 'EMAIL-A', name: 'Alex <A>', otp: '784521' });
  const verificationMail = messages.at(-1);
  assert.match(verificationMail.html, /Alex &lt;A&gt;/);
  assert.match(verificationMail.text, /enter 784521/);
  assert.doesNotMatch(verificationMail.subject, /784521/);
  assert.equal(JSON.stringify(FallbackDb.find('schoolEmails')).includes('784521'), false);

  const add = (table, data) => FallbackDb.create(table, { schoolId: 'EMAIL-A', ...data });
  const staff = add('users', { name: 'Ada', role: 'teacher', email: 'ada@example.invalid' });
  const pupil = add('students', { name: 'Aarav', email: 'student@example.invalid', class: 'CLASS_5', section: 'SECTION_A' });
  add('teachers', { name: 'Ada', user: staff._id, email: staff.email });
  add('students', { name: 'On hold', email: 'hold@example.invalid', status: 'hold' });
  add('students', { name: 'Cross school', email: 'cross@example.invalid', schoolId: 'EMAIL-B' });
  const muted = add('users', { name: 'Muted', role: 'teacher', email: 'muted@example.invalid' });
  add('notificationPreferences', { userId: muted._id, channels: { email: false } });
  const directoryRows = await request(first, 'GET', '/recipients?type=custom');
  assert.deepEqual(new Set(directoryRows.map(row => row.email)), new Set([staff.email, pupil.email]));
  const mailing = { type: 'custom', title: 'Open house', message: 'See you <Friday>.', group: 'everyone' };
  await request(teacher, 'POST', '/mailings', mailing, 403);
  await request(first, 'POST', '/mailings', { ...mailing, group: 'selected', ids: ['students/foreign'] }, 400);
  for (const group of ['students', 'teachers', 'users', 'selected']) {
    const draft = await request(first, 'POST', '/mailings', { ...mailing, group, ids: ['students/' + pupil._id] });
    assert.equal(draft.total, 1);
  }
  const reviewed = await request(first, 'POST', '/mailings', mailing);
  assert.equal(reviewed.total, 2);
  assert.match(reviewed.html, /See you &lt;Friday&gt;/);
  const batch = '/mailings/' + reviewed.id + '/send';
  await request(second, 'POST', batch, { offset: 0 }, 404);
  const before = messages.length;
  const completed = await request(first, 'POST', batch, { offset: 0 });
  assert.equal(completed.accepted, 2);
  await request(first, 'POST', batch, { offset: 0 });
  assert.equal(messages.length - before, 2);
  assert.deepEqual(new Set(messages.slice(before).map(mail => mail.to)), new Set([staff.email, pupil.email]));
  assert.match(messages.findLast(mail => mail.to === pupil.email).text, /Hello Aarav/);

  const { notifyAcademicEmail } = await import('../services/notifications/academicEmail.js');
  const req = { user: { schoolId: 'EMAIL-A' } };
  add('students', { name: 'Other class', email: 'other@example.invalid', class: 'CLASS_6', section: 'SECTION_A' });
  const exam = { name: 'Term examination', classTargets: [{ className: 'Class 5', sectionName: 'A' }] };
  const mark = messages.length;
  await notifyAcademicEmail(req, { exam });
  await notifyAcademicEmail(req, { publishedIds: [pupil._id], className: 'Class 5' });
  assert.deepEqual(messages.slice(mark).map(mail => mail.to), [pupil.email, pupil.email]);
  const current = (await request(first, 'GET')).configuration;
  await request(first, 'PUT', '', { ...current, disabledEvents: ['exams.scheduled', 'exams.results_published'] });
  await notifyAcademicEmail(req, { exam });
  assert.equal(messages.length, mark + 2);
});
