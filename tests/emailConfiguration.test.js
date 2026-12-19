import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import nodemailer from 'nodemailer';

test('school email settings, 10 layouts, HTML editor, school logo, and monitoring timeline', async (t) => {
  const originalPath = fileURLToPath(new URL('../uploads/fallback_db.json', import.meta.url));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rges-email-test-'));
  const redirect = (file) =>
    typeof file === 'string' && file.startsWith(originalPath)
      ? path.join(directory, path.basename(file))
      : file;
  for (const method of ['existsSync', 'readFileSync', 'writeFileSync', 'renameSync']) {
    const original = fs[method];
    t.mock.method(fs, method, (file, ...args) =>
      original(redirect(file), ...(method === 'renameSync' ? args.map(redirect) : args))
    );
  }
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const messages = [];
  t.mock.method(nodemailer, 'createTransport', () => ({
    async sendMail(mail) {
      messages.push(mail);
      return { messageId: 'test-message-' + messages.length, accepted: [mail.to] };
    },
  }));
  Object.assign(process.env, {
    SES_SMTP_HOST: 'localhost',
    SES_SMTP_USER: 'test',
    SES_SMTP_PASS: 'test',
    EMAIL_FROM: 'sender@example.invalid',
    JWT_SECRET: 'isolated-email-test-secret',
  });
  const { default: routes } = await import('../routes/erpRoutes.js');
  const { FallbackDb } = await import('../services/dbFallback.js');
  const { generateTokens } = await import('../middleware/auth.js');
  const { dispatchNotification } = await import('../services/notificationService.js');

  // Tiny 1x1 PNG data URI as school logo for testing logo inclusion in preview + CID SMTP attachment
  const tinyPngLogo =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

  function user(schoolId, role, name = role) {
    FallbackDb.create('schools', {
      _id: schoolId,
      schoolId,
      schoolName: schoolId,
      schoolLogo: tinyPngLogo,
      status: 'active',
      createdAt: new Date(),
    });
    return generateTokens(
      FallbackDb.create('users', {
        schoolId,
        role,
        name,
        email: `${role}-${schoolId.toLowerCase()}@example.invalid`,
        isEmailVerified: true,
      })
    ).accessToken;
  }
  const first = user('EMAIL-A', 'school-admin', 'Principal Meera');
  const second = user('EMAIL-B', 'school-admin', 'Principal Kabir');
  const teacher = user('EMAIL-C', 'teacher');
  const app = express();
  app.use(express.json());
  app.use('/erp', routes);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  async function request(token, method, suffix = '', body, expected = 200) {
    const res = await fetch(
      'http://127.0.0.1:' + server.address().port + '/erp/settings/email' + suffix,
      {
        method,
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }
    );
    const json = await res.json();
    assert.equal(res.status, expected, json.message);
    return json.data;
  }

  await request(teacher, 'GET', '', undefined, 403);
  const initialData = await request(first, 'GET');
  assert.equal(initialData.layouts.length, 10);
  assert.equal(initialData.hasSchoolLogo, true);

  const { configuration } = initialData;
  configuration.template.heading = 'Hello <school> {{title}}';
  configuration.disabledEvents = ['attendance.student.late'];
  const adminEmail = 'school-admin-email-a@example.invalid';
  const payload = {
    configuration,
    event: 'attendance.student.late',
    recipient: adminEmail,
  };
  const preview = await request(first, 'POST', '/preview', payload);
  assert.match(preview.subject, /EMAIL-A/);
  assert.match(preview.html, /Hello &lt;school&gt; Student late/);
  assert.ok(preview.html.includes('data:image/png;base64,'));
  assert.ok(preview.defaultFullHtml.includes('{{logo}}'));
  assert.equal(messages.length, 0);

  await request(first, 'POST', '/test', { ...payload, recipient: 'unverified@example.invalid' }, 403);
  assert.equal(messages.length, 0);

  await request(first, 'POST', '/test', payload);
  assert.ok(messages[0].html.includes('cid:rges-school-logo@rges'));
  assert.equal(messages[0].attachments?.length, 1);
  await request(first, 'POST', '/test', { ...payload, recipient: 'invalid' }, 400);
  await request(first, 'PUT', '', configuration);
  await request(first, 'PUT', '', configuration, 409);
  assert.deepEqual(
    (await request(first, 'GET')).configuration.disabledEvents,
    configuration.disabledEvents
  );
  assert.deepEqual((await request(second, 'GET')).configuration.disabledEvents, [
    'exams.scheduled',
    'exams.results_published',
  ]);

  async function publish(eventKey) {
    const result = await dispatchNotification({
      schoolId: 'EMAIL-A',
      module: 'attendance',
      eventKey,
      title: 'Attendance',
      message: 'Sample',
      recipients: [{ email: payload.recipient }],
      channelsOverride: { email: true, inApp: false, push: false, sms: false },
    });
    return result.deliveryPromise;
  }
  assert.equal((await publish('attendance.student.late')).email.sent, 0);
  assert.equal((await publish('attendance.student.absent')).email.sent, 1);
  const unverifiedDispatch = await dispatchNotification({
    schoolId: 'EMAIL-A',
    module: 'attendance',
    eventKey: 'attendance.student.absent',
    title: 'Attendance',
    message: 'Unverified skipped',
    recipients: [{ email: 'unverified-recipient@example.invalid' }],
    channelsOverride: { email: true, inApp: false, push: false, sms: false },
  });
  assert.equal((await unverifiedDispatch.deliveryPromise).email.sent, 0);
  assert.equal(messages.length, 2);
  assert.match(messages[1].html, /Hello &lt;school&gt; Attendance/);

  // Verify all 11 message types have 10 unique presets and distinct HTML layouts
  const library = await request(first, 'GET');
  assert.equal(library.types.length, 11);
  const layoutOutputs = new Set();
  for (const type of library.types) {
    assert.equal(new Set(type.presets.map((p) => p.name)).size, 10);
    for (const preset of type.presets) {
      const config = {
        ...library.configuration,
        byType: { [type.id]: { active: preset.id, edits: {} } },
      };
      const itemPreview = await request(first, 'POST', '/preview', {
        type: type.id,
        configuration: config,
      });
      assert.ok(itemPreview.html.includes('EMAIL-A'));
      assert.doesNotMatch(itemPreview.html + itemPreview.subject, /\{\{\w+\}\}/);
      if (type.id === 'notices') layoutOutputs.add(itemPreview.html);
    }
  }
  assert.equal(layoutOutputs.size, 10);

  // Verify HTML Template Editor (both 'body' and 'full' HTML modes + XSS sanitization)
  const customType = library.types.find((type) => type.id === 'custom');
  const htmlConfig = {
    ...library.configuration,
    branding: {
      ...library.configuration.branding,
      senderName: 'Greenwood Academy',
      replyTo: 'office@example.invalid',
      accentColor: '#1d4ed8',
      showLogo: true,
    },
    byType: {
      ...library.configuration.byType,
      custom: {
        active: '6',
        edits: {
          6: {
            ...customType.presets[5],
            layout: '6',
            htmlMode: 'full',
            htmlContent:
              '<!DOCTYPE html><html><body>{{logo}}<h1>{{heading}}</h1><script>alert(1)</script><p onclick="evil()">Hi {{name}}, {{message}}</p></body></html>',
          },
        },
      },
    },
  };
  const htmlPreview = await request(first, 'POST', '/preview', {
    type: 'custom',
    configuration: htmlConfig,
  });
  assert.doesNotMatch(htmlPreview.html, /<script|onclick/i);
  assert.match(htmlPreview.html, /Hi Aarav/);
  assert.ok(htmlPreview.html.includes('data:image/png;base64,'));

  // Verification OTP rules with HTML mode and structured mode
  const verification = library.types.find((type) => type.id === 'verification').presets[1];
  const fields = {
    ...verification,
    body: 'Hello {{name}}, enter {{otp}} to sign in to {{school}}.',
  };
  const next = {
    ...htmlConfig,
    byType: {
      ...htmlConfig.byType,
      verification: { active: verification.id, edits: { [verification.id]: fields } },
      custom: htmlConfig.byType.custom,
    },
  };
  await request(first, 'PUT', '', next);
  await request(
    first,
    'POST',
    '/preview',
    {
      type: 'verification',
      configuration: {
        ...next,
        byType: { verification: { active: '2', edits: { 2: { ...fields, body: 'No code' } } } },
      },
    },
    400
  );
  const { sendStudentOtpEmail } = await import('../services/emailService.js');
  await sendStudentOtpEmail({
    to: 'student@example.invalid',
    schoolId: 'EMAIL-A',
    name: 'Alex <A>',
    otp: '784521',
  });
  const verificationMail = messages.at(-1);
  assert.match(verificationMail.html, /Alex &lt;A&gt;/);
  assert.match(verificationMail.text, /enter 784521/);
  assert.doesNotMatch(verificationMail.subject, /784521/);
  assert.equal(verificationMail.replyTo, 'office@example.invalid');
  assert.match(verificationMail.from, /^"Greenwood Academy"/);
  assert.equal(JSON.stringify(FallbackDb.find('schoolEmails')).includes('784521'), false);

  // Bulk mailing directory + batch sending
  const add = (table, data) => FallbackDb.create(table, { schoolId: 'EMAIL-A', ...data });
  const staff = add('users', { name: 'Ada', role: 'teacher', email: 'ada@example.invalid', isEmailVerified: true });
  const pupil = add('students', {
    name: 'Aarav',
    email: 'student@example.invalid',
    isEmailVerified: true,
    class: 'CLASS_5',
    section: 'SECTION_A',
  });
  add('teachers', { name: 'Ada', user: staff._id, email: staff.email, isEmailVerified: true });
  add('students', { name: 'Unverified Student', email: 'unverified-student@example.invalid', isEmailVerified: false });
  add('teachers', { name: 'Unverified Teacher', email: 'unverified-teacher@example.invalid', isEmailVerified: false });
  add('users', { name: 'Unverified Staff', role: 'accountant', email: 'unverified-staff@example.invalid', isEmailVerified: false });
  add('students', { name: 'On hold', email: 'hold@example.invalid', status: 'hold', isEmailVerified: true });
  add('students', { name: 'Cross school', email: 'cross@example.invalid', schoolId: 'EMAIL-B', isEmailVerified: true });
  const muted = add('users', { name: 'Muted', role: 'teacher', email: 'muted@example.invalid', isEmailVerified: true });
  add('notificationPreferences', { userId: muted._id, channels: { email: false } });
  const directoryRows = await request(first, 'GET', '/recipients?type=custom');
  assert.deepEqual(
    new Set(directoryRows.map((row) => row.email)),
    new Set([staff.email, pupil.email, adminEmail])
  );
  const mailing = { type: 'custom', title: 'Open house', message: 'See you <Friday>.', group: 'everyone' };
  await request(teacher, 'POST', '/mailings', mailing, 403);
  await request(first, 'POST', '/mailings', { ...mailing, group: 'selected', ids: ['students/foreign'] }, 400);
  for (const [group, expectedTotal] of [['students', 1], ['teachers', 1], ['users', 2], ['selected', 1]]) {
    const draft = await request(first, 'POST', '/mailings', {
      ...mailing,
      group,
      ids: ['students/' + pupil._id],
    });
    assert.equal(draft.total, expectedTotal);
  }
  const reviewed = await request(first, 'POST', '/mailings', mailing);
  assert.equal(reviewed.total, 3);
  assert.match(reviewed.html, /See you &lt;Friday&gt;/);
  const batch = '/mailings/' + reviewed.id + '/send';
  await request(second, 'POST', batch, { offset: 0 }, 404);
  const before = messages.length;
  const completed = await request(first, 'POST', batch, { offset: 0 });
  assert.equal(completed.accepted, 3);
  await request(first, 'POST', batch, { offset: 0 });
  assert.equal(messages.length - before, 3);
  assert.deepEqual(
    new Set(messages.slice(before).map((mail) => mail.to)),
    new Set([staff.email, pupil.email, adminEmail])
  );

  // Academic exam & result notifications
  const { notifyAcademicEmail } = await import('../services/notifications/academicEmail.js');
  const req = { user: { schoolId: 'EMAIL-A', name: 'Exam Cell', role: 'school-admin' } };
  add('students', {
    name: 'Other class',
    email: 'other@example.invalid',
    class: 'CLASS_6',
    section: 'SECTION_A',
  });
  const exam = {
    name: 'Term examination',
    classTargets: [{ className: 'Class 5', sectionName: 'A' }],
  };
  const mark = messages.length;
  await notifyAcademicEmail(req, { exam });
  await notifyAcademicEmail(req, { publishedIds: [pupil._id], className: 'Class 5' });
  assert.deepEqual(messages.slice(mark).map((mail) => mail.to), [pupil.email, pupil.email]);

  // Verify School Monitoring & Timeline endpoint captures Who, Where, When, Which email
  const monitoring = await request(first, 'GET', '/monitoring');
  assert.ok(monitoring.school.usage.accepted >= 6);
  assert.ok(monitoring.byModule.length >= 3);
  assert.ok(monitoring.bySource.some((s) => s.key === 'mailing'));
  assert.ok(monitoring.byActor.some((a) => a.name === 'Principal Meera'));
  assert.ok(monitoring.dailyTrend.length === 14);
  assert.ok(monitoring.messages.some((m) => m.source === 'mailing' && m.actor?.name === 'Principal Meera'));
  assert.ok(monitoring.messages.some((m) => m.module === 'exams' && m.actor?.name === 'Exam Cell'));

  // Cross-school monitoring isolation: EMAIL-B should see 0 emails from EMAIL-A
  const secondMonitoring = await request(second, 'GET', '/monitoring');
  assert.equal(secondMonitoring.total, 0);

  const current = (await request(first, 'GET')).configuration;
  await request(first, 'PUT', '', {
    ...current,
    disabledEvents: ['exams.scheduled', 'exams.results_published'],
  });
  await notifyAcademicEmail(req, { exam });
  assert.equal(messages.length, mark + 2);

  // Per-module enable/disable toggle blocks ONLY that module while leaving other modules active
  const modOff = await request(first, 'PATCH', '/toggle', { moduleId: 'attendance', enabled: false });
  assert.ok(modOff.configuration.disabledModules.includes('attendance'));
  await request(first, 'POST', '/test', payload, 403);
  assert.equal((await publish('attendance.student.absent')).email.sent, 0);
  const noticeDispatch = await dispatchNotification({
    schoolId: 'EMAIL-A',
    module: 'notices',
    eventKey: 'notices.published',
    title: 'Notice Active',
    message: 'Allowed while attendance disabled',
    recipients: [{ email: adminEmail }],
    channelsOverride: { email: true, inApp: false, push: false, sms: false },
  });
  assert.equal((await noticeDispatch.deliveryPromise).email.sent, 1);
  await request(first, 'PATCH', '/toggle', { moduleId: 'attendance', enabled: true });

  // Global Enable/Disable Email master toggle blocks ALL sending (including OTP & test emails) until enabled
  const offState = await request(first, 'PATCH', '/toggle', { emailEnabled: false });
  assert.equal(offState.emailEnabled, false);
  await request(first, 'POST', '/test', payload, 403);
  assert.equal((await publish('attendance.student.absent')).email.sent, 0);
  await assert.rejects(
    () => sendStudentOtpEmail({ to: 'student@example.invalid', schoolId: 'EMAIL-A', name: 'Blocked', otp: '112233' }),
    (err) => err.statusCode === 403
  );
  const onState = await request(first, 'PATCH', '/toggle', { emailEnabled: true });
  assert.equal(onState.emailEnabled, true);
  assert.equal((await publish('attendance.student.absent')).email.sent, 1);

  // Overall limit quota enforcement + exposure in GET /settings/email & monitoring
  const schoolRow = FallbackDb.findOne('schools', { schoolId: 'EMAIL-A' });
  const currentOverall = schoolRow.emailMeter?.overall || 0;
  schoolRow.emailPolicy = { enabled: true, dailyLimit: null, monthlyLimit: null, overallLimit: currentOverall + 1, revision: 1 };
  const studioRead = await request(first, 'GET');
  assert.equal(studioRead.platformPolicy.overallLimit, currentOverall + 1);
  assert.equal(studioRead.quota.overall, currentOverall);
  await request(first, 'POST', '/test', payload, 200);
  await request(first, 'POST', '/test', payload, 429);
});
