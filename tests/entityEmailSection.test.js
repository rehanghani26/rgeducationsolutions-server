import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import nodemailer from 'nodemailer';

test('student, teacher, and user email section: direct send, timeline filters, service toggle & RBAC', async (t) => {
  const originalPath = fileURLToPath(new URL('../uploads/fallback_db.json', import.meta.url));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rges-entity-email-test-'));
  const redirect = (file) =>
    typeof file === 'string' && file.startsWith(originalPath)
      ? path.join(directory, path.basename(file))
      : file;
  for (const method of ['existsSync', 'readFileSync', 'writeFileSync', 'renameSync', 'unlinkSync']) {
    const original = fs[method];
    t.mock.method(fs, method, (file, ...args) =>
      original(redirect(file), ...(method === 'renameSync' ? args.map(redirect) : args))
    );
  }
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const sentMessages = [];
  t.mock.method(nodemailer, 'createTransport', () => ({
    async sendMail(mail) {
      sentMessages.push(mail);
      return {
        messageId: `<entity-${sentMessages.length}@test.invalid>`,
        accepted: Array.isArray(mail.to)
          ? mail.to
          : String(mail.to)
              .split(',')
              .map((s) => s.trim()),
        rejected: [],
      };
    },
  }));

  delete process.env.MONGODB_URI;
  Object.assign(process.env, {
    EMAIL_FROM: 'noreply@rgeducationsolutions.in',
    SES_SMTP_HOST: 'email-smtp.test.invalid',
    SES_SMTP_USER: 'test-user',
    SES_SMTP_PASS: 'test-pass',
    JWT_SECRET: 'isolated-entity-email-secret',
  });

  const { FallbackDb } = await import('../services/dbFallback.js');
  const { generateTokens } = await import('../middleware/auth.js');
  const { tenantMiddleware } = await import('../middleware/tenant.js');
  const { errorHandler } = await import('../middleware/errorHandler.js');
  const studentRoutes = (await import('../routes/studentRoutes.js')).default;
  const teacherRoutes = (await import('../routes/teacherRoutes.js')).default;
  const userRoutes = (await import('../routes/userRoutes.js')).default;
  const { dispatchNotification } = await import('../services/notificationService.js');
  const { schoolDirectory } = await import('../services/notifications/schoolMailing.js');
  const { processSchoolBirthdays } = await import('../services/birthdaySchedulerService.js');
  const { getSchoolTodayKey } = await import('../services/birthdayService.js');
  const { sendEmail } = await import('../services/emailService.js');

  const todayKey = getSchoolTodayKey(new Date(), 'Asia/Kolkata');
  const todayMonthDay = todayKey.slice(5);

  const SCHOOL_A = 'ENTITY_EMAIL_A';
  const SCHOOL_B = 'ENTITY_EMAIL_B';

  FallbackDb.create('schools', {
    _id: SCHOOL_A,
    schoolId: SCHOOL_A,
    schoolName: 'Horizon Model School',
    schoolCode: SCHOOL_A,
    status: 'active',
  });
  FallbackDb.create('schools', {
    _id: SCHOOL_B,
    schoolId: SCHOOL_B,
    schoolName: 'Cedar Valley School',
    schoolCode: SCHOOL_B,
    status: 'active',
  });

  const adminA = FallbackDb.create('users', {
    schoolId: SCHOOL_A,
    role: 'school-admin',
    name: 'Neha Admin',
    username: 'neha-admin',
    email: 'neha.admin@example.invalid',
    isEmailVerified: true,
    isActive: true,
  });

  const adminB = FallbackDb.create('users', {
    schoolId: SCHOOL_B,
    role: 'school-admin',
    name: 'Other School Admin',
    username: 'other-admin',
    email: 'other.admin@example.invalid',
    isEmailVerified: true,
    isActive: true,
  });

  const accountantA = FallbackDb.create('users', {
    schoolId: SCHOOL_A,
    role: 'accountant',
    name: 'Vikram Accountant',
    username: 'vikram-acc',
    email: 'vikram.acc@example.invalid',
    isEmailVerified: true,
    isActive: true,
    designation: 'Senior Accountant',
  });

  const teacherUserA = FallbackDb.create('users', {
    schoolId: SCHOOL_A,
    role: 'teacher',
    name: 'Priya Sharma',
    username: 'priya-sharma',
    email: 'priya.teacher@example.invalid',
    isEmailVerified: true,
    isActive: true,
    employeeId: 'EMP-101',
    dob: `1992-${todayMonthDay}`,
  });

  const teacherA = FallbackDb.create('teachers', {
    schoolId: SCHOOL_A,
    user: teacherUserA._id,
    firstName: 'Priya',
    lastName: 'Sharma',
    name: 'Priya Sharma',
    employeeId: 'EMP-101',
    email: 'priya.teacher@example.invalid',
    isEmailVerified: true,
    status: 'active',
    role: 'teacher',
    designation: 'Senior Mathematics Teacher',
    dob: `1992-${todayMonthDay}`,
  });

  // Link teacher profileId on teacherUserA
  FallbackDb.update('users', teacherUserA._id, { profileId: teacherA._id });

  const studentUserA = FallbackDb.create('users', {
    schoolId: SCHOOL_A,
    role: 'student',
    name: 'Kabir Student',
    username: 'kabir-01',
    email: 'kabir.student@example.invalid',
    isEmailVerified: true,
    isActive: true,
  });

  const studentVerified = FallbackDb.create('students', {
    schoolId: SCHOOL_A,
    user: studentUserA._id,
    name: 'Kabir Student',
    admissionNumber: 'ADM-001',
    class: '8',
    section: 'A',
    email: 'kabir.student@example.invalid',
    isEmailVerified: true,
    status: 'active',
    dob: `2012-${todayMonthDay}`,
  });

  const studentUnverified = FallbackDb.create('students', {
    schoolId: SCHOOL_A,
    name: 'Zoya Unverified',
    admissionNumber: 'ADM-002',
    class: '8',
    section: 'B',
    email: 'zoya.unverified@example.invalid',
    isEmailVerified: false,
    status: 'active',
  });

  const studentSiblingSameSchool = FallbackDb.create('students', {
    schoolId: SCHOOL_A,
    name: 'Riya Peer',
    admissionNumber: 'ADM-003',
    class: '8',
    section: 'A',
    email: 'riya.peer@example.invalid',
    isEmailVerified: true,
    status: 'active',
    dob: `2012-${todayMonthDay}`,
  });

  const studentSchoolB = FallbackDb.create('students', {
    schoolId: SCHOOL_B,
    name: 'External Student',
    admissionNumber: 'ADM-901',
    email: 'ext.student@example.invalid',
    isEmailVerified: true,
    status: 'active',
  });

  const app = express();
  app.use(express.json());
  app.use(tenantMiddleware);
  app.use('/api/v1/students', studentRoutes);
  app.use('/api/v1/teachers', teacherRoutes);
  app.use('/api/v1/users', userRoutes);
  app.use(errorHandler);

  const server = app.listen(0);
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;

  const tokenOf = (userDoc) => generateTokens(userDoc).accessToken;

  const adminToken = tokenOf(adminA);
  const adminBToken = tokenOf(adminB);
  const teacherToken = tokenOf(teacherUserA);
  const studentToken = tokenOf({ ...studentVerified, role: 'student' });

  const callJson = async (urlPath, { method = 'GET', token = adminToken, body } = {}) => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, json };
  };

  // 1. Direct email send for Student, Teacher, and User (including Personal Message default subject/greeting)
  const directStudent = await callJson(`/students/${studentVerified._id}/emails/send`, {
    method: 'POST',
    body: {
      type: 'custom',
      subject: 'PTM Invitation for Kabir',
      message: 'Dear Kabir, please attend Saturday PTM at 10 AM.',
    },
  });
  assert.equal(directStudent.status, 200);
  assert.equal(directStudent.json.data.sent, true);
  assert.equal(sentMessages.at(-1).to, 'kabir.student@example.invalid');
  assert.match(sentMessages.at(-1).from, /^"Horizon Model School · RG Education Solutions"/);
  assert.match(sentMessages.at(-1).subject, /PTM Invitation for Kabir/);
  assert.doesNotMatch(sentMessages.at(-1).subject, /[{}]/);
  assert.match(sentMessages.at(-1).html, /Horizon Model School/);
  assert.match(sentMessages.at(-1).html, /Class 8 · Section A · Adm\. ADM-001/);

  // Personal Message with blank subject must interpolate cleanly (no {{school}} or {Personal Message})
  const directStudentDefaultSubject = await callJson(`/students/${studentVerified._id}/emails/send`, {
    method: 'POST',
    body: {
      type: 'custom',
      subject: '',
      message: 'We can meet you in school today.',
    },
  });
  assert.equal(directStudentDefaultSubject.status, 200);
  assert.doesNotMatch(sentMessages.at(-1).subject, /[{}]/);
  assert.match(sentMessages.at(-1).subject, /Personal Message/);
  assert.match(sentMessages.at(-1).subject, /Horizon Model School/);
  assert.match(sentMessages.at(-1).html, /Dear Kabir Student,/);
  assert.match(sentMessages.at(-1).html, /Warm regards,/);

  const directTeacher = await callJson(`/teachers/${teacherA._id}/emails/send`, {
    method: 'POST',
    body: {
      type: 'notices',
      subject: 'Staff Briefing Notice',
      message: 'All mathematics faculty meet in Room 102.',
    },
  });
  assert.equal(directTeacher.status, 200);
  assert.equal(sentMessages.at(-1).to, 'priya.teacher@example.invalid');

  const directUser = await callJson(`/users/${accountantA._id}/emails/send`, {
    method: 'POST',
    body: {
      type: 'feeReminder',
      subject: 'Monthly Audit Preparation',
      message: 'Please prepare quarterly ledger reconciliation.',
    },
  });
  assert.equal(directUser.status, 200);
  assert.equal(sentMessages.at(-1).to, 'vikram.acc@example.invalid');

  // Validation and unverified guards
  const unverifiedRes = await callJson(`/students/${studentUnverified._id}/emails/send`, {
    method: 'POST',
    body: { type: 'custom', subject: 'Hi', message: 'Check verify guard' },
  });
  assert.equal(unverifiedRes.status, 403);

  const multilineRes = await callJson(`/students/${studentVerified._id}/emails/send`, {
    method: 'POST',
    body: { type: 'custom', subject: 'Bad\nHeader', message: 'Nope' },
  });
  assert.equal(multilineRes.status, 400);

  const emptyBodyRes = await callJson(`/students/${studentVerified._id}/emails/send`, {
    method: 'POST',
    body: { type: 'custom', subject: 'Valid Subject', message: '   ' },
  });
  assert.equal(emptyBodyRes.status, 400);

  // 2. Seed diverse email history types for Kabir and verify full timeline + filters + isolation
  FallbackDb.create('schoolEmails', {
    schoolId: SCHOOL_A,
    createdAt: new Date(Date.now() - 3600_000).toISOString(),
    event: 'attendance.student.absent',
    module: 'attendance',
    source: 'automated',
    templateType: 'attendance',
    recipients: ['kabir.student@example.invalid'],
    count: 1,
    acceptedCount: 1,
    status: 'accepted',
    subject: 'Attendance Alert - Absent Today',
    previewText: 'Kabir was marked absent for morning session.',
    actor: { userId: '', name: 'Attendance Automation', role: 'system' },
  });
  FallbackDb.create('schoolEmails', {
    schoolId: SCHOOL_A,
    createdAt: new Date(Date.now() - 7200_000).toISOString(),
    event: 'student.verification_otp',
    module: 'verification',
    source: 'verification',
    recipients: ['kabir.student@example.invalid'],
    count: 1,
    acceptedCount: 1,
    status: 'accepted',
    subject: 'Verification code',
    previewText: 'One-time verification code sent securely.',
    actor: { userId: adminA._id, name: 'Neha Admin', role: 'school-admin' },
  });
  FallbackDb.create('schoolEmails', {
    schoolId: SCHOOL_A,
    createdAt: new Date(Date.now() - 10800_000).toISOString(),
    event: 'mailing.notices',
    module: 'notices',
    source: 'mailing',
    recipients: ['kabir.student@example.invalid'],
    count: 1,
    acceptedCount: 0,
    status: 'failed',
    reason: 'ETIMEDOUT downstream relay',
    subject: 'Annual Sports Circular',
    previewText: 'Sports circular attachment summary.',
    actor: { userId: adminA._id, name: 'Neha Admin', role: 'school-admin' },
  });
  FallbackDb.create('schoolEmails', {
    schoolId: SCHOOL_A,
    createdAt: new Date().toISOString(),
    event: 'attendance.student.absent',
    module: 'attendance',
    source: 'automated',
    recipients: ['riya.peer@example.invalid'],
    count: 1,
    acceptedCount: 1,
    status: 'accepted',
    subject: 'Riya Peer Attendance',
  });
  FallbackDb.create('schoolEmails', {
    schoolId: SCHOOL_B,
    createdAt: new Date().toISOString(),
    event: 'student.direct_email',
    module: 'custom',
    source: 'direct',
    recipients: ['kabir.student@example.invalid'],
    count: 1,
    acceptedCount: 1,
    status: 'accepted',
    subject: 'Other Tenant Must Not Leak',
  });

  const timelineAll = await callJson(`/students/${studentVerified._id}/emails`);
  assert.equal(timelineAll.status, 200);
  assert.equal(timelineAll.json.data.total, 5);
  const modIds = timelineAll.json.data.serviceStatus.modules.map((m) => m.id);
  assert.equal(new Set(modIds).size, modIds.length, 'Email modules must have zero duplicates');
  assert.equal(
    timelineAll.json.data.messages.some((m) => m.subject.includes('Other Tenant')),
    false
  );
  assert.equal(
    timelineAll.json.data.messages.some((m) => m.subject.includes('Riya Peer')),
    false
  );
  assert.ok(timelineAll.json.data.messages.some((m) => m.source === 'direct'));
  assert.ok(timelineAll.json.data.messages.some((m) => m.source === 'automated'));
  assert.ok(timelineAll.json.data.messages.some((m) => m.source === 'verification'));
  assert.ok(timelineAll.json.data.messages.some((m) => m.source === 'mailing'));

  const timelineFailed = await callJson(`/students/${studentVerified._id}/emails?status=failed&search=ETIMEDOUT`);
  assert.equal(timelineFailed.status, 200);
  assert.equal(timelineFailed.json.data.total, 1);
  assert.equal(timelineFailed.json.data.messages[0].subject, 'Annual Sports Circular');

  const timelineDirect = await callJson(`/students/${studentVerified._id}/emails?source=direct`);
  assert.equal(timelineDirect.status, 200);
  assert.equal(timelineDirect.json.data.total, 2);
  assert.equal(timelineDirect.json.data.messages[0].sourceLabel, 'Direct Email');

  // Cross-school read & direct send must fail with 404
  const crossSchoolRead = await callJson(`/students/${studentVerified._id}/emails`, {
    token: adminBToken,
  });
  assert.equal(crossSchoolRead.status, 404);
  const crossSchoolStudentRead = await callJson(`/students/${studentSchoolB._id}/emails`, {
    token: adminToken,
  });
  assert.equal(crossSchoolStudentRead.status, 404);

  // 3. Turn OFF Student email service -> direct, automated, birthday, bulk blocked for Kabir while Riya stays ON
  const toggleStudentOff = await callJson(`/students/${studentVerified._id}/email-service`, {
    method: 'PATCH',
    body: { emailServiceEnabled: false },
  });
  assert.equal(toggleStudentOff.status, 200);
  assert.equal(toggleStudentOff.json.data.serviceStatus.emailServiceEnabled, false);

  const countBeforeBlockedDirect = sentMessages.length;
  const blockedDirectRes = await callJson(`/students/${studentVerified._id}/emails/send`, {
    method: 'POST',
    body: { type: 'custom', subject: 'Blocked Test', message: 'Should not deliver' },
  });
  assert.equal(blockedDirectRes.status, 403);
  assert.equal(sentMessages.length, countBeforeBlockedDirect);

  // Verify blocked attempt was recorded on Kabir's timeline
  const timelineAfterBlock = await callJson(`/students/${studentVerified._id}/emails?status=blocked`);
  assert.equal(timelineAfterBlock.status, 200);
  assert.ok(timelineAfterBlock.json.data.total >= 1);
  assert.match(timelineAfterBlock.json.data.messages[0].reason, /turned off/i);

  // Direct sendEmail (non-OTP) to Kabir is also blocked
  await assert.rejects(
    () =>
      sendEmail({
        to: 'kabir.student@example.invalid',
        subject: 'Automated Notice',
        text: 'Body',
        schoolId: SCHOOL_A,
        event: 'notices.published',
      }),
    (err) => err?.statusCode === 403
  );

  // Bulk mailing directory excludes Kabir but still includes Riya
  const bulkAudience = await schoolDirectory(SCHOOL_A, 'custom');
  assert.equal(
    bulkAudience.some((r) => r.email === 'kabir.student@example.invalid'),
    false
  );
  assert.equal(
    bulkAudience.some((r) => r.email === 'riya.peer@example.invalid'),
    true
  );

  // Automated dispatchNotification to both students delivers only to Riya
  const sentBeforeDispatch = sentMessages.length;
  const dispatchRes = await dispatchNotification({
    schoolId: SCHOOL_A,
    module: 'notices',
    eventKey: 'notices.published',
    title: 'Holiday Tomorrow',
    message: 'School closed for annual day prep.',
    recipients: [
      { userId: studentVerified._id, role: 'student', name: 'Kabir Student', email: 'kabir.student@example.invalid' },
      { userId: studentSiblingSameSchool._id, role: 'student', name: 'Riya Peer', email: 'riya.peer@example.invalid' },
    ],
  });
  await dispatchRes.deliveryPromise;
  const dispatchedRecipients = sentMessages.slice(sentBeforeDispatch).map((m) => m.to);
  assert.deepEqual(dispatchedRecipients, ['riya.peer@example.invalid']);

  // Birthday wishes skip Kabir's email (disabled) while still emailing Riya and Priya Teacher
  const bdayResult = await processSchoolBirthdays(SCHOOL_A, { now: new Date() });
  const kabirBday = bdayResult.results.find((r) => r.name === 'Kabir Student');
  const riyaBday = bdayResult.results.find((r) => r.name === 'Riya Peer');
  const priyaBday = bdayResult.results.find((r) => r.name === 'Priya Sharma');
  assert.equal(kabirBday.emailStatus, 'skipped_disabled');
  assert.equal(riyaBday.emailStatus, 'sent');
  assert.equal(priyaBday.emailStatus, 'sent');

  // Re-enabling Kabir resumes direct sends
  const toggleStudentOn = await callJson(`/students/${studentVerified._id}/email-service`, {
    method: 'PATCH',
    body: { emailServiceEnabled: true },
  });
  assert.equal(toggleStudentOn.status, 200);
  assert.equal(toggleStudentOn.json.data.serviceStatus.emailServiceEnabled, true);

  const resumedDirect = await callJson(`/students/${studentVerified._id}/emails/send`, {
    method: 'POST',
    body: { type: 'custom', subject: 'Welcome Back', message: 'Your email alerts are ON again.' },
  });
  assert.equal(resumedDirect.status, 200);

  // 4. Turn OFF Teacher email service syncs to linked User + per-module toggle works
  const toggleTeacherOff = await callJson(`/teachers/${teacherA._id}/email-service`, {
    method: 'PATCH',
    body: { emailServiceEnabled: false },
  });
  assert.equal(toggleTeacherOff.status, 200);
  assert.equal(toggleTeacherOff.json.data.serviceStatus.emailServiceEnabled, false);

  const linkedUserEmails = await callJson(`/users/${teacherUserA._id}/emails`);
  assert.equal(linkedUserEmails.status, 200);
  assert.equal(linkedUserEmails.json.data.serviceStatus.emailServiceEnabled, false);
  assert.ok(linkedUserEmails.json.data.total >= 2); // Direct notice + automated birthday wish

  // Turn Teacher master ON, then mute ONLY 'birthday' module on Teacher
  await callJson(`/teachers/${teacherA._id}/email-service`, {
    method: 'PATCH',
    body: { emailServiceEnabled: true },
  });
  const muteTeacherBirthday = await callJson(`/teachers/${teacherA._id}/email-service`, {
    method: 'PATCH',
    body: { moduleId: 'birthday', moduleEmailEnabled: false },
  });
  assert.equal(muteTeacherBirthday.status, 200);
  const birthdayModState = muteTeacherBirthday.json.data.serviceStatus.modules.find(
    (m) => m.id === 'birthday'
  );
  assert.equal(birthdayModState.personEmailEnabled, false);

  const teacherNoticeRes = await callJson(`/teachers/${teacherA._id}/emails/send`, {
    method: 'POST',
    body: { type: 'notices', subject: 'Timetable Update', message: 'Please review period 3.' },
  });
  assert.equal(teacherNoticeRes.status, 200);

  const teacherBirthdayBlockedRes = await callJson(`/teachers/${teacherA._id}/emails/send`, {
    method: 'POST',
    body: { type: 'birthday', subject: 'Happy Birthday!', message: 'Birthday note.' },
  });
  assert.equal(teacherBirthdayBlockedRes.status, 403);

  // 5. Turn OFF User email service blocks direct & mailing
  const toggleUserOff = await callJson(`/users/${accountantA._id}/email-service`, {
    method: 'PATCH',
    body: { emailServiceEnabled: false },
  });
  assert.equal(toggleUserOff.status, 200);
  const blockedUserDirect = await callJson(`/users/${accountantA._id}/emails/send`, {
    method: 'POST',
    body: { type: 'custom', subject: 'Should Block', message: 'Accountant email disabled.' },
  });
  assert.equal(blockedUserDirect.status, 403);

  // 6. RBAC checks: student/teacher without edit/user permissions cannot manage or send
  const studentDeniedSend = await callJson(`/students/${studentVerified._id}/emails/send`, {
    method: 'POST',
    token: studentToken,
    body: { type: 'custom', subject: 'Self spoof', message: 'No access' },
  });
  assert.equal(studentDeniedSend.status, 403);

  const studentDeniedToggle = await callJson(`/students/${studentVerified._id}/email-service`, {
    method: 'PATCH',
    token: studentToken,
    body: { emailServiceEnabled: false },
  });
  assert.equal(studentDeniedToggle.status, 403);

  const studentDeniedRead = await callJson(`/students/${studentVerified._id}/emails`, {
    token: studentToken,
  });
  assert.equal(studentDeniedRead.status, 403);

  const teacherDeniedEdit = await callJson(`/teachers/${teacherA._id}/email-service`, {
    method: 'PATCH',
    token: teacherToken,
    body: { emailServiceEnabled: false },
  });
  assert.equal(teacherDeniedEdit.status, 403);

  const teacherDeniedUserRead = await callJson(`/users/${accountantA._id}/emails`, {
    token: teacherToken,
  });
  assert.equal(teacherDeniedUserRead.status, 403);
});
