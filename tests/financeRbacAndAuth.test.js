import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const basename = fileURLToPath(new URL('../uploads/fallback_db.json', import.meta.url));
const originalFs = {
  existsSync: fs.existsSync,
  readFileSync: fs.readFileSync,
  writeFileSync: fs.writeFileSync,
  renameSync: fs.renameSync,
};
const memFiles = new Map();
const isFallbackTarget = (value) => typeof value === 'string' && value.startsWith(basename);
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

const { FallbackDb } = await import('../services/dbFallback.js');
const tenantContext = (await import('../utils/tenantContext.js')).default;
const { DEFAULT_ROLE_PERMISSIONS, getDefaultRolePermissions } = await import('../config/defaultRolePermissions.js');
const { resolveRoleConfig, allowsRoleAccess, normalizeRole } = await import('../services/roleAccessService.js');
const { generateTokens, protect } = await import('../middleware/auth.js');
const { tenantMiddleware } = await import('../middleware/tenant.js');
const { login, refresh } = await import('../controllers/authController.js');
const financeRoutes = (await import('../routes/financeRoutes.js')).default;

const schoolId = 'SCH-RBAC-01';
const school = FallbackDb.create('schools', {
  _id: schoolId,
  schoolId,
  schoolName: 'RGES Role Test Academy',
  schoolCode: 'RBAC1',
  status: 'active',
  disabledModules: [],
});
const session = FallbackDb.create('academicSessions', {
  schoolId,
  sessionName: '2026-27',
  startDate: '2026-04-01T00:00:00.000Z',
  endDate: '2027-03-31T23:59:59.000Z',
  isCurrent: true,
  status: 'active',
});
const sessionId = session._id;
assert.ok(school.schoolId === schoolId);
FallbackDb.create('schoolCurricula', {
  schoolId,
  startClassName: 'CLASS_1',
  endClassName: 'CLASS_10',
  classNames: ['CLASS_1', 'CLASS_2', 'CLASS_3', 'CLASS_4', 'CLASS_5'],
});

test.after(() => {
  Object.assign(fs, originalFs);
});

test('Role permissions: only super-admin, school-admin, principal, accountant/finance, and student have default fees module', () => {
  const allowedDefaultFeesRoles = ['super-admin', 'school-admin', 'principal', 'accountant', 'student'];
  for (const role of Object.keys(DEFAULT_ROLE_PERMISSIONS)) {
    const cfg = resolveRoleConfig(role);
    const hasFees = allowsRoleAccess(cfg, 'fees');
    if (allowedDefaultFeesRoles.includes(role)) {
      assert.equal(hasFees, true, `${role} should have fees access by default`);
    } else {
      assert.equal(hasFees, false, `${role} should NOT have fees access by default`);
    }
  }

  assert.equal(normalizeRole('finance'), 'accountant');
  assert.equal(normalizeRole('admin'), 'school-admin');
  assert.equal(getDefaultRolePermissions('finance')?.role, 'accountant');

  // Button-level separation
  const studentCfg = resolveRoleConfig('student');
  assert.equal(allowsRoleAccess(studentCfg, 'fees', 'PAY_ONLINE_FEE'), true);
  assert.equal(allowsRoleAccess(studentCfg, 'fees', 'COLLECT_FEE'), false);
  assert.equal(allowsRoleAccess(studentCfg, 'fees', 'EDIT_FEE_RECORD'), false);
  assert.equal(allowsRoleAccess(studentCfg, 'fees', 'ADD_EXPENSE'), false);
  assert.equal(allowsRoleAccess(studentCfg, 'fees', 'EXPORT_FINANCE'), false);

  const principalCfg = resolveRoleConfig('principal');
  assert.equal(allowsRoleAccess(principalCfg, 'fees', 'COLLECT_FEE'), true);
  assert.equal(allowsRoleAccess(principalCfg, 'fees', 'EXPORT_FINANCE'), true);
  assert.equal(allowsRoleAccess(principalCfg, 'fees', 'EDIT_FEE_RECORD'), false);
  assert.equal(allowsRoleAccess(principalCfg, 'fees', 'ADD_EXPENSE'), false);

  const accountantCfg = resolveRoleConfig('accountant');
  assert.equal(allowsRoleAccess(accountantCfg, 'fees', 'COLLECT_FEE'), true);
  assert.equal(allowsRoleAccess(accountantCfg, 'fees', 'EDIT_FEE_RECORD'), true);
  assert.equal(allowsRoleAccess(accountantCfg, 'fees', 'ADD_EXPENSE'), true);
  assert.equal(allowsRoleAccess(accountantCfg, 'fees', 'EXPORT_FINANCE'), true);
});

test('Student login works even with expired accountExpiryDate (no ParallelSaveError) and finance RBAC blocks non-authorized routes', async () => {
  const student = FallbackDb.create('students', {
    schoolId,
    sessionId,
    name: 'Jiya Test',
    admissionNumber: 'STD-RBAC-001',
    email: 'jiya.test@example.com',
    class: 'Nursery',
    section: 'Section A',
    role: 'student',
    status: 'active',
    password: 'Pass@123',
    accountExpiryDate: '2020-01-01T00:00:00.000Z',
  });

  const otherStudent = FallbackDb.create('students', {
    schoolId,
    sessionId,
    name: 'Other Student',
    admissionNumber: 'STD-RBAC-002',
    email: 'other.test@example.com',
    class: 'CLASS_1',
    role: 'student',
    status: 'active',
    password: 'Pass@123',
  });

  const directorUser = FallbackDb.create('users', {
    schoolId,
    role: 'director',
    name: 'Director Denied',
    username: 'director.denied',
  });

  const principalUser = FallbackDb.create('users', {
    schoolId,
    role: 'principal',
    name: 'Principal Allowed',
    username: 'principal.ok',
  });

  const financeUser = FallbackDb.create('users', {
    schoolId,
    role: 'accountant',
    name: 'Finance Officer',
    username: 'finance.ok',
  });

  // Verify controller login succeeds cleanly for student
  let loginStatus = 200;
  let loginBody = null;
  await login(
    {
      body: { username: 'jiya.test@example.com', password: 'Pass@123' },
      headers: { 'user-agent': 'test-runner' },
      ip: '127.0.0.1',
    },
    {
      cookie() { return this; },
      clearCookie() { return this; },
      status(code) { loginStatus = code; return this; },
      json(payload) { loginBody = payload; return this; },
    }
  );
  assert.equal(loginStatus, 200);
  assert.equal(loginBody?.success, true);
  assert.equal(loginBody?.user?.role, 'student');

  const app = express();
  app.use(express.json());
  app.use('/api/v1/finance', (r, _s, next) => {
    r.schoolId = schoolId;
    tenantContext.run({ schoolId, user: r.user }, next);
  }, financeRoutes);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const studentToken = generateTokens({ ...student, role: 'student', schoolId }).accessToken;
    const directorToken = generateTokens(directorUser).accessToken;
    const principalToken = generateTokens(principalUser).accessToken;
    const financeToken = generateTokens(financeUser).accessToken;

    // Director has NO fees access by default -> 403
    const dirRes = await fetch(`${baseUrl}/api/v1/finance/dashboard`, {
      headers: { Authorization: `Bearer ${directorToken}`, 'x-school-id': schoolId },
    });
    assert.equal(dirRes.status, 403, 'Director should be denied fees dashboard by default');

    // Student CANNOT access staff dashboard, directory, concessions, expenses, misc-income, or sibling ledger -> 403
    for (const staffPath of ['/dashboard', '/directory', '/concessions', '/expenses', '/misc-income']) {
      const res = await fetch(`${baseUrl}/api/v1/finance${staffPath}`, {
        headers: { Authorization: `Bearer ${studentToken}`, 'x-school-id': schoolId },
      });
      assert.equal(res.status, 403, `Student must be blocked from ${staffPath}`);
    }

    const otherLedgerRes = await fetch(`${baseUrl}/api/v1/finance/students/${otherStudent._id}/ledger`, {
      headers: { Authorization: `Bearer ${studentToken}`, 'x-school-id': schoolId },
    });
    assert.equal(otherLedgerRes.status, 403, 'Student cannot access another student ledger');

    // Student CAN access own /my-fees -> 200
    const myFeesRes = await fetch(`${baseUrl}/api/v1/finance/my-fees`, {
      headers: { Authorization: `Bearer ${studentToken}`, 'x-school-id': schoolId },
    });
    assert.equal(myFeesRes.status, 200, 'Student can access /my-fees');

    // Principal CAN access dashboard, CANNOT create expense by default
    const prinDash = await fetch(`${baseUrl}/api/v1/finance/dashboard`, {
      headers: { Authorization: `Bearer ${principalToken}`, 'x-school-id': schoolId },
    });
    assert.equal(prinDash.status, 200);

    const prinExp = await fetch(`${baseUrl}/api/v1/finance/expenses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${principalToken}`, 'x-school-id': schoolId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Test', amount: 100 }),
    });
    assert.equal(prinExp.status, 403, 'Principal cannot record expenses without ADD_EXPENSE permission');

    // Finance / Accountant CAN record expense
    const finExp = await fetch(`${baseUrl}/api/v1/finance/expenses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${financeToken}`, 'x-school-id': schoolId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Chalk & Markers', amount: 450, category: 'Supplies', paymentMethod: 'Cash' }),
    });
    assert.equal(finExp.status, 201, 'Finance/Accountant can record expenses');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Tenant middleware + protect allow canonical/alias school casing, reject other-school headers with 403, and refresh includes school metadata', async () => {
  FallbackDb.create('schools', {
    _id: 'OTHER-SCH',
    schoolId: 'OTHER-SCH',
    schoolName: 'Other School',
    schoolCode: 'OTH1',
    status: 'active',
    disabledModules: [],
  });

  const admin = FallbackDb.create('users', {
    schoolId,
    name: 'Tenant Sync Admin',
    username: 'tenant.admin@example.com',
    email: 'tenant.admin@example.com',
    role: 'school-admin',
    password: 'Secret',
    status: 'active',
  });

  const tokens = generateTokens({ ...admin, schoolId: schoolId.toLowerCase() });
  FallbackDb.update('users', admin._id, { refreshToken: tokens.refreshToken });

  const app = express();
  app.use(express.json());
  app.use('/api/v1', tenantMiddleware);
  app.get('/api/v1/test-tenant', protect, (req, res) => {
    res.json({ success: true, schoolId: req.schoolId });
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const lowercaseMatch = await fetch(`${baseUrl}/api/v1/test-tenant`, {
      headers: { Authorization: `Bearer ${tokens.accessToken}`, 'x-school-id': schoolId.toLowerCase() },
    });
    assert.equal(lowercaseMatch.status, 200);

    const aliasMatch = await fetch(`${baseUrl}/api/v1/test-tenant`, {
      headers: { Authorization: `Bearer ${tokens.accessToken}`, 'x-school-id': 'RBAC1' },
    });
    assert.equal(aliasMatch.status, 200);

    const mismatch = await fetch(`${baseUrl}/api/v1/test-tenant`, {
      headers: { Authorization: `Bearer ${tokens.accessToken}`, 'x-school-id': 'OTHER-SCH' },
    });
    assert.equal(mismatch.status, 403);
    const mismatchJson = await mismatch.json();
    assert.match(mismatchJson.message, /does not belong to this school/i);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  let refreshStatus = 200;
  let refreshBody = null;
  await refresh(
    { cookies: { refreshToken: tokens.refreshToken } },
    {
      cookie() { return this; },
      status(code) { refreshStatus = code; return this; },
      json(payload) { refreshBody = payload; return this; },
    }
  );
  assert.equal(refreshStatus, 200);
  assert.equal(refreshBody?.schoolId, schoolId);
  assert.equal(refreshBody?.school?.schoolId, schoolId);
  assert.ok(refreshBody?.accessToken);
});
