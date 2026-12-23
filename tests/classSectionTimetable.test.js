import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cookieParser from 'cookie-parser';
import { test } from 'node:test';

test('class sections, custom names, multi-section teachers, student move, and timetable copy', async (t) => {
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
  const { generateTokens } = await import('../middleware/auth.js');
  const { tenantMiddleware } = await import('../middleware/tenant.js');
  const { default: classRoutes } = await import('../routes/classRoutes.js');
  const { default: erpRoutes } = await import('../routes/erpRoutes.js');
  const { default: periodRoutes } = await import('../routes/periodRoutes.js');
  const { default: syllabusRoutes } = await import('../routes/syllabusRoutes.js');
  const { createEnrolledStudent } = await import('../services/studentEnrollmentService.js');
  const { default: tenantContext } = await import('../utils/tenantContext.js');

  const schoolId = 'ACAD_TEST';
  const otherSchoolId = 'OTHER_ACAD';
  const admin = { id: 'acad-admin', schoolId, role: 'super-admin', name: 'Admin' };
  const teacherUser = { id: 'acad-teacher-user', schoolId, role: 'teacher', name: 'Teacher User' };
  const otherAdmin = { id: 'other-admin', schoolId: otherSchoolId, role: 'super-admin', name: 'Other Admin' };
  for (const user of [admin, teacherUser, otherAdmin]) FallbackDb.create('users', user);

  const sessionId = 'acad-session-1';
  const otherSessionId = 'other-session-1';
  FallbackDb.create('schoolCurricula', {
    schoolId, startClassName: 'CLASS_1', endClassName: 'CLASS_5',
    classNames: ['CLASS_1', 'CLASS_2', 'CLASS_3', 'CLASS_4', 'CLASS_5'],
  });
  FallbackDb.create('academicSessions', {
    id: sessionId, schoolId, isCurrent: true, sessionName: '2026-2027',
    startDate: '2026-04-01', endDate: '2027-03-31',
  });
  FallbackDb.create('schoolCurricula', {
    schoolId: otherSchoolId, startClassName: 'CLASS_1', endClassName: 'CLASS_2',
    classNames: ['CLASS_1', 'CLASS_2'],
  });
  FallbackDb.create('academicSessions', {
    id: otherSessionId, schoolId: otherSchoolId, isCurrent: true, sessionName: '2026-2027',
    startDate: '2026-04-01', endDate: '2027-03-31',
  });
  // Out-of-range ghost classroom that must NOT inflate Active sections count in workspace
  FallbackDb.create('classRooms', {
    id: 'ghost-nursery', schoolId, sessionId, className: 'NURSERY', sectionName: 'SECTION_A', status: 'active',
  });

  const teacher1 = FallbackDb.create('teachers', {
    id: 't-1', schoolId, name: 'Anita Sharma', firstName: 'Anita', lastName: 'Sharma',
    employeeId: 'EMP-1', status: 'active',
  });
  const teacher2 = FallbackDb.create('teachers', {
    id: 't-2', schoolId, name: 'Ravi Verma', firstName: 'Ravi', lastName: 'Verma',
    employeeId: 'EMP-2', status: 'active',
  });
  const master = FallbackDb.create('masterPeriods', {
    id: 'mp-1', schoolId, sessionId, scheduleType: 'regular', name: 'Regular Schedule',
    days: ['monday'], schoolStartTime: '08:00', schoolEndTime: '10:00', isDefault: true, isActive: true,
    periods: [{ order: 1, type: 'class', customLabel: 'Period 1', startTime: '08:00', endTime: '09:00' }],
  });

  const app = express();
  app.use(express.json(), cookieParser());
  app.use('/api/v1', tenantMiddleware);
  app.use('/api/v1/classes', classRoutes);
  app.use('/api/v1/erp', erpRoutes);
  app.use('/api/v1/periods', periodRoutes);
  app.use('/api/v1/syllabus', syllabusRoutes);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;

  const reqApi = async (path, { method = 'GET', account = admin, body } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'x-school-id': account.schoolId,
        Authorization: `Bearer ${generateTokens(account).accessToken}`,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };

  // 1. Workspace auto-provisions default SECTION_A (unlimited capacity) for configured classes
  //    and still excludes out-of-range ghost Nursery room.
  const workspaceRes = await reqApi(`/syllabus/workspace?sessionId=${sessionId}`);
  assert.equal(workspaceRes.status, 200);
  assert.equal(workspaceRes.body.data.rooms.length, 5);
  assert.ok(workspaceRes.body.data.rooms.every((r) => r.sectionName === 'SECTION_A' && r.capacity === null));
  assert.ok(!workspaceRes.body.data.rooms.some((r) => r.className === 'NURSERY'));

  const defaultClass1Room = workspaceRes.body.data.rooms.find((r) => r.className === 'CLASS_1');
  const roomAId = defaultClass1Room.id;

  // Cannot delete the last remaining default section of a class
  const class2Room = workspaceRes.body.data.rooms.find((r) => r.className === 'CLASS_2');
  assert.equal((await reqApi(`/classes/${class2Room.id}`, { method: 'DELETE' })).status, 409);

  // Edit default SECTION_A to give it a capacity limit (30), then test unlimited section creation (SECTION_1 with no limit)
  const setLimit = await reqApi(`/classes/${roomAId}`, {
    method: 'PUT',
    body: { room: '101', capacity: 30 },
  });
  assert.equal(setLimit.status, 200);
  assert.equal(setLimit.body.data.classRoom.capacity, 30);

  // 2. Create sections: unlimited numeric 1 (no capacity), custom "Rose" (cap 25); reject duplicate "rose"
  const sec1 = await reqApi('/classes', {
    method: 'POST',
    body: { sessionId, className: 'CLASS_1', sectionName: '1', room: '102' },
  });
  assert.equal(sec1.status, 201);
  assert.equal(sec1.body.data.classRoom.sectionName, 'SECTION_1');
  assert.equal(sec1.body.data.classRoom.capacity, null);

  // Clearing capacity back to null makes a limited section unlimited again
  assert.equal((await reqApi(`/classes/${sec1.body.data.classRoom.id}`, {
    method: 'PUT',
    body: { capacity: 15 },
  })).body.data.classRoom.capacity, 15);
  assert.equal((await reqApi(`/classes/${sec1.body.data.classRoom.id}`, {
    method: 'PUT',
    body: { capacity: null },
  })).body.data.classRoom.capacity, null);

  const secRose = await reqApi('/classes', {
    method: 'POST',
    body: { sessionId, className: 'CLASS_1', sectionName: 'Rose', room: '103', capacity: 25, classTeacherId: teacher1.id },
  });
  assert.equal(secRose.status, 201);
  assert.equal(secRose.body.data.classRoom.sectionName, 'Rose');
  assert.equal(secRose.body.data.classRoom.capacity, 25);
  assert.equal(secRose.body.data.classRoom.classTeacherName, 'Anita Sharma');

  const dupRose = await reqApi('/classes', {
    method: 'POST',
    body: { sessionId, className: 'CLASS_1', sectionName: 'rose', capacity: 25 },
  });
  assert.equal(dupRose.status, 409);

  // Teacher cannot create sections
  assert.equal((await reqApi('/classes', {
    method: 'POST', account: teacherUser,
    body: { sessionId, className: 'CLASS_1', sectionName: 'B' },
  })).status, 403);

  const room1Id = sec1.body.data.classRoom.id;
  const roomRoseId = secRose.body.data.classRoom.id;

  // 3. Assign ONE class teacher to ALL sections (must stay assigned on every section!)
  const bulkAll = await reqApi('/classes/bulk-assign-teacher', {
    method: 'PATCH',
    body: { sessionId, className: 'CLASS_1', mode: 'all', teacherId: teacher1.id },
  });
  assert.equal(bulkAll.status, 200);
  const roomsAfterAll = (await reqApi(`/classes?sessionId=${sessionId}&className=CLASS_1`)).body.data.classRooms;
  assert.equal(roomsAfterAll.length, 3);
  assert.ok(roomsAfterAll.every((r) => r.classTeacherName === 'Anita Sharma'));

  // Section-wise teacher assignment
  const bulkSec = await reqApi('/classes/bulk-assign-teacher', {
    method: 'PATCH',
    body: {
      sessionId, className: 'CLASS_1', mode: 'section',
      assignments: [
        { classRoomId: roomAId, teacherId: teacher1.id },
        { classRoomId: roomRoseId, teacherId: teacher2.id },
      ],
    },
  });
  assert.equal(bulkSec.status, 200);
  const roseHistory = (await reqApi(`/classes/${roomRoseId}/teacher-history`)).body.data.history;
  assert.ok(roseHistory.length >= 2);
  assert.equal(roseHistory[0].teacherName, 'Ravi Verma');
  assert.equal(roseHistory[0].isCurrent, true);

  // 4. Reject student enrollment into non-existent section; auto-create/enroll into default SECTION_A
  //    on a clean school; verify /api/v1/erp/sections auto-provisions default Section A with capacity: null;
  //    and move students cleanly across unlimited & limited sections.
  const erpSectionsOther = await reqApi('/erp/sections', { account: otherAdmin });
  assert.equal(erpSectionsOther.status, 200);
  assert.equal(erpSectionsOther.body.sections.length, 2);
  assert.ok(erpSectionsOther.body.sections.every((s) => s.name === 'SECTION_A' && s.capacity === null));

  const scope = {
    schoolId, sessionId,
    session: { _id: sessionId, id: sessionId, sessionName: '2026-2027', isCurrent: true },
    readOnly: false, legacy: false,
    grades: ['CLASS_1', 'CLASS_2', 'CLASS_3', 'CLASS_4', 'CLASS_5'].map((name) => ({ name, label: name })),
  };
  await tenantContext.run({ schoolId, user: admin, academicScope: scope }, async () => {
    await assert.rejects(
      () => createEnrolledStudent({ schoolId, user: admin }, {
        name: 'Ghost Student', admissionNumber: 'ADM-GHOST', class: 'CLASS_1', section: 'SECTION_Z', status: 'active',
      }),
      /Add the section in Academics first/
    );
    const createdStudent = await createEnrolledStudent({ schoolId, user: admin }, {
      name: 'Riya Patel', admissionNumber: 'ADM-101', class: 'CLASS_1', section: 'SECTION_A', status: 'active',
    });
    assert.equal(createdStudent.section, 'SECTION_A');
  });

  // Verify capacity enforcement when a limit is set (e.g. 1 student limit on CLASS_1 SECTION_A already holding Riya)
  assert.equal((await reqApi(`/classes/${roomAId}`, { method: 'PUT', body: { capacity: 1 } })).status, 200);
  await tenantContext.run({ schoolId, user: admin, academicScope: scope }, async () => {
    await assert.rejects(
      () => createEnrolledStudent({ schoolId, user: admin }, {
        name: 'Cap Blocked', admissionNumber: 'ADM-BLOCKED', class: 'CLASS_1', section: 'SECTION_A', status: 'active',
      }),
      /reached its capacity limit of 1/
    );
  });
  // Reset back to unlimited (null) and verify enrollment succeeds with no 40-seat cap
  assert.equal((await reqApi(`/classes/${roomAId}`, { method: 'PUT', body: { capacity: null } })).status, 200);
  await tenantContext.run({ schoolId, user: admin, academicScope: scope }, async () => {
    const secondStudent = await createEnrolledStudent({ schoolId, user: admin }, {
      name: 'Aarav Mehta', admissionNumber: 'ADM-102', class: 'CLASS_1', section: 'SECTION_A', status: 'active',
    });
    assert.equal(secondStudent.section, 'SECTION_A');
  });
  assert.equal((await reqApi(`/classes/${roomAId}`, { method: 'PUT', body: { capacity: 30 } })).status, 200);

  const stu = FallbackDb.findOne('students', { schoolId, admissionNumber: 'ADM-101' });
  const unplaced = FallbackDb.create('students', {
    id: 'unplaced-stu', schoolId, sessionId, name: 'Unplaced Student', admissionNumber: 'ADM-999',
    class: 'Class 1', section: 'Section B', status: 'active',
  });
  const classStudents = await reqApi(`/classes/by-class/CLASS_1/students?sessionId=${sessionId}`);
  assert.equal(classStudents.status, 200);
  assert.equal(classStudents.body.data.students.length, 3);
  assert.equal(classStudents.body.data.students.find((x) => x.admissionNumber === 'ADM-999').section, 'SECTION_B');

  // Assign/move an unplaced student from 'unassigned' into Rose
  const assignUnplaced = await reqApi(`/classes/unassigned/students/${unplaced.id}/move?sessionId=${sessionId}`, {
    method: 'PATCH',
    body: { targetClassRoomId: roomRoseId },
  });
  assert.equal(assignUnplaced.status, 200);
  assert.equal(FallbackDb.findById('students', unplaced.id).section, 'Rose');

  // Move student from SECTION_A -> Rose
  const moveRes = await reqApi(`/classes/${roomAId}/students/${stu._id || stu.id}/move?sessionId=${sessionId}`, {
    method: 'PATCH',
    body: { targetClassRoomId: roomRoseId },
  });
  assert.equal(moveRes.status, 200);
  assert.equal(FallbackDb.findById('students', stu._id || stu.id).section, 'Rose');
  assert.equal(FallbackDb.findById('classRooms', roomAId).studentCount, 1);
  assert.equal(FallbackDb.findById('classRooms', roomRoseId).studentCount, 2);

  // Cannot delete occupied Rose section
  assert.equal((await reqApi(`/classes/${roomRoseId}`, { method: 'DELETE' })).status, 409);

  // 5. Timetable: create for SECTION_A, copy to Rose, test overwrite guard
  const createTT = await reqApi(`/periods/timetable/sections?sessionId=${sessionId}`, {
    method: 'POST',
    body: {
      className: 'CLASS_1',
      sectionNames: ['SECTION_A'],
      scheduleType: 'regular',
      masterPeriodId: master.id,
      allocations: [{
        day: 'monday', periodOrder: 1, periodType: 'class',
        startTime: '08:00', endTime: '09:00', subject: 'Maths', teacherName: 'Anita Sharma',
      }],
    },
  });
  assert.equal(createTT.status, 201);
  const ttId = createTT.body.data.timetables[0]._id || createTT.body.data.timetables[0].id;

  // Reject creating timetable for non-existent section
  assert.equal((await reqApi(`/periods/timetable/sections?sessionId=${sessionId}`, {
    method: 'POST',
    body: { className: 'CLASS_1', sectionNames: ['SECTION_Z'], scheduleType: 'regular', masterPeriodId: master.id, allocations: [] },
  })).status, 400);

  // Master period list must NOT inject hardcoded legacy Saturday schedules when only monday is configured
  const masterRes = await reqApi('/periods?type=regular');
  assert.equal(masterRes.status, 200);
  const fetchedMaster = masterRes.body.data.schedules.find((m) => (m._id || m.id) === master.id);
  assert.ok(fetchedMaster);
  assert.equal(fetchedMaster.daySchedules.saturday, undefined);

  // 2nd & 3rd updates via POST /periods/timetable with timetableId ONLY (no className / classSectionKey) must succeed cleanly
  const updateById = await reqApi(`/periods/timetable?sessionId=${sessionId}`, {
    method: 'POST',
    body: {
      timetableId: ttId,
      scheduleType: 'regular',
      masterPeriodId: master.id,
      allocations: [{
        day: 'monday', periodOrder: 1, periodType: 'class',
        startTime: '08:00', endTime: '09:00', subject: 'English', teacherName: 'Ravi Verma',
      }],
    },
  });
  assert.equal(updateById.status, 200);
  assert.equal(updateById.body.data.timetable.allocations[0].subject, 'English');

  // Copy to Rose
  const copyRes = await reqApi(`/periods/timetable/copy?sessionId=${sessionId}`, {
    method: 'POST',
    body: { sourceTimetableId: ttId, targetClassRoomIds: [roomRoseId], overwrite: false },
  });
  assert.equal(copyRes.status, 200);
  assert.equal(copyRes.body.data.timetables[0].sectionName, 'Rose');

  // Re-copy without overwrite returns 409 with conflicts
  const conflictRes = await reqApi(`/periods/timetable/copy?sessionId=${sessionId}`, {
    method: 'POST',
    body: { sourceTimetableId: ttId, targetClassRoomIds: [roomRoseId], overwrite: false },
  });
  assert.equal(conflictRes.status, 409);
  assert.deepEqual(conflictRes.body.conflicts, ['Rose']);

  // Re-copy with overwrite=true succeeds
  const overwriteRes = await reqApi(`/periods/timetable/copy?sessionId=${sessionId}`, {
    method: 'POST',
    body: { sourceTimetableId: ttId, targetClassRoomIds: [roomRoseId], overwrite: true },
  });
  assert.equal(overwriteRes.status, 200);

  // 6. Delete empty SECTION_1 cleanly (and other school cannot delete our section)
  assert.equal((await reqApi(`/classes/${room1Id}`, { method: 'DELETE', account: otherAdmin })).status, 404);
  assert.equal((await reqApi(`/classes/${room1Id}`, { method: 'DELETE' })).status, 200);
  const remaining = (await reqApi(`/classes?sessionId=${sessionId}&className=CLASS_1`)).body.data.classRooms;
  assert.equal(remaining.length, 2);

  // Workspace now has 6 active sections (CLASS_1: SECTION_A & Rose + CLASS_2..CLASS_5 default SECTION_A, excludes ghost Nursery room!)
  const wsAfter = (await reqApi(`/syllabus/workspace?sessionId=${sessionId}`)).body.data;
  assert.equal(wsAfter.rooms.length, 6);
  const class1Summary = wsAfter.classes.find((c) => c.name === 'CLASS_1');
  assert.equal(class1Summary.sectionCount, 2);
  assert.equal(class1Summary.studentCount, 3);
  assert.equal(class1Summary.timetableCount, 2);
  assert.equal(class1Summary.capacity, 55);
  assert.deepEqual(class1Summary.sections.map((s) => s.sectionName).sort(), ['Rose', 'SECTION_A']);
  assert.deepEqual(class1Summary.classTeachers.sort(), ['Anita Sharma', 'Ravi Verma']);
});
