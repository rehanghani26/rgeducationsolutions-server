import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import nodemailer from 'nodemailer';

test('verified-email-only delivery, user/teacher OTP verification, email reset, and scheduler cooldowns', async (t) => {
  const originalPath = fileURLToPath(new URL('../uploads/fallback_db.json', import.meta.url));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rges-verify-test-'));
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

  const sentMessages = [];
  t.mock.method(nodemailer, 'createTransport', () => ({
    sendMail: async (mail) => {
      sentMessages.push(mail);
      return {
        messageId: `<verified-${sentMessages.length}@test.invalid>`,
        accepted: Array.isArray(mail.to) ? mail.to : String(mail.to).split(',').map((s) => s.trim()),
        rejected: [],
      };
    },
  }));

  Object.assign(process.env, {
    EMAIL_FROM: 'noreply@rgeducationsolutions.in',
    SES_SMTP_HOST: 'email-smtp.test.invalid',
    SES_SMTP_USER: 'test-user',
    SES_SMTP_PASS: 'test-pass',
    JWT_SECRET: 'isolated-verify-test-secret',
  });

  const { FallbackDb } = await import('../services/dbFallback.js');
  const { generateTokens } = await import('../middleware/auth.js');
  const profileRoutes = (await import('../routes/profileRoutes.js')).default;
  const teacherRoutes = (await import('../routes/teacherRoutes.js')).default;
  const userRoutes = (await import('../routes/userRoutes.js')).default;
  const { dispatchNotification } = await import('../services/notificationService.js');
  const { runFeeSchedulerTick } = await import('../services/feeSchedulerService.js');
  const { runSchoolScheduledJob } = await import('../services/schedulerSettingsService.js');
  const { sendEmail } = await import('../services/emailService.js');
  const { isVerifiedSchoolEmail } = await import('../services/emailVerificationService.js');
  const { saveTeacherProfile } = await import('../services/teacherProfileService.js');
  const tenantContext = (await import('../utils/tenantContext.js')).default;

  const schoolId = 'VERIFY_TEST_A';
  FallbackDb.create('schools', {
    _id: schoolId,
    schoolId,
    schoolName: 'Verification Academy',
    status: 'active',
  });
  const session = FallbackDb.create('academicSessions', {
    schoolId,
    sessionName: '2026-2027',
    isCurrent: true,
    status: 'active',
  });
  const adminUser = FallbackDb.create('users', {
    schoolId,
    role: 'school-admin',
    name: 'Admin User',
    username: 'admin-v',
    email: 'admin-v@example.invalid',
    isEmailVerified: true,
    isActive: true,
  });
  const teacherUser = FallbackDb.create('users', {
    schoolId,
    role: 'teacher',
    name: 'Tina Teacher',
    username: 'tch-001',
    employeeId: 'TCH-001',
    email: 'tina@example.invalid',
    isEmailVerified: false,
    isActive: true,
  });
  const teacherProfile = FallbackDb.create('teachers', {
    schoolId,
    user: teacherUser._id,
    firstName: 'Tina',
    lastName: 'Teacher',
    name: 'Tina Teacher',
    employeeId: 'TCH-001',
    email: 'tina@example.invalid',
    isEmailVerified: false,
    status: 'active',
  });
  const staffUser = FallbackDb.create('users', {
    schoolId,
    role: 'accountant',
    name: 'Sam Staff',
    username: 'sam-acc',
    email: 'sam@example.invalid',
    isEmailVerified: false,
    isActive: true,
  });
  const unverifiedStudentUser = FallbackDb.create('users', {
    schoolId,
    role: 'student',
    name: 'Unverified Stu',
    username: 'stu-001',
    email: 'stu1@example.invalid',
    isEmailVerified: false,
    isActive: true,
  });
  const unverifiedStudent = FallbackDb.create('students', {
    schoolId,
    user: unverifiedStudentUser._id,
    name: 'Unverified Stu',
    admissionNumber: 'ADM-001',
    email: 'stu1@example.invalid',
    parentEmail: 'parent1@example.invalid',
    isEmailVerified: false,
    status: 'active',
  });
  const verifiedStudentUser = FallbackDb.create('users', {
    schoolId,
    role: 'student',
    name: 'Verified Stu',
    username: 'stu-002',
    email: 'stu2@example.invalid',
    isEmailVerified: true,
    isActive: true,
  });
  const verifiedStudent = FallbackDb.create('students', {
    schoolId,
    user: verifiedStudentUser._id,
    name: 'Verified Stu',
    admissionNumber: 'ADM-002',
    email: 'stu2@example.invalid',
    parentEmail: 'parent2-unverified@example.invalid',
    isEmailVerified: true,
    status: 'active',
  });

  const app = express();
  app.use(express.json());
  app.use('/api/v1/profile', profileRoutes);
  app.use('/api/v1/teachers', teacherRoutes);
  app.use('/api/v1/users', userRoutes);

  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const adminToken = generateTokens(adminUser).accessToken;
  const teacherToken = generateTokens(teacherUser).accessToken;

  async function api(token, routePath, method = 'POST', body) {
    const res = await fetch(`${baseUrl}${routePath}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json();
    return { status: res.status, json };
  }

  // 1. Direct sendEmail blocks unverified non-OTP emails
  await assert.rejects(
    () =>
      tenantContext.run({ schoolId }, () =>
        sendEmail({
          schoolId,
          to: [teacherProfile.email, unverifiedStudent.parentEmail],
          subject: 'Should fail',
          html: '<p>Blocked</p>',
          event: 'fees.overdue_alert',
        })
      ),
    (err) => err.statusCode === 403
  );
  assert.equal(sentMessages.length, 0);

  // 2. Fee scheduler creates In-App notifications, sends Email ONLY to verified student email (never unverified student or parentEmail)
  const now = new Date('2026-12-17T09:00:00Z');
  FallbackDb.create('feeInvoices', {
    schoolId,
    sessionId: session._id,
    studentId: unverifiedStudent._id,
    studentName: unverifiedStudent.name,
    invoiceNumber: 'INV-UNVERIFIED',
    title: 'Dec Fee',
    dueDate: new Date('2026-12-10T09:00:00Z'),
    grandTotal: 1000,
    balanceDue: 1000,
    status: 'overdue',
    items: [],
  });
  FallbackDb.create('feeInvoices', {
    schoolId,
    sessionId: session._id,
    studentId: verifiedStudent._id,
    studentName: verifiedStudent.name,
    invoiceNumber: 'INV-VERIFIED',
    title: 'Dec Fee',
    dueDate: new Date('2026-12-10T09:00:00Z'),
    grandTotal: 1000,
    balanceDue: 1000,
    status: 'overdue',
    items: [],
  });

  await runFeeSchedulerTick({ now });
  await new Promise((resolve) => setTimeout(resolve, 150));

  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].to, 'stu2@example.invalid');
  assert.equal(FallbackDb.find('notifications').length, 2);

  // Repeating the tick 30s later must NOT resend
  await runFeeSchedulerTick({ now: new Date(now.getTime() + 30_000) });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(sentMessages.length, 1);

  // 3. Scheduler failure enters cooldown backoff instead of retrying every 30s
  let failCount = 0;
  const jobTime = new Date('2026-12-18T09:00:00Z');
  await runSchoolScheduledJob(schoolId, 'notice', jobTime, async () => {
    failCount++;
    throw new Error('simulated transient error');
  });
  await runSchoolScheduledJob(schoolId, 'notice', new Date(jobTime.getTime() + 30_000), async () => {
    failCount++;
  });
  assert.equal(failCount, 1);

  // 4. Self-profile OTP verification verifies user + linked teacher email
  assert.equal(await isVerifiedSchoolEmail(schoolId, 'tina@example.invalid'), false);
  const profSend = await api(teacherToken, '/api/v1/profile/send-email-otp', 'POST', {});
  assert.equal(profSend.status, 200, profSend.json?.message);
  const profOtp = sentMessages.at(-1).text.match(/\b(\d{6})\b/)?.[1];
  assert.ok(profOtp);
  const profVerify = await api(teacherToken, '/api/v1/profile/verify-email-otp', 'POST', { otp: profOtp });
  assert.equal(profVerify.status, 200, profVerify.json?.message);
  assert.equal(await isVerifiedSchoolEmail(schoolId, 'tina@example.invalid'), true);

  // 5. Editing teacher email resets isEmailVerified to false and blocks further notifications
  await tenantContext.run({ schoolId, user: adminUser }, () =>
    saveTeacherProfile(
      { schoolId, user: adminUser },
      teacherProfile._id,
      { email: 'tina-new@example.invalid' }
    )
  );
  assert.equal(await isVerifiedSchoolEmail(schoolId, 'tina@example.invalid'), false);
  assert.equal(await isVerifiedSchoolEmail(schoolId, 'tina-new@example.invalid'), false);

  // 6. Teacher OTP verification + User OTP verification + User email edit reset
  const tchSend = await api(adminToken, '/api/v1/teachers/send-email-otp', 'POST', {
    teacherId: teacherProfile._id,
    email: 'tina-new@example.invalid',
  });
  assert.equal(tchSend.status, 200, tchSend.json?.message);
  const tchOtp = sentMessages.at(-1).text.match(/\b(\d{6})\b/)?.[1];
  assert.ok(tchOtp);
  const tchVerify = await api(adminToken, '/api/v1/teachers/verify-email-otp', 'POST', {
    teacherId: teacherProfile._id,
    email: 'tina-new@example.invalid',
    otp: tchOtp,
  });
  assert.equal(tchVerify.status, 200, tchVerify.json?.message);
  assert.equal(await isVerifiedSchoolEmail(schoolId, 'tina-new@example.invalid'), true);

  const usrSend = await api(adminToken, `/api/v1/users/${staffUser._id}/send-email-otp`, 'POST', {});
  assert.equal(usrSend.status, 200, usrSend.json?.message);
  const usrOtp = sentMessages.at(-1).text.match(/\b(\d{6})\b/)?.[1];
  const usrVerify = await api(adminToken, `/api/v1/users/${staffUser._id}/verify-email-otp`, 'POST', { otp: usrOtp });
  assert.equal(usrVerify.status, 200, usrVerify.json?.message);
  assert.equal(await isVerifiedSchoolEmail(schoolId, 'sam@example.invalid'), true);

  const usrUpdate = await api(adminToken, `/api/v1/users/${staffUser._id}`, 'PUT', { email: 'sam-updated@example.invalid' });
  assert.equal(usrUpdate.status, 200, usrUpdate.json?.message);
  assert.equal(await isVerifiedSchoolEmail(schoolId, 'sam@example.invalid'), false);
  assert.equal(await isVerifiedSchoolEmail(schoolId, 'sam-updated@example.invalid'), false);

  const beforeDispatch = sentMessages.length;
  const notif = await dispatchNotification({
    schoolId,
    module: 'general',
    eventKey: 'general.announcement',
    title: 'Verification Check',
    message: 'Verified only',
    recipients: [
      { email: 'tina-new@example.invalid', userId: teacherUser._id },
      { email: 'sam-updated@example.invalid', userId: staffUser._id },
    ],
    channelsOverride: { email: true, inApp: false, sms: false, push: false },
  });
  const stats = await notif.deliveryPromise;
  assert.equal(stats.email.sent, 1);
  assert.equal(sentMessages.length - beforeDispatch, 1);
  assert.equal(sentMessages.at(-1).to, 'tina-new@example.invalid');

  // 7. Student edit with unchanged out-of-range legacy class succeeds for email verification update, while changing to another out-of-range class still fails
  const { updateEnrolledStudent } = await import('../services/studentEnrollmentService.js');
  FallbackDb.create('schoolCurricula', {
    schoolId,
    startClassName: 'CLASS_1',
    endClassName: 'CLASS_5',
    classNames: ['CLASS_1', 'CLASS_2', 'CLASS_3', 'CLASS_4', 'CLASS_5'],
  });
  const nurseryStudent = FallbackDb.create('students', {
    schoolId,
    sessionId: session._id,
    name: 'Legacy Nursery Student',
    admissionNumber: 'ADM-NUR-1',
    class: 'Nursery',
    className: 'NURSERY',
    section: 'Section A',
    sectionName: 'SECTION_A',
    email: 'nursery-old@example.invalid',
    isEmailVerified: false,
    status: 'active',
  });
  const narrowScope = {
    schoolId,
    sessionId: session._id,
    session,
    readOnly: false,
    legacy: false,
    grades: [
      { name: 'CLASS_1', label: 'Class 1' },
      { name: 'CLASS_2', label: 'Class 2' },
      { name: 'CLASS_3', label: 'Class 3' },
      { name: 'CLASS_4', label: 'Class 4' },
      { name: 'CLASS_5', label: 'Class 5' },
    ],
  };
  await tenantContext.run({ schoolId, user: adminUser, academicScope: narrowScope }, async () => {
    const saved = await updateEnrolledStudent(
      { schoolId, user: adminUser },
      nurseryStudent._id,
      {
        class: 'NURSERY',
        section: 'SECTION_A',
        email: 'nursery-verified@example.invalid',
        isEmailVerified: true,
      }
    );
    assert.equal(saved.email, 'nursery-verified@example.invalid');
    assert.equal(saved.isEmailVerified, true);
    assert.equal(saved.class, 'NURSERY');

    await assert.rejects(
      () =>
        updateEnrolledStudent(
          { schoolId, user: adminUser },
          nurseryStudent._id,
          { class: 'LKG', section: 'SECTION_A' }
        ),
      /Choose a class from the school class range/
    );
  });
});
