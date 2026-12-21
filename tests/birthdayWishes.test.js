import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import nodemailer from 'nodemailer';

test('automatic birthday wish emails, deduplication, scheduler toggles, and birthday dashboard UI APIs', async (t) => {
  const originalPath = fileURLToPath(new URL('../uploads/fallback_db.json', import.meta.url));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rges-birthday-test-'));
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
        messageId: `<bday-${sentMessages.length}@test.invalid>`,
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
    JWT_SECRET: 'isolated-birthday-test-secret',
  });

  const { FallbackDb } = await import('../services/dbFallback.js');
  const { generateTokens } = await import('../middleware/auth.js');
  const { tenantMiddleware } = await import('../middleware/tenant.js');
  const { errorHandler } = await import('../middleware/errorHandler.js');
  const dashboardRoutes = (await import('../routes/dashboardRoutes.js')).default;
  const erpRoutes = (await import('../routes/erpRoutes.js')).default;
  const { runBirthdaySchedulerTick, processSchoolBirthdays } = await import(
    '../services/birthdaySchedulerService.js'
  );
  const { getSchoolBirthdays, getSchoolTodayKey } = await import('../services/birthdayService.js');
  const { addSessionDays } = await import('../utils/academicDates.js');
  const { schedulerDefaults } = await import('../services/schedulerSettingsService.js');

  const todayKey = getSchoolTodayKey(new Date(), 'Asia/Kolkata');
  const todayMonthDay = todayKey.slice(5);
  const plus5MonthDay = addSessionDays(todayKey, 5).slice(5);
  const plus45MonthDay = addSessionDays(todayKey, 45).slice(5);

  const schoolA = 'BDAY_SCHOOL_A';
  const schoolB = 'BDAY_SCHOOL_B';

  FallbackDb.create('schools', {
    _id: schoolA,
    schoolId: schoolA,
    schoolName: 'Sunrise Public School',
    schoolCode: schoolA,
    status: 'active',
  });
  FallbackDb.create('schools', {
    _id: schoolB,
    schoolId: schoolB,
    schoolName: 'Moonlight Academy',
    schoolCode: schoolB,
    status: 'active',
  });

  // School A accounts
  const adminA = FallbackDb.create('users', {
    schoolId: schoolA,
    role: 'school-admin',
    name: 'Meera Admin',
    username: 'meera-admin',
    email: 'meera@example.invalid',
    isEmailVerified: true,
    isActive: true,
    dob: `1988-${todayMonthDay}`, // Birthday today
  });
  const accountantA = FallbackDb.create('users', {
    schoolId: schoolA,
    role: 'accountant',
    name: 'Rohan Accounts',
    username: 'rohan-acc',
    email: 'rohan@example.invalid',
    isEmailVerified: true,
    isActive: true,
    dob: `1992-${plus5MonthDay}`, // Upcoming (+5 days)
  });

  // Teacher with BOTH User and Teacher records (must deduplicate -> 1 email, 1 notification)
  const teacherUserA = FallbackDb.create('users', {
    schoolId: schoolA,
    role: 'teacher',
    name: 'Anita Teacher',
    username: 'tch-101',
    employeeId: 'TCH-101',
    email: 'anita@example.invalid',
    isEmailVerified: true,
    isActive: true,
    dob: `1992-${todayMonthDay}`,
  });
  const teacherProfileA = FallbackDb.create('teachers', {
    schoolId: schoolA,
    user: teacherUserA._id,
    firstName: 'Anita',
    lastName: 'Teacher',
    name: 'Anita Teacher',
    employeeId: 'TCH-101',
    designation: 'Senior Mathematics Teacher',
    department: 'Mathematics',
    email: 'anita@example.invalid',
    isEmailVerified: true,
    status: 'active',
    dob: `1992-${todayMonthDay}`,
  });
  FallbackDb.update('users', teacherUserA._id, { profileId: teacherProfileA._id });

  // Verified student with birthday today
  const verifiedStudentA = FallbackDb.create('students', {
    schoolId: schoolA,
    name: 'Aarav Sharma',
    admissionNumber: 'ADM-101',
    class: 'CLASS_6',
    section: 'SECTION_A',
    email: 'aarav@example.invalid',
    isEmailVerified: true,
    status: 'active',
    dob: `2012-${todayMonthDay}`,
  });

  // Unverified student with birthday today (in-app wish sent, email skipped until verified)
  const unverifiedStudentA = FallbackDb.create('students', {
    schoolId: schoolA,
    name: 'Kavya Nair',
    admissionNumber: 'ADM-102',
    class: 'CLASS_5',
    section: 'SECTION_B',
    email: 'kavya@example.invalid',
    isEmailVerified: false,
    status: 'active',
    dob: `2012-${todayMonthDay}`,
  });

  // Inactive / on-hold student with birthday today (must be excluded)
  FallbackDb.create('students', {
    schoolId: schoolA,
    name: 'Hold Student',
    admissionNumber: 'ADM-103',
    class: 'CLASS_5',
    section: 'SECTION_A',
    email: 'hold@example.invalid',
    isEmailVerified: true,
    status: 'hold',
    dob: `2012-${todayMonthDay}`,
  });

  // Student with upcoming birthday beyond 30-day default window (+45 days) and leap-year student
  FallbackDb.create('students', {
    schoolId: schoolA,
    name: 'Far Birthday Student',
    admissionNumber: 'ADM-104',
    class: 'CLASS_7',
    section: 'SECTION_A',
    email: 'far@example.invalid',
    isEmailVerified: true,
    status: 'active',
    dob: `2012-${plus45MonthDay}`,
  });

  // School B student with birthday today (must stay isolated from School A)
  FallbackDb.create('students', {
    schoolId: schoolB,
    name: 'School B Student',
    admissionNumber: 'ADM-B01',
    class: 'CLASS_4',
    section: 'SECTION_A',
    email: 'schoolb@example.invalid',
    isEmailVerified: true,
    status: 'active',
    dob: `2012-${todayMonthDay}`,
  });

  const app = express();
  app.use(express.json());
  app.use('/api/v1/dashboard', tenantMiddleware, dashboardRoutes);
  app.use('/api/v1/erp', tenantMiddleware, erpRoutes);
  app.use(errorHandler);

  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;
  const adminToken = generateTokens(adminA).accessToken;
  const teacherToken = generateTokens(teacherUserA).accessToken;
  const studentToken = generateTokens({ ...verifiedStudentA, role: 'student' }).accessToken;

  async function api(token, routePath, method = 'GET', body) {
    const res = await fetch(`${baseUrl}${routePath}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = await res.json();
    return { status: res.status, json };
  }

  // 1. Run automatic birthday tick at 00:30 IST on todayKey
  const istTodayMorning = new Date(`${todayKey}T00:30:00+05:30`);
  await runBirthdaySchedulerTick({ now: istTodayMorning });
  await new Promise((resolve) => setTimeout(resolve, 150));

  // Should send 4 verified emails: adminA, teacherProfileA (deduped!), verifiedStudentA, School B Student
  const sentTo = sentMessages.map((m) => m.to).sort();
  assert.deepEqual(sentTo, [
    'aarav@example.invalid',
    'anita@example.invalid',
    'meera@example.invalid',
    'schoolb@example.invalid',
  ]);
  assert.ok(!sentTo.includes('kavya@example.invalid'), 'Unverified email must be skipped');
  assert.ok(!sentTo.includes('hold@example.invalid'), 'On-hold student must be excluded');

  // Verify School A notifications: 4 today celebrants (Aarav, Kavya, Anita, Meera) + 1 School B
  const allNotifs = FallbackDb.find('notifications').filter((n) => n.module === 'birthday');
  assert.equal(allNotifs.length, 5);

  // Verify Email Studio monitoring recorded the birthday emails under module 'birthday'
  const monitoring = await api(adminToken, '/erp/settings/email/monitoring?module=birthday');
  assert.equal(monitoring.status, 200);
  assert.equal(monitoring.json.data.total, 3); // School A sent 3 emails (Meera, Anita, Aarav)

  // 2. Repeated scheduler tick on the same day must NOT resend duplicate emails or notifications
  const beforeRepeatEmails = sentMessages.length;
  const beforeRepeatNotifs = FallbackDb.find('notifications').filter(
    (n) => n.module === 'birthday'
  ).length;
  await processSchoolBirthdays(schoolA, { now: new Date(`${todayKey}T14:30:00+05:30`) });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(sentMessages.length, beforeRepeatEmails);
  assert.equal(
    FallbackDb.find('notifications').filter((n) => n.module === 'birthday').length,
    beforeRepeatNotifs
  );

  // 3. Dashboard Birthdays API: Admin vs Teacher vs Student (PII redaction + cross-school isolation)
  // Note: mock processSchoolBirthdays ran on 2026-12-21 (today in test runtime is 2026-12-21).
  const adminBirthdays = await api(adminToken, '/dashboard/birthdays?days=30');
  assert.equal(adminBirthdays.status, 200);
  const bData = adminBirthdays.json.data;
  assert.equal(bData.canManage, true);
  assert.equal(bData.myBirthday.isBirthdayToday, true);
  assert.equal(bData.today.length, 4);
  assert.ok(!bData.today.some((p) => p.name === 'School B Student'));
  assert.equal(bData.upcoming.length, 1);
  assert.equal(bData.upcoming[0].name, 'Rohan Accounts');
  assert.equal(bData.upcoming[0].daysUntil, 5);
  assert.equal(bData.counts.today.student, 2);
  assert.equal(bData.counts.today.teacher, 1);
  assert.equal(bData.counts.today.user, 1);

  const aaravRow = bData.today.find((p) => p.name === 'Aarav Sharma');
  const kavyaRow = bData.today.find((p) => p.name === 'Kavya Nair');
  assert.equal(aaravRow.wishStatus.emailStatus, 'sent');
  assert.equal(kavyaRow.wishStatus.emailStatus, 'skipped_unverified');

  // Student & Teacher see safe UI info (NO email / wishStatus / PII), and see myBirthday
  const studentBirthdays = await api(studentToken, '/dashboard/birthdays');
  assert.equal(studentBirthdays.status, 200);
  assert.equal(studentBirthdays.json.data.canManage, false);
  assert.equal(studentBirthdays.json.data.myBirthday.isBirthdayToday, true);
  assert.equal(studentBirthdays.json.data.today[0].email, undefined);
  assert.equal(studentBirthdays.json.data.today[0].wishStatus, undefined);

  const teacherBirthdays = await api(teacherToken, '/dashboard/birthdays');
  assert.equal(teacherBirthdays.status, 200);
  assert.equal(teacherBirthdays.json.data.canManage, false);
  assert.equal(teacherBirthdays.json.data.myBirthday.isBirthdayToday, true);

  // 4. Manual wish RBAC & verification checks
  const deniedManual = await api(teacherToken, '/dashboard/birthdays/send-wishes', 'POST', {});
  assert.equal(deniedManual.status, 403);
  const deniedStudent = await api(studentToken, '/dashboard/birthdays/send-wishes', 'POST', {});
  assert.equal(deniedStudent.status, 403);

  const unverifiedManual = await api(adminToken, '/dashboard/birthdays/send-wishes', 'POST', {
    personKey: kavyaRow.personKey,
  });
  assert.equal(unverifiedManual.status, 403);

  // Verify Kavya's email now -> manual send succeeds without duplicating her in-app notification
  FallbackDb.update('students', unverifiedStudentA._id, { isEmailVerified: true });
  const notifCountBeforeKavya = FallbackDb.find('notifications').filter(
    (n) => n.module === 'birthday'
  ).length;
  const verifiedManual = await api(adminToken, '/dashboard/birthdays/send-wishes', 'POST', {
    personKey: kavyaRow.personKey,
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(verifiedManual.status, 200, verifiedManual.json?.message);
  assert.equal(sentMessages.at(-1).to, 'kavya@example.invalid');
  assert.equal(
    FallbackDb.find('notifications').filter((n) => n.module === 'birthday').length,
    notifCountBeforeKavya,
    'In-app notification must not duplicate when retrying verified email'
  );

  // 5. Leap-year birthday celebration on Feb 28 in non-leap year 2026
  FallbackDb.create('students', {
    schoolId: schoolA,
    name: 'Leap Day Student',
    admissionNumber: 'ADM-105',
    class: 'CLASS_8',
    section: 'SECTION_A',
    email: 'leap@example.invalid',
    isEmailVerified: true,
    status: 'active',
    dob: '2012-02-29',
  });
  const nonLeapFeb28 = await getSchoolBirthdays(schoolA, {
    now: new Date('2026-02-28T06:00:00Z'),
    daysAhead: 5,
    includeManageDetails: true,
  });
  assert.ok(
    nonLeapFeb28.today.some((p) => p.name === 'Leap Day Student'),
    'Feb 29 birthday should celebrate on Feb 28 in a non-leap year'
  );

  // 6. Scheduler settings pause & Email Studio module toggle respected
  const pausedRes = await api(adminToken, '/erp/settings/scheduler', 'PUT', {
    ...schedulerDefaults,
    birthday: { enabled: false, intervalMinutes: 60 },
  });
  assert.equal(pausedRes.status, 200);

  const feb28Before = sentMessages.length;
  await runBirthdaySchedulerTick({ now: new Date('2026-02-28T08:00:00Z') });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(
    sentMessages.length,
    feb28Before,
    'Paused birthday scheduler job should not send for School A'
  );

  // Re-enable scheduler, disable birthday module in Email Studio -> email skipped cleanly
  await api(adminToken, '/erp/settings/scheduler', 'PUT', schedulerDefaults);
  const toggleOff = await api(adminToken, '/erp/settings/email/toggle', 'PATCH', {
    moduleId: 'birthday',
    enabled: false,
  });
  assert.equal(toggleOff.status, 200);
  const beforeDisabled = sentMessages.length;
  await processSchoolBirthdays(schoolA, { now: new Date('2026-02-28T10:00:00Z') });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(sentMessages.length, beforeDisabled);
});
