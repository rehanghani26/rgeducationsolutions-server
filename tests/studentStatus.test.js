import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cookieParser from 'cookie-parser';
import { test } from 'node:test';

test('student status controls portal access, rosters, logistics and reinstatement', async (t) => {
  const fallbackPath = fileURLToPath(new URL('../uploads/fallback_db.json', import.meta.url));
  const isFallbackFile = (file) => typeof file === 'string' && file.startsWith(fallbackPath);
  const files = new Map();
  const original = { ...fs };
  t.mock.method(fs, 'existsSync', (file) => isFallbackFile(file) ? files.has(file) : original.existsSync(file));
  t.mock.method(fs, 'readFileSync', (file, ...args) => isFallbackFile(file) ? files.get(file) : original.readFileSync(file, ...args));
  t.mock.method(fs, 'writeFileSync', (file, data, ...args) => isFallbackFile(file) ? files.set(file, data) : original.writeFileSync(file, data, ...args));
  t.mock.method(fs, 'renameSync', (file, target) => {
    if (!isFallbackFile(target)) return original.renameSync(file, target);
    files.set(target, files.get(file));
    files.delete(file);
  });

  const { FallbackDb } = await import('../services/dbFallback.js');
  const { default: tenantContext } = await import('../utils/tenantContext.js');
  const { generateTokens, protect } = await import('../middleware/auth.js');
  const { getAcademicReports } = await import('../controllers/sessionOperationsController.js');
  const { default: studentRoutes } = await import('../routes/studentRoutes.js');
  const { default: authRoutes } = await import('../routes/authRoutes.js');
  const { default: attendanceRoutes } = await import('../routes/attendanceRoutes.js');
  const schoolId = 'STATUS_TEST';
  const admin = { id: 'status-admin', schoolId, role: 'super-admin', name: 'School administrator' };
  const otherAdmin = { ...admin, id: 'other-admin', schoolId: 'OTHER_SCHOOL' };
  const teacher = { ...admin, id: 'status-teacher', role: 'teacher' };
  for (const account of [admin, teacher, otherAdmin]) FallbackDb.create('users', account);
  const sessionId = 'status-session';
  const className = 'CLASS_5';
  const sectionName = 'SECTION_A';
  const roomId = 'status-room';
  const studentId = 'status-student';
  const student = {
    id: studentId, schoolId, role: 'student', name: 'Sample Student', admissionNumber: 'STATUS-001',
    password: 'test-password', status: 'active', class: className,
    section: sectionName, sessionId, currentClassRoomId: roomId, rollNumber: 1,
  };
  const peerId = 'peer-student';
  FallbackDb.create('students', student);
  FallbackDb.create('students', { ...student, id: peerId, name: 'Peer', admissionNumber: 'STATUS-002', rollNumber: 2 });
  FallbackDb.create('students', { ...student, id: 'foreign-student', schoolId: otherAdmin.schoolId });
  FallbackDb.create('classes', { id: 'class-5-rec', schoolId, name: className });
  FallbackDb.create('schoolCurricula', { schoolId, startClassName: className, endClassName: className, classNames: [className] });
  FallbackDb.create('academicSessions', {
    id: sessionId, schoolId, isCurrent: true, sessionName: '2026–27', startDate: '2026-04-01', endDate: '2027-03-31',
  });
  FallbackDb.create('classRooms', {
    id: roomId, schoolId, sessionId, className, sectionName, students: [studentId, peerId], studentCount: 2,
  });
  for (const id of [studentId, peerId]) {
    FallbackDb.create('studentSessionHistories', {
      schoolId, studentId: id, sessionId, classRoomId: roomId, className,
      sectionName, status: 'active', rollNumber: id === studentId ? 1 : 2,
    });
  }
  FallbackDb.create('hostelAllocations', { id: 'bed', schoolId, studentId, active: true, status: 'assigned' });
  FallbackDb.create('hostelOccupancies', { id: 'old-bed', schoolId, studentId });
  FallbackDb.create('transportAllocations', { id: 'seat', schoolId, studentId, sessionId, runId: 'run' });
  FallbackDb.create('transportAssignments', { id: 'old-seat', schoolId, studentId, sessionId });
  FallbackDb.create('transportRoutes', { id: 'route', schoolId, studentRefs: [{ studentId }, { studentId: peerId }] });
  FallbackDb.create('attendance', {
    id: 'attendance-record', schoolId, sessionId, className, sectionName,
    date: '2026-09-15', type: 'student', total: 2, present: 1, absent: 1,
    students: [{ studentId, status: 'present' }, { studentId: peerId, status: 'absent' }],
  });
  FallbackDb.create('fees', { schoolId, sessionId, studentId, className, amountPaid: 500 });
  FallbackDb.create('results', { schoolId, sessionId, studentId, className, status: 'published', isPassed: true });

  const app = express();
  app.use(express.json(), cookieParser());
  app.use('/api/v1/auth', authRoutes);
  app.use('/api/v1/students', studentRoutes);
  app.use('/api/v1/attendance', attendanceRoutes);
  app.get('/api/v1/erp/reports/academic', protect, getAcademicReports);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const oldTokens = generateTokens(student);
  const request = async (path, { method = 'GET', account = admin, token, cookie, body } = {}) => {
    const response = await fetch(base + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(account && { Authorization: `Bearer ${token || generateTokens(account).accessToken}` }),
        ...(cookie && { Cookie: cookie }),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  };
  const change = (status, expectedVersion, extras = {}, account = admin, id = studentId, query = '') =>
    request(`/students/${id}/status${query}`, { method: 'PATCH', account, body: { status, expectedVersion, ...extras } });
  const login = () => request('/auth/login', {
    method: 'POST', account: null, body: { username: student.admissionNumber, password: student.password },
  });

  assert.equal((await login()).status, 200);
  assert.equal((await request('/auth/me', { account: student, token: oldTokens.accessToken })).status, 200);
  assert.equal((await change('hold', 0, {}, teacher)).status, 403);
  assert.equal((await change('hold', 0, {}, otherAdmin)).status, 404);
  assert.equal((await change('transferred', 0, { comment: '   ' })).status, 400);
  assert.equal((await change('hold', 0, { comment: 'Temporary family leave' })).status, 200);
  assert.equal((await change('active', 0)).status, 409);
  assert.equal((await login()).status, 403);
  assert.equal((await request('/auth/me', { account: student, token: oldTokens.accessToken })).status, 403);
  assert.equal((await request('/auth/refresh', {
    method: 'POST', account: null, cookie: `refreshToken=${oldTokens.refreshToken}`,
  })).status, 401);
  assert.equal((await request('/students')).body.students.length, 1);
  const currentDirectory = (await request('/students?view=directory')).body;
  assert.equal(currentDirectory.pagination.total, 2);
  assert.equal(currentDirectory.students.find(({ id }) => id === studentId).status, 'hold');
  const teacherDirectory = await request('/students?view=directory&status=hold', { account: teacher });
  assert.equal(teacherDirectory.status, 200);
  assert.deepEqual(teacherDirectory.body.students.map(({ id }) => id), [studentId]);
  const teacherProfile = await request(`/students/${studentId}`, { account: teacher });
  assert.equal(teacherProfile.body.student.status, 'hold');
  assert.equal(teacherProfile.body.student.statusHistory, undefined);
  assert.ok(!(await request('/students?view=directory', { account: otherAdmin })).body.students.some(({ id }) => id === studentId));
  assert.equal((await request('/students?status=hold')).body.students[0].id, studentId);
  assert.equal((await request('/students?status=hold')).body.students[0].statusHistory, undefined);
  assert.equal((await request(`/students/${studentId}`)).body.student.statusHistory[0].comment, 'Temporary family leave');
  assert.equal(FallbackDb.findById('hostelAllocations', 'bed').active, false);
  assert.ok(FallbackDb.findById('hostelOccupancies', 'old-bed').reviewedAt);
  assert.equal(FallbackDb.findById('transportAllocations', 'seat'), undefined);
  assert.ok(FallbackDb.findById('transportAssignments', 'old-seat').endedAt);
  assert.deepEqual(FallbackDb.findById('transportRoutes', 'route').studentRefs, [{ studentId: peerId }]);
  assert.equal(FallbackDb.findById('classRooms', roomId).studentCount, 1);
  const report = (await request('/erp/reports/academic')).body.data;
  assert.deepEqual(report.summary, { students: 1, amountPaid: 0, results: 0 });
  assert.equal(report.classes[0].present, 0);
  assert.equal(report.classes[0].attendanceTotal, 1);
  assert.equal(FallbackDb.findById('attendance', 'attendance-record').students.length, 2);

  assert.equal((await change('active', 1)).status, 200);
  assert.equal(FallbackDb.findById('classRooms', roomId).studentCount, 2);
  assert.equal(FallbackDb.findById('hostelAllocations', 'bed').active, false);
  assert.equal((await request('/auth/me', { account: student, token: oldTokens.accessToken })).status, 401);
  assert.equal((await login()).status, 200);
  assert.equal((await change('transferred', 2, { comment: 'Moved to another school' })).status, 200);
  assert.equal((await login()).status, 403);
  assert.equal((await change('hold', 0, {}, admin, peerId)).status, 200);

  await tenantContext.run({ schoolId }, async () => {
    FallbackDb.update('academicSessions', sessionId, { isCurrent: false });
    FallbackDb.create('academicSessions', {
      id: 'next-session', schoolId, isCurrent: true, sessionName: '2027–28', startDate: '2027-04-01', endDate: '2028-03-31',
    });
  });
  const nextDirectory = (await request('/students?view=directory')).body.students;
  assert.deepEqual(nextDirectory.map(({ id, status }) => ({ id, status })), [{ id: peerId, status: 'hold' }]);
  assert.equal((await change('active', 3, {}, admin, studentId, `?sessionId=${sessionId}`)).status, 409);
  assert.equal((await request(`/students/${studentId}`)).body.student.needsPlacement, true);
  assert.equal((await change('active', 3)).status, 400);
  assert.equal((await change('active', 3, { class: className, section: sectionName })).status, 200);
  assert.equal(FallbackDb.findById('students', studentId).sessionId, 'next-session');
  assert.equal(FallbackDb.findOne('studentSessionHistories', { schoolId, studentId, sessionId }).status, 'completed');
  assert.equal((await login()).status, 200);
});
