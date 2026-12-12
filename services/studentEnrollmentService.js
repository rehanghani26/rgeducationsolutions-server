import mongoose from 'mongoose';
import Student from '../models/Student.js';
import { checkFallback } from '../config/db.js';
import { academicError, academicGrade, getAcademicScope } from '../utils/academicScope.js';
import { recordId as rawRecordId } from '../utils/procurementValues.js';
import { sectionByValue } from '../utils/academicClass.js';
import { isStudentUnavailable, isStudentVisible, studentVisibilityFilter, unavailableStudentStatuses } from '../utils/studentStatus.js';
import { getSchool, readProcurement, writeProcurement } from './procurementStore.js';
import { FallbackDb } from './dbFallback.js';
import { curriculumCollections, schoolClassOptions } from './academicSessionService.js';
import tenantContext from '../utils/tenantContext.js';

const idOf = (record) => String(rawRecordId(record) || '');
const enrollmentCollections = [...curriculumCollections, 'students', 'studentSessionHistories', 'classRooms'];
const statusCollections = [...enrollmentCollections, 'hostelAllocations', 'hostelOccupancies',
  'transportAllocations', 'transportAssignments', 'transportRoutes', 'transportEvents', 'transportRuns'];

export function studentPlacement(scope, fields) {
  const grade = academicGrade(scope, fields.classId || fields.className || fields.class);
  if (!fields.sectionId) throw academicError('Choose the student’s section.');
  return {
    classId: grade.id, className: grade.name, class: grade.name,
    section: fields.sectionName || fields.section || fields.sectionId,
    sectionName: fields.sectionName || fields.section || fields.sectionId,
    sectionId: String(fields.sectionId),
    sessionId: scope.sessionId, academicYear: scope.session.sessionName,
  };
}

async function confirmActiveSession(store, scope) {
  await store.lockAcademicSettings();
  const session = await store.get('academicSessions', scope.sessionId);
  if (!session?.isCurrent) throw academicError('The active academic session changed. Reload the page.', 409);
  const { classRange, classes } = await schoolClassOptions(store);
  if (!classRange || classes.length !== classRange.classIds.length
    || classes.map((grade) => grade.id).join(',') !== scope.grades.map((grade) => grade.id).join(',')) {
    throw academicError('The curriculum changed. Reload the page.', 409);
  }
}

async function savePlacement(store, scope, student, placement, actor, existing) {
  const studentId = idOf(student);
  const { sessionId, classId, className, sectionId, sectionName } = placement;
  const sessionName = scope.session.sessionName;
  let room = await store.one('classRooms', { sessionId, classId, sectionId });
  if (!room) {
    room = await store.create('classRooms', { sessionId, sessionName, classId, className, sectionId, sectionName, createdBy: actor });
  }
  const classRoomId = idOf(room);
  if (existing?.classRoomId && String(existing.classRoomId) !== classRoomId) {
    const previous = await store.get('classRooms', existing.classRoomId);
    if (previous) {
      const roster = (previous.students || []).filter((member) => String(member) !== studentId);
      await store.update('classRooms', idOf(previous), { students: roster, studentCount: roster.length });
    }
  }
  const students = [...new Set([...(room.students || []).map(String), studentId])];
  await store.update('classRooms', classRoomId, { students, studentCount: students.length });
  const unchanged = existing && String(existing.classId) === classId && String(existing.sectionId) === sectionId;
  let rollNumber = unchanged ? existing.rollNumber : null;
  if (!rollNumber) {
    const classmates = await store.find('students', { sessionId, classId, sectionId });
    rollNumber = Math.max(0, ...classmates.filter((member) => idOf(member) !== studentId).map((member) => Number(member.rollNumber) || 0)) + 1;
  }
  const snapshot = {
    studentId, studentName: student.name, admissionNumber: student.admissionNumber,
    sessionId, sessionName, classId, className, sectionId, sectionName, classRoomId, rollNumber,
  };
  if (existing) {
    await store.update('studentSessionHistories', idOf(existing), snapshot);
  } else {
    await store.create('studentSessionHistories', {
      ...snapshot, enrolledAt: new Date(), enrolledBy: actor, action: 'enrolled', status: 'active',
    });
  }
  return { currentClassRoomId: classRoomId, rollNumber };
}

export async function createEnrolledStudent(req, data) {
  if (isStudentUnavailable(data)) throw academicError('Change enrollment status from the student profile after registration.');
  const scope = getAcademicScope();
  if (!scope || !scope.grades.length) {
    return checkFallback() ? FallbackDb.create('students', { ...data, schoolId: getSchool(req) })
      : Student.create({ ...data, schoolId: getSchool(req) });
  }
  if (scope.readOnly) throw academicError('This academic session is read-only.', 409);
  const placement = studentPlacement(scope, data);
  return writeProcurement(req, enrollmentCollections, async (store) => {
    await confirmActiveSession(store, scope);
    if (await store.one('students', { admissionNumber: data.admissionNumber })) {
      throw academicError('The admission number was just assigned to another student. Retry this row.', 409);
    }
    if (data.email && await store.one('students', { email: data.email })) {
      throw academicError('This student email is already registered.', 409);
    }
    const student = await store.create('students', { ...data, ...placement, rollNumber: null });
    const enrollment = await savePlacement(store, scope, student, placement, req.user?.name || 'Administrator');
    return store.update('students', idOf(student), enrollment);
  });
}

export async function updateEnrolledStudent(req, id, changes) {
  const scope = getAcademicScope();
  if (!scope || !scope.grades.length) return null;
  if (scope.readOnly) throw academicError('This academic session is read-only.', 409);
  return writeProcurement(req, enrollmentCollections, async (store) => {
    await confirmActiveSession(store, scope);
    const student = await store.get('students', id);
    if (!student) throw academicError('Student not found.', 404);
    if (isStudentUnavailable(student) || isStudentUnavailable(changes)) {
      throw academicError('Use Change Status on the student profile.', 409);
    }
    const current = await store.one('studentSessionHistories', { studentId: idOf(student), sessionId: scope.sessionId });
    if (!current || current.status !== 'active') {
      throw academicError('This student has no active enrollment in the selected session.', 409);
    }
    const placement = studentPlacement(scope, {
      classId: changes.classId || changes.className || changes.class || current.classId,
      sectionId: changes.sectionId || current.sectionId,
      sectionName: changes.sectionName || changes.section || current.sectionName,
    });
    const enrollment = await savePlacement(store, scope, { ...student, ...changes }, placement, req.user?.name || 'Administrator', current);
    return store.update('students', idOf(student), { ...changes, ...placement, ...enrollment });
  });
}

export async function scopedStudentRoster(req, { personal = true, unavailableStatus, includeOnHold = false } = {}) {
  const scope = getAcademicScope();
  if (!scope) return null;
  const store = readProcurement(req);
  if (unavailableStatus) {
    return (await store.find('students', { status: unavailableStatus })).map(
      ({ password, tempPassword, otp, refreshToken, statusHistory, ...profile }) => profile
    );
  }
  const enrollments = scope.legacy ? [] : await store.find('studentSessionHistories', { sessionId: scope.sessionId });
  const byStudent = new Map(enrollments.map((record) => [String(record.studentId), record]));
  const showOnHold = includeOnHold && !scope.readOnly;
  const enrolledFilter = {
    ...(scope.legacy ? { sessionId: null } : { _id: { $in: [...byStudent.keys()] } }),
    ...(!scope.readOnly || scope.legacy ? studentVisibilityFilter : {}),
  };
  let students = checkFallback()
    ? (await store.find('students')).filter((student) =>
      (showOnHold && student.status === 'hold') ||
      ((scope.readOnly && !scope.legacy || isStudentVisible(student)) &&
        (scope.legacy ? !student.sessionId : byStudent.has(idOf(student)))))
    : await Student.find({
      schoolId: scope.schoolId,
      ...(showOnHold ? { $or: [enrolledFilter, { status: 'hold' }] } : enrolledFilter),
    }).select('-password -tempPassword -otp -refreshToken').lean();
  if (personal && req.user?.role === 'student') {
    const id = String(req.user.profileId || req.user._id || req.user.id);
    students = students.filter((student) => idOf(student) === id || String(student.user || '') === id);
  }
  return students.map((student) => {
    const { password, tempPassword, otp, refreshToken, statusHistory, ...profile } = student;
    const enrollment = byStudent.get(idOf(student));
    if (!enrollment) return profile;
    const { classId, className, sectionId, sectionName, rollNumber, sessionId, sessionName, promotionStatus } = enrollment;
    return {
      ...profile, classId, className, class: className, sectionId, sectionName, section: sectionName,
      rollNumber, sessionId, academicYear: sessionName, currentClassRoomId: enrollment.classRoomId,
      status: promotionStatus === 'passout' ? 'Passout' : scope.readOnly ? 'active' : profile.status,
    };
  });
}

export async function findScopedEnrollment(req, studentId, store = readProcurement(req)) {
  const scope = getAcademicScope();
  if (!scope || scope.legacy || !studentId) return null;
  const id = String(studentId).trim();
  if (!id || (!checkFallback() && !mongoose.isObjectIdOrHexString(id))) return null;
  return store.one('studentSessionHistories', { studentId: id, sessionId: scope.sessionId });
}

export async function unavailableStudentIds(req) {
  const scope = getAcademicScope();
  if (scope?.readOnly && !scope.legacy) return [];
  const students = checkFallback()
    ? (await readProcurement(req).find('students')).filter(isStudentUnavailable)
    : await Student.find({ schoolId: getSchool(req), status: { $in: unavailableStudentStatuses } }).select('_id').lean();
  return students.map(idOf);
}

export async function omitUnavailableMembers(req, rows, field) {
  const excluded = new Set(await unavailableStudentIds(req));
  if (!excluded.size) return rows;
  return rows.map((row) => {
    const data = row.toObject ? row.toObject() : row;
    return {
      ...data,
      [field]: (data[field] || []).filter((member) => !excluded.has(String(member.studentId || ''))),
    };
  });
}

async function releaseStudentServices(store, scope, student, status, actor, actorId, now) {
  const studentId = idOf(student);
  const reason = status === 'hold' ? 'Student placed on hold' : 'Student transferred out';
  const hostel = await store.find('hostelAllocations', { studentId, active: true });
  for (const allocation of hostel) {
    await store.update('hostelAllocations', idOf(allocation), {
      active: false, status: 'left', endedAt: now, endedRecordedAt: now,
      endedBy: actorId, endedByName: actor, endReason: reason,
    });
  }
  const legacyBeds = await store.find('hostelOccupancies', { studentId, reviewedAt: null });
  for (const bed of legacyBeds) {
    await store.update('hostelOccupancies', idOf(bed), { reviewedAt: now, reviewedBy: actorId, reviewReason: reason });
  }
  const sessionId = scope?.sessionId || null;
  const seats = sessionId ? await store.find('transportAllocations', { studentId, sessionId }) : [];
  for (const seat of seats) {
    const run = await store.get('transportRuns', seat.runId);
    await store.create('transportEvents', {
      action: reason, summary: [seat.studentName, run?.routeName, run?.startTime].filter(Boolean).join(' · '),
      sessionId, actorName: actor, studentId, runId: seat.runId, stopId: seat.stopId,
      legacyAssignmentId: seat.legacyAssignmentId,
    });
    await store.remove('transportAllocations', idOf(seat));
  }
  // Include unassigned legacy transport rows while retaining the transaction's school filter.
  await tenantContext.run({ ...tenantContext.getStore(), academicScope: null }, async () => {
    const legacyRoutes = await store.find('transportAssignments', { studentId, endedAt: null });
    for (const assignment of legacyRoutes) {
      if (assignment.sessionId && String(assignment.sessionId) !== sessionId) continue;
      await store.update('transportAssignments', idOf(assignment), { endedAt: now });
      await store.create('transportEvents', {
        action: reason, summary: [assignment.studentName, assignment.routeName].filter(Boolean).join(' · '),
        sessionId: assignment.sessionId ? String(assignment.sessionId) : undefined, actorName: actor,
        studentId, legacyAssignmentId: idOf(assignment),
      });
    }
  });
  for (const route of await store.find('transportRoutes')) {
    const studentRefs = (route.studentRefs || []).filter((ref) => String(ref.studentId) !== studentId);
    if (studentRefs.length !== (route.studentRefs || []).length) {
      await store.update('transportRoutes', idOf(route), { studentRefs });
    }
  }
}

export async function changeStudentStatus(req, studentId, { status, expectedVersion, comment = '', classId, sectionId }) {
  if (!['active', 'hold', 'transferred'].includes(status)) throw academicError('Choose Regular, Hold, or Transfer.');
  if (!Number.isInteger(expectedVersion) || expectedVersion < 0) throw academicError('Reload the student profile before changing status.');
  if (typeof comment !== 'string' || comment.length > 1000) throw academicError('Enter a comment of up to 1,000 characters.');
  comment = comment.trim();
  if (status === 'transferred' && !comment) throw academicError('Enter a transfer comment.');
  const scope = getAcademicScope();
  if (scope?.readOnly) throw academicError('Select the active academic session.', 409);
  const actorId = req.user?.userId || req.user?._id || req.user?.id;
  const actor = req.user?.name || req.user?.username || 'Administrator';
  return writeProcurement(req, statusCollections, async (store) => {
    if (scope?.grades.length) {
      await confirmActiveSession(store, scope);
    } else {
      await store.lockAcademicSettings();
      if (scope?.sessionId && !(await store.get('academicSessions', scope.sessionId))?.isCurrent) {
        throw academicError('The active academic session changed. Reload the page.', 409);
      }
    }
    await store.lockTransport();
    const student = await store.get('students', studentId, { select: '+statusHistory' });
    if (!student) throw academicError('Student not found.', 404);
    if (status === student.status && expectedVersion === (student.statusVersion || 0)) {
      return { status, statusVersion: expectedVersion };
    }
    if (expectedVersion !== (student.statusVersion || 0)) {
      throw academicError('The student status changed. Reload the profile and try again.', 409);
    }
    if (student.status && student.status !== 'active' && !isStudentUnavailable(student)) {
      throw academicError('Only Regular, Hold, and transferred students can use this status workflow.', 409);
    }
    const enrollment = await findScopedEnrollment(req, studentId, store);
    const now = new Date();
    let placementChanges = {};
    if (status === 'active' && scope?.grades.length) {
      const section = sectionByValue(sectionId || enrollment?.sectionId);
      if (!section || !(classId || enrollment?.classId)) {
        throw academicError('Choose a class and section for the student in the active session.');
      }
      const placement = studentPlacement(scope, { classId: classId || enrollment.classId, sectionId: section.id, sectionName: section.name });
      const result = await savePlacement(store, scope, student, placement, actor, enrollment);
      if (enrollment) {
        await store.update('studentSessionHistories', idOf(enrollment), {
          status: 'active', completedAt: null, completedBy: null,
        });
      }
      placementChanges = { ...placement, ...result };
    } else {
      const room = await store.get('classRooms', enrollment?.classRoomId || student.currentClassRoomId);
      if (room && (!scope || String(room.sessionId) === scope.sessionId)) {
        const students = (room.students || []).map(String).filter((id) => id !== idOf(student));
        if (status === 'active') students.push(idOf(student));
        await store.update('classRooms', idOf(room), { students, studentCount: students.length });
      }
      if (enrollment && (status === 'active' || enrollment.status === 'active')) {
        await store.update('studentSessionHistories', idOf(enrollment), {
          ...(status === 'active'
            ? { status: 'active', completedAt: null, completedBy: null }
            : { status: 'completed', completedAt: now, completedBy: actor }),
        });
      }
      if (status !== 'active') await releaseStudentServices(store, scope, student, status, actor, actorId, now);
    }
    const statusVersion = expectedVersion + 1;
    await store.update('students', idOf(student), {
      ...placementChanges, status, statusVersion, refreshToken: null,
      statusHistory: [...(student.statusHistory || []), {
        previousStatus: student.status || 'active', status, comment, changedAt: now, changedBy: actor, actorId,
      }],
    });
    return { status, statusVersion };
  });
}
