import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import bcrypt from 'bcryptjs';
import express from 'express';

const fallbackDbPath = fileURLToPath(new URL('../uploads/fallback_db.json', import.meta.url));
const originalFs = {
  existsSync: fs.existsSync,
  readFileSync: fs.readFileSync,
  writeFileSync: fs.writeFileSync,
  renameSync: fs.renameSync,
};
const memFiles = new Map();
const isFallbackTarget = (value) =>
  typeof value === 'string' && value.startsWith(fallbackDbPath);

fs.existsSync = (file) => (isFallbackTarget(file) ? memFiles.has(file) : originalFs.existsSync(file));
fs.readFileSync = (file, ...args) =>
  isFallbackTarget(file) ? memFiles.get(file) : originalFs.readFileSync(file, ...args);
fs.writeFileSync = (file, value, ...args) =>
  isFallbackTarget(file) ? memFiles.set(file, value) : originalFs.writeFileSync(file, value, ...args);
fs.renameSync = (file, target) => {
  if (!isFallbackTarget(target)) return originalFs.renameSync(file, target);
  memFiles.set(target, memFiles.get(file));
  memFiles.delete(file);
};

process.env.USE_FALLBACK_DB = 'true';
process.env.JWT_SECRET = 'rges-auth-otp-test-jwt-secret-2026';
process.env.EMAIL_FROM = 'noreply@rges-test.edu';
process.env.SES_SMTP_HOST = 'email-smtp.us-east-1.amazonaws.com';
process.env.SES_SMTP_PORT = '587';
process.env.SES_SMTP_USER = 'test-ses-user';
process.env.SES_SMTP_PASS = 'test-ses-pass';
process.env.SCHOOL_EMAIL_DAILY_LIMIT = '100';

const sentMails = [];
const nodemailerMod = (await import('nodemailer')).default;
const originalCreateTransport = nodemailerMod.createTransport;
nodemailerMod.createTransport = () => ({
  sendMail: async (mail) => {
    sentMails.push(mail);
    return { messageId: `mock-${sentMails.length}@rges-test.edu` };
  },
  verify: async () => true,
});

const { FallbackDb } = await import('../services/dbFallback.js');
const { tenantMiddleware } = await import('../middleware/tenant.js');
const { resetRateLimitBucket } = await import('../utils/rateLimiter.js');
const authRoutes = (await import('../routes/authRoutes.js')).default;
const profileRoutes = (await import('../routes/profileRoutes.js')).default;

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  req.cookies = {};
  const rawCookie = req.headers.cookie;
  if (rawCookie) {
    for (const part of rawCookie.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) {
        const key = part.slice(0, idx).trim();
        const val = decodeURIComponent(part.slice(idx + 1).trim());
        req.cookies[key] = val;
      }
    }
  }
  next();
});
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/profile', tenantMiddleware, profileRoutes);

let server;
let baseUrl;

function extractOtpFromMail(mail) {
  const source = `${mail?.text || ''}\n${mail?.html || ''}`;
  const match = source.match(/\b(\d{6})\b/);
  return match ? match[1] : null;
}

async function postJson(path, body, headers = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, headers: res.headers, data: json };
}

async function putJson(path, body, headers = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, headers: res.headers, data: json };
}

async function getJson(path, headers = {}) {
  const res = await fetch(`${baseUrl}${path}`, { headers });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, headers: res.headers, data: json };
}

const SCHOOL_A = 'SCH_OTP_A';
const SCHOOL_B = 'SCH_OTP_B';

let teacherUser;
let adminUser;
let superAdminUser;
let studentA;
let studentB;
let noEmailStudent;
let inactiveUser;
let parentUser;

test.before(async () => {
  FallbackDb.create('schools', {
    _id: SCHOOL_A,
    schoolId: SCHOOL_A,
    schoolName: 'Sunrise Public Academy',
    schoolCode: 'SUN1',
    contactEmail: 'old.founder@sunrise.edu',
    status: 'active',
    disabledModules: [],
  });
  FallbackDb.create('schools', {
    _id: SCHOOL_B,
    schoolId: SCHOOL_B,
    schoolName: 'Riverdale Public Academy',
    schoolCode: 'RIV2',
    status: 'active',
    disabledModules: [],
  });
  FallbackDb.updateSettings({
    schoolId: SCHOOL_A,
    schoolName: 'Sunrise Public Academy',
    enableTwoFactor: false,
    enableEmailAlerts: true,
    disabledModules: [],
  });

  const teacherHash = await bcrypt.hash('OldTeacher#2025', 10);
  const adminHash = await bcrypt.hash('AdminPass#2026', 10);
  const studentHash = await bcrypt.hash('StudentPass#11', 10);

  adminUser = FallbackDb.create('users', {
    schoolId: SCHOOL_A,
    name: 'Principal Aarav',
    username: 'admin.aarav@sunrise.edu',
    email: 'admin.aarav@sunrise.edu',
    employeeId: 'EMP-A01',
    role: 'school-admin',
    password: adminHash,
    status: 'active',
    isActive: true,
    isEmailVerified: true,
    twoFactorEnabled: false,
  });

  superAdminUser = FallbackDb.create('users', {
    schoolId: SCHOOL_A,
    name: 'Founder Kavita',
    username: 'old.founder@sunrise.edu',
    email: 'old.founder@sunrise.edu',
    employeeId: 'EMP-SA1',
    role: 'super-admin',
    password: adminHash,
    status: 'active',
    isActive: true,
    isEmailVerified: true,
    twoFactorEnabled: true,
  });
  FallbackDb.update('schools', SCHOOL_A, {
    primaryAdmin: {
      name: 'Founder Kavita',
      email: 'old.founder@sunrise.edu',
      userId: String(superAdminUser._id),
    },
  });

  teacherUser = FallbackDb.create('users', {
    schoolId: SCHOOL_A,
    name: 'Meera Nair',
    username: 'meera.nair@sunrise.edu',
    email: 'Meera.Nair@Sunrise.EDU',
    employeeId: 'EMP-T01',
    role: 'teacher',
    password: teacherHash,
    tempPassword: 'OldTeacher#2025',
    status: 'active',
    isActive: true,
    isEmailVerified: false,
    twoFactorEnabled: false,
    refreshToken: 'old-refresh-token-to-revoke',
  });

  inactiveUser = FallbackDb.create('users', {
    schoolId: SCHOOL_A,
    name: 'Suspended Staff',
    username: 'suspended@sunrise.edu',
    email: 'suspended@sunrise.edu',
    employeeId: 'EMP-SUSP',
    role: 'teacher',
    password: teacherHash,
    status: 'inactive',
    isActive: false,
  });

  parentUser = FallbackDb.create('users', {
    schoolId: SCHOOL_A,
    name: 'Parent Guardian',
    username: 'parent.sun@parent.school.local',
    email: 'parent.sun@parent.school.local',
    role: 'parent',
    password: teacherHash,
    status: 'active',
    isActive: true,
  });

  studentA = FallbackDb.create('students', {
    schoolId: SCHOOL_A,
    name: 'Rohan Verma',
    admissionNumber: 'DUP-001',
    email: 'rohan.a@sunrise.edu',
    role: 'student',
    password: studentHash,
    status: 'active',
    isEmailVerified: true,
    twoFactorEnabled: false,
  });

  studentB = FallbackDb.create('students', {
    schoolId: SCHOOL_B,
    name: 'Ananya Sharma',
    admissionNumber: 'DUP-001',
    email: 'ananya.b@riverdale.edu',
    role: 'student',
    password: studentHash,
    status: 'active',
    isEmailVerified: true,
    twoFactorEnabled: false,
  });

  noEmailStudent = FallbackDb.create('students', {
    schoolId: SCHOOL_A,
    name: 'No Email Student',
    admissionNumber: 'STU-NOEMAIL',
    email: '',
    role: 'student',
    password: studentHash,
    status: 'active',
    isEmailVerified: false,
    twoFactorEnabled: false,
  });

  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  nodemailerMod.createTransport = originalCreateTransport;
  Object.assign(fs, originalFs);
});

test('Legacy unverified /forgot-password and /reset-password endpoints are permanently disabled (410)', async () => {
  const forgotRes = await postJson('/api/v1/auth/forgot-password', {
    identifier: 'meera.nair@sunrise.edu',
    newPassword: 'HackedPassword#1',
  });
  assert.equal(forgotRes.status, 410);
  assert.equal(forgotRes.data.success, false);

  const resetRes = await postJson('/api/v1/auth/reset-password', {
    identifier: 'meera.nair@sunrise.edu',
    newPassword: 'HackedPassword#1',
  });
  assert.equal(resetRes.status, 410);

  // Confirm teacher password did NOT change
  const updated = FallbackDb.findById('users', teacherUser._id);
  assert.equal(await bcrypt.compare('OldTeacher#2025', updated.password), true);
});

test('Forgot Password anti-enumeration returns generic 200 without sending email for unknown, inactive, parent, or no-email accounts', async () => {
  resetRateLimitBucket();
  const initialCount = sentMails.length;

  for (const identifier of [
    'nobody.unknown@example.com',
    'suspended@sunrise.edu',
    'parent.sun@parent.school.local',
    'STU-NOEMAIL',
  ]) {
    const res = await postJson('/api/v1/auth/forgot-password/send-otp', { identifier });
    assert.equal(res.status, 200, `Expected generic 200 for ${identifier}`);
    assert.ok(res.data.challengeToken, 'Dummy challengeToken should match real response shape');
    assert.equal(res.data.maskedEmail, undefined, 'No masked email may leak on anti-enumeration response');

    const badVerify = await postJson('/api/v1/auth/forgot-password/verify-otp', {
      challengeToken: res.data.challengeToken,
      otp: '123456',
    });
    assert.equal(badVerify.status, 400);
  }

  assert.equal(sentMails.length, initialCount, 'No OTP emails should be sent for non-eligible accounts');
});

test('Forgot Password resolves multi-school duplicate ID via 409 + schoolCode and handles full OTP -> Reset flow with hashed OTP, session revocation, and replay protection', async () => {
  resetRateLimitBucket();

  // Duplicate admissionNumber without schoolCode returns 409 requiresSchoolCode
  const ambigRes = await postJson('/api/v1/auth/forgot-password/send-otp', {
    identifier: 'dup-001',
  });
  assert.equal(ambigRes.status, 409);
  assert.equal(ambigRes.data.requiresSchoolCode, true);

  // Case-insensitive employee ID sends real OTP even if isEmailVerified was false
  const sendRes = await postJson('/api/v1/auth/forgot-password/send-otp', {
    identifier: 'emp-t01',
  });
  assert.equal(sendRes.status, 200);
  assert.ok(sendRes.data.challengeToken);

  const challengeRows = FallbackDb.find('authChallenges');
  const activeChallenge = challengeRows[challengeRows.length - 1];
  assert.ok(activeChallenge, 'AuthChallenge should be persisted');
  assert.equal(activeChallenge.otp, undefined, 'Plaintext OTP must never be stored in DB');

  const mail = sentMails[sentMails.length - 1];
  assert.equal(String(mail.to).toLowerCase(), 'meera.nair@sunrise.edu');
  const otp = extractOtpFromMail(mail);
  assert.match(otp || '', /^\d{6}$/, 'OTP email must contain 6-digit code');
  assert.notEqual(activeChallenge.otpHash, otp);

  // Challenge token must NOT authenticate protected API routes
  const meWithChallenge = await getJson('/api/v1/auth/me', {
    Authorization: `Bearer ${sendRes.data.challengeToken}`,
  });
  assert.equal(meWithChallenge.status, 401);

  // Immediate duplicate send respects cooldown (429)
  const cooldownRes = await postJson('/api/v1/auth/forgot-password/send-otp', {
    identifier: 'emp-t01',
  });
  assert.equal(cooldownRes.status, 429);
  assert.ok(cooldownRes.data.retryAfterSeconds > 0);

  // Wrong OTP decrements remainingAttempts without burning session on first typo
  const wrongOtpRes = await postJson('/api/v1/auth/forgot-password/verify-otp', {
    challengeToken: sendRes.data.challengeToken,
    otp: otp === '000000' ? '111111' : '000000',
  });
  assert.equal(wrongOtpRes.status, 401);
  assert.equal(wrongOtpRes.data.remainingAttempts, 4);

  // Correct OTP issues single-use resetToken
  const verifyRes = await postJson('/api/v1/auth/forgot-password/verify-otp', {
    challengeToken: sendRes.data.challengeToken,
    otp,
  });
  assert.equal(verifyRes.status, 200);
  assert.ok(verifyRes.data.resetToken);

  // OTP replay must fail
  const otpReplayRes = await postJson('/api/v1/auth/forgot-password/verify-otp', {
    challengeToken: sendRes.data.challengeToken,
    otp,
  });
  assert.equal(otpReplayRes.status, 400);

  // Weak password rejection preserves resetToken so user can correct password without redoing OTP
  const weakRes = await postJson('/api/v1/auth/forgot-password/reset', {
    resetToken: verifyRes.data.resetToken,
    newPassword: 'password123',
    confirmPassword: 'password123',
  });
  assert.equal(weakRes.status, 400);

  // Valid strong password reset succeeds
  const resetRes = await postJson('/api/v1/auth/forgot-password/reset', {
    resetToken: verifyRes.data.resetToken,
    newPassword: 'MeeraStrong#2026',
    confirmPassword: 'MeeraStrong#2026',
  });
  assert.equal(resetRes.status, 200);

  const updatedTeacher = FallbackDb.findById('users', teacherUser._id);
  assert.equal(await bcrypt.compare('MeeraStrong#2026', updatedTeacher.password), true);
  assert.equal(updatedTeacher.tempPassword, null, 'tempPassword must be cleared after reset');
  assert.equal(updatedTeacher.refreshToken, null, 'Existing refreshToken sessions must be revoked');
  assert.equal(updatedTeacher.isEmailVerified, true, 'Email verified upon OTP proof');

  // Reset token cannot be replayed
  const replayResetRes = await postJson('/api/v1/auth/forgot-password/reset', {
    resetToken: verifyRes.data.resetToken,
    newPassword: 'AnotherStrong#2027',
    confirmPassword: 'AnotherStrong#2027',
  });
  assert.equal(replayResetRes.status, 400);
});

test('Forgot Password enforces 5 wrong OTP attempts lockout', async () => {
  resetRateLimitBucket();
  const sendRes = await postJson('/api/v1/auth/forgot-password/send-otp', {
    identifier: 'rohan.a@sunrise.edu',
  });
  assert.equal(sendRes.status, 200);

  const realOtp = extractOtpFromMail(sentMails[sentMails.length - 1]);
  const badOtp = realOtp === '999999' ? '888888' : '999999';

  for (let i = 1; i <= 4; i += 1) {
    const attemptRes = await postJson('/api/v1/auth/forgot-password/verify-otp', {
      challengeToken: sendRes.data.challengeToken,
      otp: badOtp,
    });
    assert.equal(attemptRes.status, 401);
    assert.equal(attemptRes.data.remainingAttempts, 5 - i);
  }

  // 5th wrong attempt locks/consumes the challenge
  const fifthRes = await postJson('/api/v1/auth/forgot-password/verify-otp', {
    challengeToken: sendRes.data.challengeToken,
    otp: badOtp,
  });
  assert.equal(fifthRes.status, 429);
  assert.equal(fifthRes.data.challengeExpired, true);

  // Even the real OTP cannot be accepted after lockout
  const afterLockRes = await postJson('/api/v1/auth/forgot-password/verify-otp', {
    challengeToken: sendRes.data.challengeToken,
    otp: realOtp,
  });
  assert.equal(afterLockRes.status, 400);
});

test('Settings 2FA flow: enable with Email OTP, sign in with 2FA challenge, verify login OTP, and disable with password', async () => {
  resetRateLimitBucket();

  // 1. Login teacher (2FA currently disabled)
  const loginRes = await postJson('/api/v1/auth/login', {
    username: 'meera.nair@sunrise.edu',
    password: 'MeeraStrong#2026',
  });
  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.data.requiresTwoFactor, undefined);
  const accessToken = loginRes.data.accessToken;
  assert.ok(accessToken);

  const authHeaders = {
    Authorization: `Bearer ${accessToken}`,
    'x-school-id': SCHOOL_A,
  };

  // 2. Check initial 2FA status & verify teacher cannot toggle school-wide policy (RBAC 403)
  const statusRes = await getJson('/api/v1/profile/two-factor/status', authHeaders);
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.data.twoFactor.personalEnabled, false);
  assert.equal(statusRes.data.twoFactor.canManageSchoolPolicy, false);

  const forbiddenPolicyRes = await putJson(
    '/api/v1/profile/two-factor/school-policy',
    { enableTwoFactor: true },
    authHeaders
  );
  assert.equal(forbiddenPolicyRes.status, 403);

  // 3. Request setup OTP & enable personal Email 2FA (wrong OTP must return 400, not 401!)
  const sendSetupRes = await postJson(
    '/api/v1/profile/two-factor/send-otp',
    { action: 'enable' },
    authHeaders
  );
  assert.equal(sendSetupRes.status, 200);
  const setupOtp = extractOtpFromMail(sentMails[sentMails.length - 1]);
  assert.match(setupOtp || '', /^\d{6}$/);

  const badEnableOtp = await postJson(
    '/api/v1/profile/two-factor/enable',
    { challengeToken: sendSetupRes.data.challengeToken, otp: setupOtp === '111111' ? '222222' : '111111' },
    authHeaders
  );
  assert.equal(badEnableOtp.status, 400, 'Invalid OTP on authenticated enable must return 400 (no 401 logout loop)');

  const enableRes = await postJson(
    '/api/v1/profile/two-factor/enable',
    { challengeToken: sendSetupRes.data.challengeToken, otp: setupOtp },
    authHeaders
  );
  assert.equal(enableRes.status, 200);
  assert.equal(enableRes.data.twoFactorEnabled, true);
  assert.equal(Array.isArray(enableRes.data.backupCodes), true);
  assert.equal(enableRes.data.backupCodes.length, 8);

  // Backup codes are hashed on the user record (never stored in plaintext)
  const storedAfterEnable = FallbackDb.findById('users', teacherUser._id);
  assert.equal(storedAfterEnable.twoFactorBackupCodes.length, 8);
  assert.notEqual(
    storedAfterEnable.twoFactorBackupCodes[0].codeHash,
    enableRes.data.backupCodes[0]
  );

  // 4. Subsequent password login must return requiresTwoFactor + hasBackupCodes + NO accessToken
  const login2faStep1 = await postJson('/api/v1/auth/login', {
    username: 'meera.nair@sunrise.edu',
    password: 'MeeraStrong#2026',
  });
  assert.equal(login2faStep1.status, 200);
  assert.equal(login2faStep1.data.requiresTwoFactor, true);
  assert.equal(login2faStep1.data.hasBackupCodes, true);
  assert.equal(login2faStep1.data.accessToken, undefined, 'Must NEVER issue accessToken before 2FA OTP');
  assert.ok(login2faStep1.data.twoFactorToken);

  const loginOtp = extractOtpFromMail(sentMails[sentMails.length - 1]);
  assert.match(loginOtp || '', /^\d{6}$/);

  // TwoFactorToken must NOT work as Bearer token on /auth/me
  const probeMe = await getJson('/api/v1/auth/me', {
    Authorization: `Bearer ${login2faStep1.data.twoFactorToken}`,
  });
  assert.equal(probeMe.status, 401);

  // Immediate resend hits cooldown 429
  const immediateResend = await postJson('/api/v1/auth/login/resend-otp', {
    twoFactorToken: login2faStep1.data.twoFactorToken,
  });
  assert.equal(immediateResend.status, 429);

  // Verify 2FA OTP issues full session tokens & user.twoFactorEnabled = true
  const login2faStep2 = await postJson('/api/v1/auth/login/verify-otp', {
    twoFactorToken: login2faStep1.data.twoFactorToken,
    otp: loginOtp,
  });
  assert.equal(login2faStep2.status, 200);
  assert.ok(login2faStep2.data.accessToken);
  assert.equal(login2faStep2.data.user.twoFactorEnabled, true);

  // 4b. Login via single-use Backup Recovery Code (when email inbox is unavailable) & block replay
  const loginForBackup = await postJson('/api/v1/auth/login', {
    username: 'meera.nair@sunrise.edu',
    password: 'MeeraStrong#2026',
  });
  assert.equal(loginForBackup.status, 200);
  assert.equal(loginForBackup.data.hasBackupCodes, true);

  const wrongBackup = await postJson('/api/v1/auth/login/verify-backup-code', {
    twoFactorToken: loginForBackup.data.twoFactorToken,
    backupCode: 'ZZZZ-2222',
  });
  assert.equal(wrongBackup.status, 401);
  assert.equal(wrongBackup.data.remainingAttempts, 4);

  const firstBackupCode = enableRes.data.backupCodes[0];
  const backupOk = await postJson('/api/v1/auth/login/verify-backup-code', {
    twoFactorToken: loginForBackup.data.twoFactorToken,
    backupCode: firstBackupCode,
  });
  assert.equal(backupOk.status, 200);
  assert.ok(backupOk.data.accessToken);

  // Replaying spent backup code fails on next login challenge
  const loginReplayCheck = await postJson('/api/v1/auth/login', {
    username: 'meera.nair@sunrise.edu',
    password: 'MeeraStrong#2026',
  });
  const replayBackup = await postJson('/api/v1/auth/login/verify-backup-code', {
    twoFactorToken: loginReplayCheck.data.twoFactorToken,
    backupCode: firstBackupCode,
  });
  assert.equal(replayBackup.status, 401);

  // Regenerating backup codes requires valid password and returns 8 fresh codes
  const freshHeaders = {
    Authorization: `Bearer ${backupOk.data.accessToken}`,
    'x-school-id': SCHOOL_A,
  };
  const badRegen = await postJson(
    '/api/v1/profile/two-factor/backup-codes',
    { currentPassword: 'WrongPassword#99' },
    freshHeaders
  );
  assert.equal(badRegen.status, 400);
  const goodRegen = await postJson(
    '/api/v1/profile/two-factor/backup-codes',
    { currentPassword: 'MeeraStrong#2026' },
    freshHeaders
  );
  assert.equal(goodRegen.status, 200);
  assert.equal(goodRegen.data.backupCodes.length, 8);

  // Non-super-admin cannot call Super Admin email-change recovery flow (403)
  const forbiddenEmailChange = await postJson(
    '/api/v1/profile/two-factor/email/send-otp',
    { currentPassword: 'MeeraStrong#2026', newEmail: 'new.meera@sunrise.edu' },
    freshHeaders
  );
  assert.equal(forbiddenEmailChange.status, 403);

  // 5. Disable personal 2FA with wrong password fails 400 (not 401); valid password succeeds 200
  const wrongDisable = await postJson(
    '/api/v1/profile/two-factor/disable',
    { currentPassword: 'WrongPassword#99' },
    freshHeaders
  );
  assert.equal(wrongDisable.status, 400);

  const disableOk = await postJson(
    '/api/v1/profile/two-factor/disable',
    { currentPassword: 'MeeraStrong#2026' },
    freshHeaders
  );
  assert.equal(disableOk.status, 200);
  assert.equal(disableOk.data.twoFactorEnabled, false);

  // 6. Re-enable and then disable via Email OTP verification
  resetRateLimitBucket();
  const reSend = await postJson('/api/v1/profile/two-factor/send-otp', { action: 'enable' }, freshHeaders);
  assert.equal(reSend.status, 200);
  const reEnableOtp = extractOtpFromMail(sentMails[sentMails.length - 1]);
  const reEnable = await postJson(
    '/api/v1/profile/two-factor/enable',
    { challengeToken: reSend.data.challengeToken, otp: reEnableOtp },
    freshHeaders
  );
  assert.equal(reEnable.status, 200);

  const disOtpSend = await postJson('/api/v1/profile/two-factor/send-otp', { action: 'disable' }, freshHeaders);
  assert.equal(disOtpSend.status, 200);
  const disOtp = extractOtpFromMail(sentMails[sentMails.length - 1]);
  const disByOtp = await postJson(
    '/api/v1/profile/two-factor/disable',
    { challengeToken: disOtpSend.data.challengeToken, otp: disOtp },
    freshHeaders
  );
  assert.equal(disByOtp.status, 200);
  assert.equal(disByOtp.data.twoFactorEnabled, false);
});

test('School-wide mandatory 2FA enforces Email OTP login and fails closed when account has no deliverable email', async () => {
  resetRateLimitBucket();

  // Admin logs in and enables school-wide mandatory 2FA
  const adminLogin = await postJson('/api/v1/auth/login', {
    username: 'admin.aarav@sunrise.edu',
    password: 'AdminPass#2026',
  });
  assert.equal(adminLogin.status, 200);
  const adminHeaders = {
    Authorization: `Bearer ${adminLogin.data.accessToken}`,
    'x-school-id': SCHOOL_A,
  };

  const policyRes = await putJson(
    '/api/v1/profile/two-factor/school-policy',
    { enableTwoFactor: true },
    adminHeaders
  );
  assert.equal(policyRes.status, 200);
  assert.equal(policyRes.data.schoolPolicyEnabled, true);
  assert.ok(policyRes.data.accountsWithoutEmailCount >= 1, 'Should warn about no-email accounts');

  // Student A in SCHOOL_A with email gets 2FA challenge even though personal twoFactorEnabled is false
  const studentALogin = await postJson('/api/v1/auth/login', {
    username: 'DUP-001',
    password: 'StudentPass#11',
    schoolCode: 'SUN1',
  });
  assert.equal(studentALogin.status, 200);
  assert.equal(studentALogin.data.requiresTwoFactor, true);
  const otp = extractOtpFromMail(sentMails[sentMails.length - 1]);
  const studentVerify = await postJson('/api/v1/auth/login/verify-otp', {
    twoFactorToken: studentALogin.data.twoFactorToken,
    otp,
  });
  assert.equal(studentVerify.status, 200);
  assert.ok(studentVerify.data.accessToken);
  assert.equal(studentVerify.data.user.schoolTwoFactorEnabled, true);

  // Student in SCHOOL_A with NO email fails closed (403) instead of bypassing 2FA
  const noEmailLogin = await postJson('/api/v1/auth/login', {
    username: 'STU-NOEMAIL',
    password: 'StudentPass#11',
  });
  assert.equal(noEmailLogin.status, 403);
  assert.match(noEmailLogin.data.message, /no valid email/i);

  // Student B in SCHOOL_B is unaffected because school-wide 2FA is isolated per tenant
  const studentBLogin = await postJson('/api/v1/auth/login', {
    username: 'DUP-001',
    password: 'StudentPass#11',
    schoolCode: 'RIV2',
  });
  assert.equal(studentBLogin.status, 200);
  assert.equal(studentBLogin.data.requiresTwoFactor, undefined);
  assert.ok(studentBLogin.data.accessToken);
});

test('Ambiguous multi-school login reports 429 isLocked if the matching password account is locked', async () => {
  resetRateLimitBucket();

  // Trigger lockout on studentB in SCHOOL_B using wrong passwords with schoolCode
  for (let i = 0; i < 3; i += 1) {
    await postJson('/api/v1/auth/login', {
      username: 'DUP-001',
      password: 'WrongStudentPassword',
      schoolCode: 'RIV2',
    });
  }

  // Temporarily change studentB password so only studentB matches 'UniqueLocked#99'
  const uniqueHash = await bcrypt.hash('UniqueLocked#99', 10);
  FallbackDb.update('students', studentB._id, { password: uniqueHash });

  // Login WITHOUT schoolCode using matching password should return 429 isLocked (not 409)
  const lockedRes = await postJson('/api/v1/auth/login', {
    username: 'DUP-001',
    password: 'UniqueLocked#99',
  });
  assert.equal(lockedRes.status, 429);
  assert.equal(lockedRes.data.isLocked, true);
});

test('School Super Admin can recover from lost email via backup code + password-verified OTP sent to NEW email, syncing School primaryAdmin & contactEmail', async () => {
  resetRateLimitBucket();

  // Disable school-wide 2FA mandate or generate backup codes for Super Admin and verify backup recovery + email change
  const { generateBackupRecoveryCodes, saveBackupRecoveryCodes } = await import(
    '../services/authOtpService.js'
  );
  const { plaintextCodes, hashedEntries } = generateBackupRecoveryCodes(superAdminUser._id, 4);
  await saveBackupRecoveryCodes({
    schoolId: SCHOOL_A,
    userId: superAdminUser._id,
    targetModel: 'User',
    hashedEntries,
  });

  // Super Admin lost access to old.founder@sunrise.edu, logs in with password + backup recovery code
  const saStep1 = await postJson('/api/v1/auth/login', {
    username: 'old.founder@sunrise.edu',
    password: 'AdminPass#2026',
  });
  assert.equal(saStep1.status, 200);
  assert.equal(saStep1.data.requiresTwoFactor, true);
  assert.equal(saStep1.data.hasBackupCodes, true);

  const saStep2 = await postJson('/api/v1/auth/login/verify-backup-code', {
    twoFactorToken: saStep1.data.twoFactorToken,
    backupCode: plaintextCodes[0],
  });
  assert.equal(saStep2.status, 200);
  assert.ok(saStep2.data.accessToken);

  const saHeaders = {
    Authorization: `Bearer ${saStep2.data.accessToken}`,
    'x-school-id': SCHOOL_A,
  };

  // Wrong current password rejects email change OTP (400)
  const wrongPwdEmail = await postJson(
    '/api/v1/profile/two-factor/email/send-otp',
    { currentPassword: 'WrongPassword#1', newEmail: 'new.founder@sunrise.edu' },
    saHeaders
  );
  assert.equal(wrongPwdEmail.status, 400);

  // Valid password sends OTP directly to NEW email (without needing access to old lost inbox)
  const sendNewOtp = await postJson(
    '/api/v1/profile/two-factor/email/send-otp',
    { currentPassword: 'AdminPass#2026', newEmail: 'New.Founder@Sunrise.edu' },
    saHeaders
  );
  assert.equal(sendNewOtp.status, 200);
  const emailChangeMail = sentMails[sentMails.length - 1];
  assert.equal(String(emailChangeMail.to).toLowerCase(), 'new.founder@sunrise.edu');
  const changeOtp = extractOtpFromMail(emailChangeMail);
  assert.match(changeOtp || '', /^\d{6}$/);

  // Confirm new email OTP & sync school contactEmail + primaryAdmin
  const confirmRes = await postJson(
    '/api/v1/profile/two-factor/email/verify',
    {
      challengeToken: sendNewOtp.data.challengeToken,
      otp: changeOtp,
      syncSchoolContactEmail: true,
    },
    saHeaders
  );
  assert.equal(confirmRes.status, 200);
  assert.equal(confirmRes.data.email, 'new.founder@sunrise.edu');
  assert.equal(confirmRes.data.syncedSchoolContactEmail, true);

  const refreshedUser = FallbackDb.findById('users', superAdminUser._id);
  const refreshedSchool = FallbackDb.findById('schools', SCHOOL_A);
  const refreshedSettings = FallbackDb.getSettings();
  assert.equal(refreshedUser.email, 'new.founder@sunrise.edu');
  assert.equal(refreshedUser.username, 'new.founder@sunrise.edu');
  assert.equal(refreshedSchool.primaryAdmin.email, 'new.founder@sunrise.edu');
  assert.equal(refreshedSchool.contactEmail, 'new.founder@sunrise.edu');
  assert.equal(refreshedSettings.contactEmail, 'new.founder@sunrise.edu');

  // Subsequent login with NEW Super Admin email delivers 2FA OTP to the NEW email
  const nextLogin = await postJson('/api/v1/auth/login', {
    username: 'new.founder@sunrise.edu',
    password: 'AdminPass#2026',
  });
  assert.equal(nextLogin.status, 200);
  assert.equal(nextLogin.data.requiresTwoFactor, true);
  assert.equal(
    String(sentMails[sentMails.length - 1].to).toLowerCase(),
    'new.founder@sunrise.edu'
  );
});
