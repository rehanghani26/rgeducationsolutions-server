import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';

// Isolate fallback persistence in memory so existing data and MongoDB are untouched.
const basename = fileURLToPath(new URL('../uploads/fallback_db.json', import.meta.url));
const original = {
  existsSync: fs.existsSync,
  readFileSync: fs.readFileSync,
  writeFileSync: fs.writeFileSync,
  renameSync: fs.renameSync,
};
const matches = (value) => typeof value === 'string' && value.startsWith(basename);
const files = new Map();
fs.existsSync = (file) => (matches(file) ? files.has(file) : original.existsSync(file));
fs.readFileSync = (file, ...args) => (matches(file) ? files.get(file) : original.readFileSync(file, ...args));
fs.writeFileSync = (file, value, ...args) => (matches(file) ? files.set(file, value) : original.writeFileSync(file, value, ...args));
fs.renameSync = (file, target) => {
  if (!matches(target)) return original.renameSync(file, target);
  files.set(target, files.get(file));
  files.delete(file);
};

let server;
try {
  const { FallbackDb } = await import('../services/dbFallback.js');
  const { generateTokens } = await import('../middleware/auth.js');
  const { resolveRoleConfig, saveRolePermission } = await import('../services/roleAccessService.js');
  const { default: profileRoutes } = await import('../routes/profileRoutes.js');
  const { listUserNotifications } = await import('../services/notificationService.js');
  const { default: tenantContext } = await import('../utils/tenantContext.js');

  const schoolA = 'PWD_SCHOOL_A';
  const schoolB = 'PWD_SCHOOL_B';

  const accountsA = {
    superAdmin: {
      _id: 'sa-a',
      id: 'sa-a',
      schoolId: schoolA,
      name: 'Director A',
      username: 'director.a',
      email: 'director@a.edu',
      role: 'super-admin',
      password: 'old-sa-password',
      tempPassword: 'old-sa-password',
      isActive: true,
    },
    schoolAdmin: {
      _id: 'adm-a',
      id: 'adm-a',
      schoolId: schoolA,
      name: 'School Admin A',
      username: 'admin.a',
      email: 'admin@a.edu',
      role: 'school-admin',
      employeeId: 'EMP-001',
      password: 'old-admin-password',
      tempPassword: 'old-admin-password',
      isActive: true,
    },
    principal: {
      _id: 'pri-a',
      id: 'pri-a',
      schoolId: schoolA,
      name: 'Principal A',
      username: 'principal.a',
      email: 'principal@a.edu',
      role: 'principal',
      employeeId: 'EMP-002',
      password: 'old-principal-password',
      tempPassword: 'old-principal-password',
      isActive: true,
    },
    teacher: {
      _id: 'tch-a',
      id: 'tch-a',
      schoolId: schoolA,
      name: 'Maya Teacher',
      username: 'maya.teacher',
      email: 'maya@a.edu',
      role: 'teacher',
      employeeId: 'TCH-101',
      designation: 'Senior Math Teacher',
      department: 'Mathematics',
      password: 'old-teacher-password',
      tempPassword: 'old-teacher-password',
      isActive: true,
    },
    accountant: {
      _id: 'acc-a',
      id: 'acc-a',
      schoolId: schoolA,
      name: 'Ravi Accountant',
      username: 'ravi.acc',
      email: 'ravi@a.edu',
      role: 'accountant',
      employeeId: 'ACC-01',
      password: 'old-acc-password',
      tempPassword: 'old-acc-password',
      isActive: true,
    },
    customDelegate: {
      _id: 'cust-a',
      id: 'cust-a',
      schoolId: schoolA,
      name: 'IT Coordinator',
      username: 'it.coord',
      email: 'it@a.edu',
      role: 'custom-it-admin',
      employeeId: 'IT-01',
      password: 'old-it-password',
      tempPassword: 'old-it-password',
      isActive: true,
    },
  };

  for (const user of Object.values(accountsA)) {
    FallbackDb.create('users', user);
  }

  const studentA = FallbackDb.create('students', {
    _id: 'stu-a',
    id: 'stu-a',
    schoolId: schoolA,
    name: 'Aarav Student',
    admissionNumber: 'ADM-2026-001',
    email: 'aarav@a.edu',
    className: 'Class 10',
    sectionName: 'A',
    role: 'student',
    password: 'old-student-password',
    tempPassword: 'old-student-password',
    failedLoginAttempts: 3,
    lockUntil: new Date(Date.now() + 60000).toISOString(),
    status: 'active',
  });

  const superAdminB = FallbackDb.create('users', {
    _id: 'sa-b',
    id: 'sa-b',
    schoolId: schoolB,
    name: 'Director B',
    username: 'director.b',
    email: 'director@b.edu',
    role: 'super-admin',
    password: 'sa-b-password',
    tempPassword: 'sa-b-password',
    isActive: true,
  });

  await saveRolePermission(
    schoolA,
    'custom-it-admin',
    {
      name: 'IT Admin',
      modules: ['dashboard', 'profile', 'settings'],
      buttons: ['CHANGE_OWN_PASSWORD', 'REQUEST_PASSWORD_RESET', 'REVIEW_PASSWORD_REQUESTS', 'DIRECT_PASSWORD_RESET'],
      viewScope: 'school_wide',
      isCustomized: true,
    },
    { create: true, custom: true }
  );

  // Verify role configs via roleAccessService
  const studentPolicy = resolveRoleConfig('student');
  assert.equal(studentPolicy.buttons.includes('REQUEST_PASSWORD_RESET'), true);
  assert.equal(studentPolicy.buttons.includes('REVIEW_PASSWORD_REQUESTS'), false);
  assert.equal(studentPolicy.buttons.includes('DIRECT_PASSWORD_RESET'), false);

  const principalPolicy = resolveRoleConfig('principal');
  assert.equal(principalPolicy.buttons.includes('REVIEW_PASSWORD_REQUESTS'), true);
  assert.equal(principalPolicy.buttons.includes('DIRECT_PASSWORD_RESET'), true);
  assert.equal(principalPolicy.buttons.includes('CHANGE_OWN_PASSWORD'), true);

  const teacherPolicy = resolveRoleConfig('teacher');
  assert.equal(teacherPolicy.buttons.includes('CHANGE_OWN_PASSWORD'), true);
  assert.equal(teacherPolicy.buttons.includes('REQUEST_PASSWORD_RESET'), true);
  assert.equal(teacherPolicy.buttons.includes('REVIEW_PASSWORD_REQUESTS'), false);
  assert.equal(teacherPolicy.buttons.includes('DIRECT_PASSWORD_RESET'), false);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const headerSchool = req.headers['x-school-id'];
    if (headerSchool) req.tenant = { schoolId: String(headerSchool).toUpperCase() };
    next();
  });
  app.use('/api/v1/profile', profileRoutes);

  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/api/v1/profile`;

  const tokenFor = (account) => generateTokens(account).accessToken;

  async function apiCall(method, routePath, account, body) {
    const res = await fetch(`${baseUrl}${routePath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenFor(account)}`,
        'x-school-id': account.schoolId,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json();
    return { status: res.status, json };
  }

  // 1. Express route ordering: GET /password-change-requests works for ALL roles (never shadowed by /:id)
  const initialStudentList = await apiCall('GET', '/password-change-requests', studentA);
  assert.equal(initialStudentList.status, 200);
  assert.deepEqual(initialStudentList.json.requests, []);

  // 2. Student submits password change request -> enriched & password stripped from response
  const stuSubmit = await apiCall('POST', '/password-change-request', studentA, {
    newPassword: 'StudentNew#2026',
    notes: 'Forgot my portal password',
  });
  assert.equal(stuSubmit.status, 201);
  assert.equal(stuSubmit.json.request.userRole, 'student');
  assert.equal(stuSubmit.json.request.admissionNumber, 'ADM-2026-001');
  assert.equal(stuSubmit.json.request.className, 'Class 10');
  assert.equal(stuSubmit.json.request.sectionName, 'A');
  assert.equal(stuSubmit.json.request.requestedPassword, undefined);
  assert.equal(stuSubmit.json.request.hasRequestedPassword, true);
  const firstReqId = stuSubmit.json.request.id;

  // 3. Duplicate pending request is rejected cleanly
  const dupSubmit = await apiCall('POST', '/password-change-request', studentA, {
    newPassword: 'AnotherNew#2026',
    notes: 'Second request',
  });
  assert.equal(dupSubmit.status, 409);

  // 4. Student can cancel their own pending request, then concurrent double-submit still creates only 1 active request
  const cancelRes = await apiCall('PATCH', `/password-change-requests/${firstReqId}/cancel`, studentA);
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.json.request.status, 'cancelled');

  const [concurrentA, concurrentB] = await Promise.all([
    apiCall('POST', '/password-change-request', studentA, {
      newPassword: 'StudentFinal#2026',
      notes: 'Need fresh login access',
    }),
    apiCall('POST', '/password-change-request', studentA, {
      newPassword: 'StudentFinal#2026',
      notes: 'Duplicate click race',
    }),
  ]);
  const statuses = [concurrentA.status, concurrentB.status].sort();
  assert.deepEqual(statuses, [201, 409]);
  const stuSubmit2 = concurrentA.status === 201 ? concurrentA : concurrentB;
  const stuReq2Id = stuSubmit2.json.request.id;

  // 5. Teacher cannot view student requests or approve/reject requests or search resettable accounts
  const teacherList = await apiCall('GET', '/password-change-requests', accountsA.teacher);
  assert.equal(teacherList.status, 200);
  assert.equal(teacherList.json.requests.length, 0);

  const teacherReviewAttempt = await apiCall(
    'PATCH',
    `/password-change-requests/${stuReq2Id}/review`,
    accountsA.teacher,
    { action: 'approve', adminNotes: 'Unauthorized' }
  );
  assert.equal(teacherReviewAttempt.status, 403);

  const teacherSearchAttempt = await apiCall('GET', '/resettable-accounts?search=Aarav', accountsA.teacher);
  assert.equal(teacherSearchAttempt.status, 403);

  // 6. Multi-tenant isolation: School B Super Admin cannot see or approve School A requests
  const schoolBList = await apiCall('GET', '/password-change-requests', superAdminB);
  assert.equal(schoolBList.status, 200);
  assert.equal(schoolBList.json.requests.length, 0);

  const schoolBReview = await apiCall(
    'PATCH',
    `/password-change-requests/${stuReq2Id}/review`,
    superAdminB,
    { action: 'approve', adminNotes: 'Cross tenant' }
  );
  assert.equal(schoolBReview.status, 404);

  // 7. Principal approves student request -> Student collection record updates and unlocks!
  const principalList = await apiCall('GET', '/password-change-requests', accountsA.principal);
  assert.equal(principalList.status, 200);
  assert.equal(principalList.json.requests.length, 2);
  const principalPendingList = await apiCall('GET', '/password-change-requests?status=pending', accountsA.principal);
  assert.equal(principalPendingList.status, 200);
  assert.equal(principalPendingList.json.requests.length, 1);
  assert.equal(principalPendingList.json.requests[0].canApproveOrReject, true);

  const principalApprove = await apiCall(
    'PATCH',
    `/password-change-requests/${stuReq2Id}/review`,
    accountsA.principal,
    { action: 'approve', adminNotes: 'Verified with class teacher' }
  );
  assert.equal(principalApprove.status, 200);
  assert.equal(principalApprove.json.request.status, 'approved');
  assert.equal(principalApprove.json.request.hasRequestedPassword, false);

  const updatedStudent = FallbackDb.findById('students', 'stu-a');
  assert.equal(updatedStudent.password, 'StudentFinal#2026');
  assert.equal(updatedStudent.tempPassword, 'StudentFinal#2026');
  assert.equal(updatedStudent.failedLoginAttempts, 0);
  assert.equal(updatedStudent.lockUntil, null);

  // 8. Staff (Teacher) submits request -> School Admin approves -> User password updated
  const tchSubmit = await apiCall('POST', '/password-change-request', accountsA.teacher, {
    newPassword: 'TeacherNew#2026',
    notes: 'Routine security rotation',
  });
  assert.equal(tchSubmit.status, 201);
  assert.equal(tchSubmit.json.request.employeeId, 'TCH-101');
  assert.equal(tchSubmit.json.request.department, 'Mathematics');

  const tchReqId = tchSubmit.json.request.id;
  const adminApproveTch = await apiCall(
    'PATCH',
    `/password-change-requests/${tchReqId}/review`,
    accountsA.schoolAdmin,
    { action: 'approve', adminNotes: 'Approved' }
  );
  assert.equal(adminApproveTch.status, 200);
  assert.equal(FallbackDb.findById('users', 'tch-a').password, 'TeacherNew#2026');

  // 9. Role hierarchy & anti-self-approval checks:
  // Principal submits a request:
  const priSubmit = await apiCall('POST', '/password-change-request', accountsA.principal, {
    newPassword: 'PrincipalNew#2026',
    notes: 'Password update',
  });
  assert.equal(priSubmit.status, 201);
  const priReqId = priSubmit.json.request.id;

  // Principal CANNOT approve own request
  const selfApprove = await apiCall(
    'PATCH',
    `/password-change-requests/${priReqId}/review`,
    accountsA.principal,
    { action: 'approve' }
  );
  assert.equal(selfApprove.status, 403);

  // Delegated custom IT role (rank 35 < principal rank 70) CANNOT see or approve Principal request
  const customItList = await apiCall('GET', '/password-change-requests', accountsA.customDelegate);
  assert.equal(customItList.status, 200);
  assert.equal(customItList.json.requests.some((r) => r.id === priReqId), false);

  const customApprovePri = await apiCall(
    'PATCH',
    `/password-change-requests/${priReqId}/review`,
    accountsA.customDelegate,
    { action: 'approve' }
  );
  assert.equal(customApprovePri.status, 403);

  // School Admin (rank 80 > principal rank 70) CAN approve Principal request
  const adminApprovePri = await apiCall(
    'PATCH',
    `/password-change-requests/${priReqId}/review`,
    accountsA.schoolAdmin,
    { action: 'approve', adminNotes: 'Verified by School Admin' }
  );
  assert.equal(adminApprovePri.status, 200);
  assert.equal(FallbackDb.findById('users', 'pri-a').password, 'PrincipalNew#2026');

  // 10. Direct Reset Search & Hierarchy Checks:
  // Principal searches resettable accounts -> sees student, teacher, accountant, customDelegate; NEVER sees superAdmin or schoolAdmin
  const priAccounts = await apiCall('GET', '/resettable-accounts?accountType=all', accountsA.principal);
  assert.equal(priAccounts.status, 200);
  const priIds = priAccounts.json.accounts.map((a) => a.id);
  assert.equal(priIds.includes('stu-a'), true);
  assert.equal(priIds.includes('tch-a'), true);
  assert.equal(priIds.includes('acc-a'), true);
  assert.equal(priIds.includes('sa-a'), false);
  assert.equal(priIds.includes('adm-a'), false);
  assert.equal(priIds.includes('pri-a'), false);

  // School Admin cannot direct-reset Super Admin
  const adminResetSa = await apiCall('POST', '/direct-password-reset', accountsA.schoolAdmin, {
    targetUserId: 'sa-a',
    targetModel: 'User',
    newPassword: 'Hijack#2026',
  });
  assert.equal(adminResetSa.status, 403);

  // Principal CAN direct-reset Student AND Accountant
  const priResetStu = await apiCall('POST', '/direct-password-reset', accountsA.principal, {
    targetUserId: 'stu-a',
    targetModel: 'Student',
    newPassword: 'DirectStu#2026',
    forcePasswordChange: true,
    adminNotes: 'Parent called front desk',
  });
  assert.equal(priResetStu.status, 200);
  assert.equal(FallbackDb.findById('students', 'stu-a').password, 'DirectStu#2026');
  assert.equal(FallbackDb.findById('students', 'stu-a').forcePasswordChange, true);

  const priResetAcc = await apiCall('POST', '/direct-password-reset', accountsA.principal, {
    targetUserId: 'acc-a',
    targetModel: 'User',
    newPassword: 'DirectAcc#2026',
    adminNotes: 'Accountant credential reset',
  });
  assert.equal(priResetAcc.status, 200);
  assert.equal(FallbackDb.findById('users', 'acc-a').password, 'DirectAcc#2026');

  // 11. Super Admin changes own password via PATCH /change-password
  const wrongSelf = await apiCall('PATCH', '/change-password', accountsA.superAdmin, {
    currentPassword: 'wrong-password',
    newPassword: 'SuperNew#2026',
  });
  assert.equal(wrongSelf.status, 401);

  const rightSelf = await apiCall('PATCH', '/change-password', accountsA.superAdmin, {
    currentPassword: 'old-sa-password',
    newPassword: 'SuperNew#2026',
  });
  assert.equal(rightSelf.status, 200);
  assert.equal(FallbackDb.findById('users', 'sa-a').password, 'SuperNew#2026');
  assert.equal(FallbackDb.findById('users', 'sa-a').tempPassword, 'SuperNew#2026');

  // 12. Accountant submits a request and Principal rejects it -> password must NOT change
  const accSubmit = await apiCall('POST', '/password-change-request', accountsA.accountant, {
    newPassword: 'RejectedAcc#2026',
    notes: 'Testing rejection flow',
  });
  assert.equal(accSubmit.status, 201);
  const accReqId = accSubmit.json.request.id;

  const priRejectAcc = await apiCall(
    'PATCH',
    `/password-change-requests/${accReqId}/review`,
    accountsA.principal,
    { action: 'reject', adminNotes: 'Identity not confirmed' }
  );
  assert.equal(priRejectAcc.status, 200);
  assert.equal(priRejectAcc.json.request.status, 'rejected');
  assert.equal(FallbackDb.findById('users', 'acc-a').password, 'DirectAcc#2026');

  // 13. Super Admin sees all school A requests in history (and none from school B)
  await tenantContext.run({ schoolId: schoolA }, async () => {
    const saHistory = await apiCall('GET', '/password-change-requests', accountsA.superAdmin);
    assert.equal(saHistory.status, 200);
    assert.equal(saHistory.json.stats.total, 7);
    assert.equal(saHistory.json.stats.approved, 5);
    assert.equal(saHistory.json.stats.rejected, 1);
    assert.equal(saHistory.json.stats.cancelled, 1);
    assert.equal(saHistory.json.requests.every((r) => r.requestedPassword === undefined), true);
  });

  // 14. Password & Security notifications respect role hierarchy, ownership, privacy, and school isolation
  const listSecurityNotifs = async (account) => {
    const res = await listUserNotifications(
      { schoolId: account.schoolId, user: account },
      { module: 'security', limit: 100 }
    );
    return res.notifications || [];
  };

  const leakedSecrets = [
    'StudentNew#2026',
    'StudentFinal#2026',
    'AnotherNew#2026',
    'TeacherNew#2026',
    'PrincipalNew#2026',
    'DirectStu#2026',
    'DirectAcc#2026',
    'SuperNew#2026',
    'RejectedAcc#2026',
  ];

  const allSecurityRows = FallbackDb.find('notifications') || [];
  assert.equal(allSecurityRows.length > 0, true);
  for (const row of allSecurityRows) {
    assert.equal(row.module, 'security');
    assert.equal(row.type, 'security');
    assert.equal(row.actionUrl, '/settings/password-security');
    const serialized = JSON.stringify(row);
    for (const secret of leakedSecrets) {
      assert.equal(serialized.includes(secret), false, `Secret ${secret} must not leak in notification`);
    }
  }

  const saNotifs = await listSecurityNotifs(accountsA.superAdmin);
  assert.equal(
    saNotifs.some((n) => n.eventKey === 'security.password_changed'),
    true
  );
  assert.equal(
    saNotifs.some(
      (n) => n.eventKey === 'security.password_request.submitted' && n.metadata?.requesterRole === 'principal'
    ),
    true
  );
  assert.equal(
    saNotifs.some(
      (n) => n.eventKey === 'security.password_request.cancelled' && n.metadata?.requesterRole === 'student'
    ),
    true
  );

  const admNotifs = await listSecurityNotifs(accountsA.schoolAdmin);
  assert.equal(
    admNotifs.some(
      (n) => n.eventKey === 'security.password_request.submitted' && n.metadata?.requesterRole === 'principal'
    ),
    true
  );
  assert.equal(
    admNotifs.some((n) => n.eventKey === 'security.password_changed'),
    false
  );

  // Delegated lower-rank IT Admin gets student/teacher/accountant alerts, NOT Principal alerts
  const delegateNotifs = await listSecurityNotifs(accountsA.customDelegate);
  assert.equal(
    delegateNotifs.some(
      (n) => n.eventKey === 'security.password_request.submitted' && n.metadata?.requesterRole === 'student'
    ),
    true
  );
  assert.equal(
    delegateNotifs.some((n) => n.metadata?.requesterRole === 'principal'),
    false
  );

  // Teacher without review privileges never sees other users' password requests
  const teacherNotifs = await listSecurityNotifs(accountsA.teacher);
  assert.equal(
    teacherNotifs.some((n) => n.eventKey === 'security.password_request.submitted'),
    false
  );

  // Student receives approval alert + direct-reset alert for their own account and nothing else
  const studentNotifs = await listSecurityNotifs(studentA);
  assert.equal(studentNotifs.length, 2);
  assert.equal(
    studentNotifs.some((n) => n.eventKey === 'security.password_request.approved'),
    true
  );
  assert.equal(
    studentNotifs.some((n) => n.eventKey === 'security.password_direct_reset'),
    true
  );

  // Accountant receives direct-reset alert + rejection alert and no peer requests
  const accNotifs = await listSecurityNotifs(accountsA.accountant);
  assert.equal(accNotifs.length, 2);
  assert.equal(
    accNotifs.some((n) => n.eventKey === 'security.password_direct_reset'),
    true
  );
  assert.equal(
    accNotifs.some((n) => n.eventKey === 'security.password_request.rejected'),
    true
  );

  // Cross-tenant isolation: School B Super Admin sees zero School A security alerts
  const schoolBNotifs = await listSecurityNotifs(superAdminB);
  assert.equal(schoolBNotifs.length, 0);

  console.log('passwordSecurity.test.js: all role-wise password request, reset & notification assertions passed.');
} finally {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  Object.assign(fs, original);
}
