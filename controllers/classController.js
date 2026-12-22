import mongoose from 'mongoose';
import { checkFallback } from '../config/db.js';
import AcademicSession from '../models/AcademicSession.js';
import ClassRoom from '../models/ClassRoom.js';
import ClassTeacherHistory from '../models/ClassTeacherHistory.js';
import ClassTimetable from '../models/ClassTimetable.js';
import Student from '../models/Student.js';
import StudentSessionHistory from '../models/StudentSessionHistory.js';
import Teacher from '../models/Teacher.js';
import { readProcurement, writeProcurement } from '../services/procurementStore.js';
import {
  ensureDefaultSectionsForScope,
  hasCapacityLimit,
  normalizedCapacity,
} from '../services/classSectionService.js';
import { scopedStudentRoster, updateEnrolledStudent } from '../services/studentEnrollmentService.js';
import {
  classKey,
  formatClassName,
  formatSectionName,
  normalizeClassName,
  normalizeSectionName,
} from '../utils/academicClass.js';
import { academicGrade, getAcademicScope } from '../utils/academicScope.js';
import { isValidObjectId } from '../utils/commonUtil.js';
import { recordId, recordIds } from '../utils/procurementValues.js';
import {
  sendBadRequest,
  sendCreated,
  sendError,
  sendNotFound,
  sendSuccess,
} from '../utils/responseUtil.js';
import { isStudentUnavailable, studentVisibilityFilter } from '../utils/studentStatus.js';

const toObjectId = (val) => {
  if (!val) return null;
  if (isValidObjectId(val)) return new mongoose.Types.ObjectId(String(val));
  return null;
};

const idOf = (val) => String(recordId(val) || val || '');
const toClassName = (val) => normalizeClassName(val) || String(val || '').trim();
const toSectionName = (val) => normalizeSectionName(val) || String(val || '').trim();
const fullTeacherName = (teacher) =>
  teacher?.name || [teacher?.firstName, teacher?.lastName].filter(Boolean).join(' ').trim();

const formatDisplayName = (className, sectionName, sessionName) => {
  const cls = formatClassName(className);
  const sec = formatSectionName(sectionName).replace(/^Section\s*/i, '');
  return `${cls} – ${sec} (${sessionName})`;
};

function makeHttpError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function parseOptionalCapacity(value) {
  if (value === undefined || value === null || value === '') return null;
  const seats = Number(value);
  if (!Number.isInteger(seats) || seats < 1) {
    throw makeHttpError('Capacity limit must be a positive whole number, or leave blank for no limit.', 400);
  }
  return seats;
}

function pickTeacherSummary(teacher) {
  if (!teacher || typeof teacher !== 'object') return null;
  return {
    _id: teacher._id || teacher.id,
    id: idOf(teacher),
    name: fullTeacherName(teacher),
    employeeId: teacher.employeeId || '',
    email: teacher.email || '',
    phone: teacher.phone || '',
    photo: teacher.photo || '',
    designation: teacher.designation || '',
  };
}

async function syncTeacherClassSummary(store, teacherId) {
  if (!teacherId) return;
  const teacher = await store.get('teachers', String(teacherId));
  if (!teacher) return;
  const allRooms = await store.find('classRooms');
  const assigned = allRooms.filter(
    (room) =>
      room.status !== 'archived' &&
      room.classTeacherId &&
      recordIds(teacher).includes(String(room.classTeacherId))
  );
  const primary = assigned[0] || null;
  await store.update('teachers', idOf(teacher), {
    isClassTeacher: assigned.length > 0,
    currentClassRoomId: primary ? idOf(primary) : null,
    currentClassRoomName: primary ? primary.displayName || formatDisplayName(primary.className, primary.sectionName, primary.sessionName) : '',
  });
}

// Reassigns or removes the class teacher for a single classroom without removing
// that teacher from any other section they already lead.
async function applyClassTeacherChange(store, classRoom, teacherId, actorName, notes = '') {
  const roomId = idOf(classRoom);
  const previousTeacherId = classRoom.classTeacherId ? String(classRoom.classTeacherId) : null;
  const activeHistory = await store.find('classTeacherHistories', {
    classRoomId: roomId,
    isCurrent: true,
  });
  const now = new Date();
  for (const entry of activeHistory) {
    await store.update('classTeacherHistories', idOf(entry), {
      isCurrent: false,
      removedAt: now,
      removedBy: actorName,
    });
  }

  let nextTeacher = null;
  if (teacherId) {
    nextTeacher = await store.get('teachers', String(teacherId));
    if (!nextTeacher) throw makeHttpError('Teacher not found.', 404);
    if (nextTeacher.status === 'inactive') {
      throw makeHttpError('Choose an active teacher from this school.', 400);
    }
    const nextName = fullTeacherName(nextTeacher);
    await store.create('classTeacherHistories', {
      teacherId: idOf(nextTeacher),
      teacherName: nextName,
      teacherEmployeeId: nextTeacher.employeeId || '',
      classRoomId: roomId,
      sessionId: String(classRoom.sessionId),
      sessionName: classRoom.sessionName || '',
      className: classRoom.className,
      sectionName: classRoom.sectionName,
      assignedAt: now,
      isCurrent: true,
      assignedBy: actorName,
      notes: String(notes || '').trim(),
    });
    const updatedRoom = await store.update('classRooms', roomId, {
      classTeacherId: idOf(nextTeacher),
      classTeacherName: nextName,
    });
    await syncTeacherClassSummary(store, idOf(nextTeacher));
    if (previousTeacherId && !recordIds(nextTeacher).includes(previousTeacherId)) {
      await syncTeacherClassSummary(store, previousTeacherId);
    }
    return updatedRoom;
  }

  const updatedRoom = await store.update('classRooms', roomId, {
    classTeacherId: null,
    classTeacherName: '',
  });
  if (previousTeacherId) {
    await syncTeacherClassSummary(store, previousTeacherId);
  }
  return updatedRoom;
}

async function hydrateClassRooms(store, rooms) {
  if (!rooms.length) return [];
  const teacherIds = [...new Set(rooms.map((room) => room.classTeacherId && idOf(room.classTeacherId)).filter(Boolean))];
  const teachers = teacherIds.length ? await store.byIds('teachers', teacherIds) : [];
  const teacherMap = new Map(teachers.flatMap((t) => recordIds(t).map((key) => [key, pickTeacherSummary(t)])));
  return rooms.map((room) => ({
    ...room,
    _id: room._id || room.id,
    id: idOf(room),
    capacity: normalizedCapacity(room.capacity),
    studentCount: room.studentCount ?? (Array.isArray(room.students) ? room.students.length : 0),
    classTeacherId: room.classTeacherId
      ? (typeof room.classTeacherId === 'object' && room.classTeacherId.name
          ? pickTeacherSummary(room.classTeacherId)
          : teacherMap.get(String(room.classTeacherId)) || room.classTeacherId)
      : null,
  }));
}

// Retrieves paginated classrooms with optional session, class, or section filtering.
export const getClassRooms = async (req, res) => {
  try {
    const { sessionId, className, sectionName, status, page = 1, limit = 50 } = req.query;
    if (sessionId === 'legacy') {
      return sendSuccess(res, undefined, { classRooms: [], total: 0, page: 1, pages: 0 });
    }
    const scope = getAcademicScope();
    const targetSession = sessionId || req.academicSessionId || scope?.sessionId;
    if (scope && (!targetSession || String(targetSession) === String(scope.sessionId))) {
      await ensureDefaultSectionsForScope(req, scope);
    }
    const filter = {};
    if (targetSession) filter.sessionId = toObjectId(targetSession) || targetSession;
    if (className) filter.className = toClassName(className);
    if (sectionName) filter.sectionName = toSectionName(sectionName);
    if (status) filter.status = status;

    const skip = (Number(page) - 1) * Number(limit);

    if (checkFallback()) {
      const store = readProcurement(req);
      let all = await store.find('classRooms', filter);
      if (!status) all = all.filter((room) => room.status !== 'archived');
      all.sort((a, b) =>
        String(a.className || '').localeCompare(String(b.className || ''), undefined, { numeric: true }) ||
        String(a.sectionName || '').localeCompare(String(b.sectionName || ''), undefined, { numeric: true })
      );
      const sliced = await hydrateClassRooms(store, all.slice(skip, skip + Number(limit)));
      return sendSuccess(res, undefined, {
        classRooms: sliced,
        total: all.length,
        page: Number(page),
        pages: Math.ceil(all.length / Number(limit)),
      });
    }

    if (!status) filter.status = { $ne: 'archived' };
    const [rawClassRooms, total] = await Promise.all([
      ClassRoom.find(filter)
        .populate('classTeacherId', 'name employeeId email phone photo designation')
        .populate('sessionId', 'sessionName startDate endDate isCurrent')
        .sort({ className: 1, sectionName: 1 })
        .skip(skip)
        .limit(Number(limit))
        .lean(),
      ClassRoom.countDocuments(filter),
    ]);
    const classRooms = rawClassRooms.map((room) => ({ ...room, capacity: normalizedCapacity(room.capacity) }));

    return sendSuccess(res, undefined, {
      classRooms,
      total,
      page: Number(page),
      pages: Math.ceil(total / Number(limit)),
    });
  } catch (err) {
    return sendError(res, err.message || 'Server error', err.statusCode || 500, err);
  }
};

// Retrieves all active classrooms for a specific academic session.
export const getClassRoomsBySession = async (req, res) => {
  try {
    const scope = getAcademicScope();
    if (scope && String(req.params.sessionId) === String(scope.sessionId)) {
      await ensureDefaultSectionsForScope(req, scope);
    }
    if (checkFallback()) {
      const store = readProcurement(req);
      const raw = await store.find('classRooms', { sessionId: req.params.sessionId });
      const active = raw.filter((room) => room.status !== 'archived');
      const classRooms = await hydrateClassRooms(store, active);
      const session = await store.get('academicSessions', req.params.sessionId);
      return sendSuccess(res, undefined, { session, classRooms, total: classRooms.length });
    }
    const sessionObjId = toObjectId(req.params.sessionId);
    if (!sessionObjId) {
      return sendBadRequest(res, 'Invalid session ID');
    }

    const [rawClassRooms, session] = await Promise.all([
      ClassRoom.find({ sessionId: sessionObjId, status: { $ne: 'archived' } })
        .populate('classTeacherId', 'name employeeId email phone photo designation')
        .sort({ className: 1, sectionName: 1 })
        .lean(),
      AcademicSession.findById(sessionObjId).lean(),
    ]);
    const classRooms = rawClassRooms.map((room) => ({ ...room, capacity: normalizedCapacity(room.capacity) }));

    return sendSuccess(res, undefined, { session, classRooms, total: classRooms.length });
  } catch (err) {
    return sendError(res, err.message || 'Server error', err.statusCode || 500, err);
  }
};

// Retrieves full details for a single classroom by ID.
export const getClassRoomById = async (req, res) => {
  try {
    const { id } = req.params;
    if (checkFallback()) {
      const store = readProcurement(req);
      const room = await store.get('classRooms', id);
      if (!room) return sendNotFound(res, 'Classroom not found');
      const [hydrated] = await hydrateClassRooms(store, [room]);
      const session = room.sessionId ? await store.get('academicSessions', String(room.sessionId)) : null;
      const timetable = room.timetableId ? await store.get('classTimetables', String(room.timetableId)) : null;
      return sendSuccess(res, undefined, {
        classRoom: { ...hydrated, sessionId: session || hydrated.sessionId, timetableId: timetable || hydrated.timetableId },
      });
    }

    if (!toObjectId(id)) {
      return sendBadRequest(res, 'Invalid classroom ID');
    }

    const classRoom = await ClassRoom.findById(id)
      .populate('classTeacherId', 'name employeeId email phone photo designation')
      .populate('sessionId', 'sessionName startDate endDate isCurrent status')
      .populate('timetableId')
      .lean();

    if (!classRoom) {
      return sendNotFound(res, 'Classroom not found');
    }

    return sendSuccess(res, undefined, {
      classRoom: { ...classRoom, capacity: normalizedCapacity(classRoom.capacity) },
    });
  } catch (err) {
    return sendError(res, err.message || 'Server error', err.statusCode || 500, err);
  }
};

// Creates a session-scoped classroom (supports Section A–Z, 1–99, or custom section names).
export const createClassRoom = async (req, res) => {
  try {
    const { sessionId, room, capacity, classTeacherId } = req.body;
    const rawClassName = req.body.className || req.body.class;
    const rawSectionName = req.body.sectionName || req.body.section || req.body.customSectionName;

    if (!sessionId || !rawClassName || !rawSectionName) {
      return sendBadRequest(res, 'sessionId, className and sectionName are required');
    }

    const store = readProcurement(req);
    const session = await store.get('academicSessions', sessionId);
    if (!session) {
      return sendNotFound(res, 'Academic session not found');
    }

    if (session.status === 'completed' || (!session.isCurrent && getAcademicScope())) {
      return sendBadRequest(res, 'Choose the active academic session.');
    }
    const scope = getAcademicScope();
    const grade = scope?.grades.length ? academicGrade(scope, rawClassName) : null;
    const className = grade?.name || normalizeClassName(rawClassName);
    if (!className) {
      return sendBadRequest(res, 'Select a valid class from Nursery to Class 12.');
    }
    const sectionName = normalizeSectionName(rawSectionName);
    if (!sectionName) {
      return sendBadRequest(res, 'Enter a valid section name (A–Z, 1–99, or up to 40 letters/numbers).');
    }
    const seats = parseOptionalCapacity(capacity);
    const actorName = req.user?.name || 'admin';
    const trimmedRoom = String(room || '').trim();
    const displayName = formatDisplayName(className, sectionName, session.sessionName);

    const classRoom = await writeProcurement(
      req,
      ['academicSessions', 'classRooms', 'teachers', 'classTeacherHistories'],
      async (db) => {
        await db.lockAcademicSettings();
        const current = await db.get('academicSessions', sessionId);
        if (!current || current.status === 'completed' || (scope && !current.isCurrent)) {
          throw makeHttpError('Session is read-only.', 409);
        }
        const existingRooms = await db.find('classRooms', { sessionId });
        const duplicate = existingRooms.find(
          (r) =>
            r.status !== 'archived' &&
            r.className === className &&
            classKey(r.sectionName) === classKey(sectionName)
        );
        if (duplicate) {
          throw makeHttpError('This class and section already exist in the session.', 409);
        }
        if (trimmedRoom) {
          const roomTaken = existingRooms.find(
            (r) =>
              r.status !== 'archived' &&
              String(r.room || '').trim().toLowerCase() === trimmedRoom.toLowerCase()
          );
          if (roomTaken) {
            throw makeHttpError(
              `Lecture room "${trimmedRoom}" is already assigned to ${roomTaken.displayName || `${formatClassName(roomTaken.className)} - ${formatSectionName(roomTaken.sectionName)}`}.`,
              409
            );
          }
        }
        let created = await db.create('classRooms', {
          sessionId,
          sessionName: session.sessionName,
          className,
          sectionName,
          displayName,
          room: trimmedRoom,
          capacity: seats,
          students: [],
          studentCount: 0,
          createdBy: actorName,
        });
        if (classTeacherId) {
          created = await applyClassTeacherChange(db, created, classTeacherId, actorName, 'Assigned at section creation');
        }
        const [hydrated] = await hydrateClassRooms(db, [created]);
        return hydrated;
      }
    );

    return sendCreated(res, 'Section created successfully.', { classRoom });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({
        success: false,
        message: 'A classroom for this class and section already exists in this session',
      });
    }
    return sendError(res, err.message || 'Server error', err.statusCode || 500, err);
  }
};

// Updates classroom parameters (room number, capacity, status).
export const updateClassRoom = async (req, res) => {
  try {
    const { id } = req.params;
    const { room, capacity, status } = req.body;
    const patch = {};
    if (room !== undefined) patch.room = String(room || '').trim();
    if (capacity !== undefined) {
      patch.capacity = parseOptionalCapacity(capacity);
    }
    if (status !== undefined) patch.status = status;

    const classRoom = await writeProcurement(req, ['classRooms', 'teachers'], async (db) => {
      const existing = await db.get('classRooms', id);
      if (!existing) throw makeHttpError('Classroom not found', 404);
      if (patch.room) {
        const siblings = await db.find('classRooms', { sessionId: String(existing.sessionId) });
        const roomTaken = siblings.find(
          (r) =>
            !recordIds(existing).includes(idOf(r)) &&
            r.status !== 'archived' &&
            String(r.room || '').trim().toLowerCase() === patch.room.toLowerCase()
        );
        if (roomTaken) {
          throw makeHttpError(
            `Lecture room "${patch.room}" is already assigned to ${roomTaken.displayName || `${formatClassName(roomTaken.className)} - ${formatSectionName(roomTaken.sectionName)}`}.`,
            409
          );
        }
      }
      const updated = await db.update('classRooms', idOf(existing), patch);
      const [hydrated] = await hydrateClassRooms(db, [updated]);
      return hydrated;
    });

    return sendSuccess(res, 'Section updated successfully.', { classRoom });
  } catch (err) {
    return sendError(res, err.message || 'Server error', err.statusCode || 500, err);
  }
};

// Deletes an empty section (and cleans up its linked timetable and teacher history).
// Refuses deletion if students are still enrolled in the section.
export const deleteClassRoom = async (req, res) => {
  try {
    const { id } = req.params;
    const actorName = req.user?.name || 'admin';

    await writeProcurement(
      req,
      ['classRooms', 'classTimetables', 'classTeacherHistories', 'teachers', 'studentSessionHistories'],
      async (db) => {
        const room = await db.get('classRooms', id);
        if (!room) throw makeHttpError('Classroom not found', 404);

        const roomId = idOf(room);
        const activeSiblings = (await db.find('classRooms', {
          sessionId: String(room.sessionId),
          className: room.className,
        })).filter((candidate) => candidate.status !== 'archived' && !recordIds(room).includes(idOf(candidate)));
        if (activeSiblings.length === 0) {
          throw makeHttpError(
            'Each class keeps at least one section (default Section A). Create another section before deleting this one.',
            409
          );
        }

        const activeRosterCount = Array.isArray(room.students) ? room.students.length : 0;
        const activeEnrollments = await db.find('studentSessionHistories', {
          sessionId: String(room.sessionId),
          classRoomId: roomId,
          status: 'active',
        });
        if (activeRosterCount > 0 || activeEnrollments.length > 0) {
          throw makeHttpError(
            'Move all students to another section before deleting this section.',
            409
          );
        }

        const prevTeacherId = room.classTeacherId ? String(room.classTeacherId) : null;
        const activeHistory = await db.find('classTeacherHistories', {
          classRoomId: roomId,
          isCurrent: true,
        });
        const now = new Date();
        for (const entry of activeHistory) {
          await db.update('classTeacherHistories', idOf(entry), {
            isCurrent: false,
            removedAt: now,
            removedBy: actorName,
          });
        }

        const timetables = await db.find('classTimetables', { sessionId: String(room.sessionId) });
        for (const tt of timetables) {
          const matchesRoom =
            (room.timetableId && recordIds(tt).includes(String(room.timetableId))) ||
            (tt.classRoomId && recordIds(room).includes(String(tt.classRoomId))) ||
            (tt.className === room.className && classKey(tt.sectionName) === classKey(room.sectionName));
          if (matchesRoom) {
            await db.remove('classTimetables', idOf(tt));
          }
        }

        await db.remove('classRooms', roomId);
        if (prevTeacherId) {
          await syncTeacherClassSummary(db, prevTeacherId);
        }
      }
    );

    return sendSuccess(res, 'Section deleted successfully.');
  } catch (err) {
    return sendError(res, err.message || 'Server error', err.statusCode || 500, err);
  }
};

// Assigns a teacher as the class teacher for a single section (supports teachers leading multiple sections).
export const assignClassTeacher = async (req, res) => {
  try {
    const { id } = req.params;
    const { teacherId, notes } = req.body;

    if (!teacherId) {
      return sendBadRequest(res, 'teacherId is required');
    }

    const actorName = req.user?.name || 'admin';
    const classRoom = await writeProcurement(
      req,
      ['classRooms', 'teachers', 'classTeacherHistories'],
      async (db) => {
        const room = await db.get('classRooms', id);
        if (!room) throw makeHttpError('Classroom not found', 404);
        const updated = await applyClassTeacherChange(db, room, teacherId, actorName, notes);
        const [hydrated] = await hydrateClassRooms(db, [updated]);
        return hydrated;
      }
    );

    return sendSuccess(
      res,
      `${classRoom.classTeacherName || 'Teacher'} assigned as class teacher for ${classRoom.displayName || formatSectionName(classRoom.sectionName)}`,
      { classRoom }
    );
  } catch (err) {
    return sendError(res, err.message || 'Server error', err.statusCode || 500, err);
  }
};

// Bulk-assigns either one class teacher to all sections of a class, or section-wise teachers.
export const bulkAssignClassTeacher = async (req, res) => {
  try {
    const { sessionId, className: rawClassName, mode, teacherId, assignments, notes = '' } = req.body || {};
    if (!sessionId || !rawClassName) {
      return sendBadRequest(res, 'sessionId and className are required');
    }
    const className = normalizeClassName(rawClassName) || String(rawClassName).trim();
    const actorName = req.user?.name || 'admin';

    const classRooms = await writeProcurement(
      req,
      ['classRooms', 'teachers', 'classTeacherHistories'],
      async (db) => {
        const sessionRooms = (await db.find('classRooms', { sessionId, className })).filter(
          (room) => room.status !== 'archived'
        );
        if (!sessionRooms.length) {
          throw makeHttpError('Create at least one section for this class first.', 400);
        }

        const updated = [];
        if (mode === 'all') {
          for (const room of sessionRooms) {
            updated.push(await applyClassTeacherChange(db, room, teacherId || null, actorName, notes));
          }
        } else if (mode === 'section') {
          if (!Array.isArray(assignments)) {
            throw makeHttpError('Provide section-wise teacher assignments.', 400);
          }
          for (const item of assignments) {
            const room = sessionRooms.find((candidate) => recordIds(candidate).includes(String(item.classRoomId)));
            if (!room) throw makeHttpError('One of the selected sections was not found.', 404);
            const currentId = room.classTeacherId ? String(room.classTeacherId) : '';
            const nextId = item.teacherId ? String(item.teacherId) : '';
            if (currentId === nextId) {
              updated.push(room);
              continue;
            }
            updated.push(await applyClassTeacherChange(db, room, nextId || null, actorName, notes));
          }
        } else {
          throw makeHttpError('Choose mode "all" or "section".', 400);
        }
        return hydrateClassRooms(db, updated);
      }
    );

    return sendSuccess(res, 'Class teacher assignments saved.', { classRooms });
  } catch (err) {
    return sendError(res, err.message || 'Server error', err.statusCode || 500, err);
  }
};

// Removes the currently assigned class teacher from a classroom.
export const removeClassTeacher = async (req, res) => {
  try {
    const { id } = req.params;
    const actorName = req.user?.name || 'admin';

    const classRoom = await writeProcurement(
      req,
      ['classRooms', 'teachers', 'classTeacherHistories'],
      async (db) => {
        const room = await db.get('classRooms', id);
        if (!room) throw makeHttpError('Classroom not found', 404);
        if (!room.classTeacherId) throw makeHttpError('No class teacher is assigned to this classroom', 400);
        const updated = await applyClassTeacherChange(db, room, null, actorName, req.body?.reason || '');
        const [hydrated] = await hydrateClassRooms(db, [updated]);
        return hydrated;
      }
    );

    return sendSuccess(res, 'Class teacher removed from classroom', { classRoom });
  } catch (err) {
    return sendError(res, err.message || 'Server error', err.statusCode || 500, err);
  }
};

// Retrieves teacher assignment history for a given classroom.
export const getClassTeacherHistory = async (req, res) => {
  try {
    const { id } = req.params;
    if (checkFallback()) {
      const store = readProcurement(req);
      const history = (await store.find('classTeacherHistories', { classRoomId: id }))
        .sort((a, b) => new Date(b.assignedAt || 0) - new Date(a.assignedAt || 0));
      return sendSuccess(res, undefined, { history, total: history.length });
    }

    const history = await ClassTeacherHistory.find({ classRoomId: id })
      .populate('teacherId', 'name employeeId email photo designation')
      .sort({ assignedAt: -1 })
      .lean();

    return sendSuccess(res, undefined, { history, total: history.length });
  } catch (err) {
    return sendError(res, err.message || 'Server error', err.statusCode || 500, err);
  }
};

// Retrieves historical classrooms assigned to a teacher.
export const getTeacherClassHistory = async (req, res) => {
  try {
    const { teacherId } = req.params;

    const teacher = await Teacher.findById(teacherId)
      .select('name firstName lastName employeeId email photo designation currentClassRoomId currentClassRoomName isClassTeacher')
      .lean();

    if (!teacher) return sendNotFound(res, 'Teacher not found');

    const history = await ClassTeacherHistory.find({ teacherId })
      .populate('classRoomId', 'displayName className sectionName room capacity')
      .populate('sessionId', 'sessionName startDate endDate isCurrent')
      .sort({ assignedAt: -1 })
      .lean();

    const current = history.find((h) => h.isCurrent) || null;

    return sendSuccess(res, undefined, {
      teacher,
      currentClassRoom: current,
      history,
      total: history.length,
    });
  } catch (err) {
    return sendError(res, err.message || 'Server error', err.statusCode || 500, err);
  }
};

// Retrieves all students enrolled in a given class across all sections for the active session.
export const getStudentsByClass = async (req, res) => {
  try {
    const className = normalizeClassName(req.params.className) || String(req.params.className || '').trim();
    if (!className) return sendBadRequest(res, 'className is required');
    const normalizeRow = (student) => {
      const rawSection = student.section || student.sectionName || '';
      const canonicalSec = normalizeSectionName(rawSection) || rawSection;
      return {
        ...student,
        class: normalizeClassName(student.class || student.className) || student.class,
        section: canonicalSec,
        sectionName: canonicalSec,
      };
    };
    const roster = await scopedStudentRoster(req, { personal: false });
    if (roster) {
      const students = roster
        .filter((student) => normalizeClassName(student.class || student.className) === className)
        .map(normalizeRow)
        .sort((a, b) =>
          String(a.section || '').localeCompare(String(b.section || ''), undefined, { numeric: true }) ||
          (Number(a.rollNumber) || 99999) - (Number(b.rollNumber) || 99999) ||
          String(a.name || '').localeCompare(String(b.name || ''))
        );
      return sendSuccess(res, undefined, { className, students, total: students.length });
    }
    const filter = { class: className, ...studentVisibilityFilter };
    const rawStudents = checkFallback()
      ? (await readProcurement(req).find('students', { class: className })).filter((s) => !isStudentUnavailable(s))
      : await Student.find(filter)
          .select('name admissionNumber rollNumber gender email photo contactNumber parentName status class section academicYear currentClassRoomId')
          .sort({ section: 1, rollNumber: 1, name: 1 })
          .lean();
    const students = rawStudents.map(normalizeRow);
    return sendSuccess(res, undefined, { className, students, total: students.length });
  } catch (err) {
    return sendError(res, err.message || 'Server error', err.statusCode || 500, err);
  }
};

// Moves a single student to another created section of the same class.
export const moveStudentSection = async (req, res) => {
  try {
    const { id: sourceRoomId, studentId } = req.params;
    const { targetClassRoomId } = req.body || {};
    if (!targetClassRoomId) return sendBadRequest(res, 'Choose a target section.');

    const store = readProcurement(req);
    const isUnassignedSource = sourceRoomId === 'unassigned';
    const [sourceRoom, targetRoom] = await Promise.all([
      isUnassignedSource ? null : store.get('classRooms', sourceRoomId),
      store.get('classRooms', targetClassRoomId),
    ]);
    if (!isUnassignedSource && !sourceRoom) return sendNotFound(res, 'Source section not found.');
    if (!targetRoom || targetRoom.status === 'archived') {
      return sendNotFound(res, 'Target section not found.');
    }
    if (sourceRoom) {
      if (String(sourceRoom.sessionId) !== String(targetRoom.sessionId)) {
        return sendBadRequest(res, 'Sections must belong to the same academic session.');
      }
      if (sourceRoom.className !== targetRoom.className) {
        return sendBadRequest(res, 'Move students between sections of the same class.');
      }
      if (idOf(sourceRoom) === idOf(targetRoom)) {
        return sendBadRequest(res, 'Student is already in this section.');
      }
    }
    const currentCount = targetRoom.studentCount ?? targetRoom.students?.length ?? 0;
    if (hasCapacityLimit(targetRoom.capacity) && currentCount >= Number(targetRoom.capacity)) {
      return sendError(res, `${formatSectionName(targetRoom.sectionName)} is at full capacity.`, 409);
    }

    const updatedStudent = await updateEnrolledStudent(req, studentId, {
      class: targetRoom.className,
      section: targetRoom.sectionName,
    });
    if (!updatedStudent) {
      return sendError(res, 'Set an active academic session and class range before moving students.', 409);
    }

    return sendSuccess(res, `Student moved to ${formatSectionName(targetRoom.sectionName)}.`, {
      student: updatedStudent,
      targetClassRoomId: idOf(targetRoom),
    });
  } catch (err) {
    return sendError(res, err.message || 'Server error', err.statusCode || 500, err);
  }
};

// Moves multiple students to another created section of the same class.
export const bulkMoveStudents = async (req, res) => {
  try {
    const { id: sourceRoomId } = req.params;
    const { studentIds, targetClassRoomId } = req.body || {};
    if (!Array.isArray(studentIds) || studentIds.length === 0 || !targetClassRoomId) {
      return sendBadRequest(res, 'Select students and a target section.');
    }

    const store = readProcurement(req);
    const isUnassignedSource = sourceRoomId === 'unassigned';
    const [sourceRoom, targetRoom] = await Promise.all([
      isUnassignedSource ? null : store.get('classRooms', sourceRoomId),
      store.get('classRooms', targetClassRoomId),
    ]);
    if (!isUnassignedSource && !sourceRoom) return sendNotFound(res, 'Source section not found.');
    if (!targetRoom || targetRoom.status === 'archived') {
      return sendNotFound(res, 'Target section not found.');
    }
    if (sourceRoom) {
      if (String(sourceRoom.sessionId) !== String(targetRoom.sessionId) || sourceRoom.className !== targetRoom.className) {
        return sendBadRequest(res, 'Target section must belong to the same class and session.');
      }
      if (idOf(sourceRoom) === idOf(targetRoom)) {
        return sendBadRequest(res, 'Choose a different target section.');
      }
    }
    const currentCount = targetRoom.studentCount ?? targetRoom.students?.length ?? 0;
    if (hasCapacityLimit(targetRoom.capacity) && currentCount + studentIds.length > Number(targetRoom.capacity)) {
      return sendError(
        res,
        `${formatSectionName(targetRoom.sectionName)} only has ${Math.max(0, Number(targetRoom.capacity) - currentCount)} seat(s) available.`,
        409
      );
    }

    const moved = [];
    const errors = [];
    for (const sid of [...new Set(studentIds.map(String))]) {
      try {
        await updateEnrolledStudent(req, sid, {
          class: targetRoom.className,
          section: targetRoom.sectionName,
        });
        moved.push(sid);
      } catch (err) {
        errors.push({ studentId: sid, reason: err.message });
      }
    }

    return sendSuccess(
      res,
      `${moved.length} student(s) moved to ${formatSectionName(targetRoom.sectionName)}.`,
      { moved, errors }
    );
  } catch (err) {
    return sendError(res, err.message || 'Server error', err.statusCode || 500, err);
  }
};

// Enrolls students into a classroom and records session history.
export const enrollStudents = async (req, res) => {
  try {
    const { id } = req.params;
    const { studentIds } = req.body;

    if (!Array.isArray(studentIds) || studentIds.length === 0) {
      return sendBadRequest(res, 'studentIds array is required');
    }

    const classRoom = await ClassRoom.findById(id);
    if (!classRoom) return sendNotFound(res, 'Classroom not found');
    if (classRoom.status !== 'active') {
      return sendBadRequest(res, 'Cannot enroll into an archived/completed classroom');
    }

    const actorName = req.user?.name || 'admin';
    const results = { enrolled: [], skipped: [], errors: [] };

    for (const sid of studentIds) {
      try {
        const student = await Student.findById(sid);
        if (!student) {
          results.errors.push({ id: sid, reason: 'Student not found' });
          continue;
        }
        if (isStudentUnavailable(student)) {
          results.errors.push({ id: sid, reason: 'Restore the student to Regular before changing class placement.' });
          continue;
        }

        if (classRoom.students.some((s) => s.equals(student._id))) {
          results.skipped.push({ id: sid, reason: 'Already enrolled' });
          continue;
        }

        if (hasCapacityLimit(classRoom.capacity) && classRoom.studentCount >= Number(classRoom.capacity)) {
          results.errors.push({ id: sid, reason: 'Classroom at full capacity' });
          continue;
        }

        await StudentSessionHistory.findOneAndUpdate(
          { studentId: student._id, sessionId: classRoom.sessionId },
          {
            studentId: student._id,
            studentName: student.name,
            admissionNumber: student.admissionNumber,
            sessionId: classRoom.sessionId,
            sessionName: classRoom.sessionName,
            classRoomId: classRoom._id,
            className: classRoom.className,
            sectionName: classRoom.sectionName,
            rollNumber: student.rollNumber,
            classTeacherId: classRoom.classTeacherId || null,
            classTeacherName: classRoom.classTeacherName || '',
            action: 'enrolled',
            status: 'active',
            enrolledAt: new Date(),
            enrolledBy: actorName,
          },
          { upsert: true, new: true }
        );

        classRoom.students.push(student._id);

        await Student.findByIdAndUpdate(student._id, {
          currentClassRoomId: classRoom._id,
          sessionId: classRoom.sessionId,
          academicYear: classRoom.sessionName,
          class: classRoom.className,
          section: classRoom.sectionName,
        });

        results.enrolled.push({ id: sid, name: student.name });
      } catch (e) {
        results.errors.push({ id: sid, reason: e.message });
      }
    }

    classRoom.studentCount = classRoom.students.length;
    await classRoom.save();

    return sendSuccess(res, `${results.enrolled.length} student(s) enrolled`, {
      results,
      classRoom: { _id: classRoom._id, displayName: classRoom.displayName, studentCount: classRoom.studentCount },
    });
  } catch (err) {
    return sendError(res, err.message || 'Server error', err.statusCode || 500, err);
  }
};

// Removes a student from a classroom.
export const removeStudent = async (req, res) => {
  try {
    const { id, studentId } = req.params;

    const classRoom = await ClassRoom.findById(id);
    if (!classRoom) return sendNotFound(res, 'Classroom not found');

    const before = classRoom.students.length;
    classRoom.students = classRoom.students.filter((s) => !s.equals(toObjectId(studentId)));

    if (classRoom.students.length === before) {
      return sendNotFound(res, 'Student is not enrolled in this classroom');
    }

    classRoom.studentCount = classRoom.students.length;
    await classRoom.save();

    await StudentSessionHistory.findOneAndUpdate(
      { studentId, sessionId: classRoom.sessionId, status: 'active' },
      { status: 'completed', completedAt: new Date(), completedBy: req.user?.name || 'admin', action: 'transferred' }
    );

    await Student.findOneAndUpdate(
      { _id: studentId, currentClassRoomId: classRoom._id },
      { currentClassRoomId: null }
    );

    return sendSuccess(res, 'Student removed from classroom', {
      studentCount: classRoom.studentCount,
    });
  } catch (err) {
    return sendError(res, err.message || 'Server error', err.statusCode || 500, err);
  }
};

// Retrieves all students enrolled in a classroom.
export const getClassStudents = async (req, res) => {
  try {
    const { id } = req.params;
    if (checkFallback()) {
      const store = readProcurement(req);
      const room = await store.get('classRooms', id);
      if (!room) return sendNotFound(res, 'Classroom not found');
      const ids = (room.students || []).map(String);
      const allStudents = ids.length ? await store.byIds('students', ids) : [];
      const students = getAcademicScope()?.readOnly
        ? allStudents
        : allStudents.filter((student) => !isStudentUnavailable(student));
      return sendSuccess(res, undefined, {
        classRoom: { _id: room._id || room.id, displayName: room.displayName, sessionName: room.sessionName },
        students,
        total: students.length,
      });
    }

    const classRoom = await ClassRoom.findById(id)
      .populate({
        path: 'students',
        select: 'name admissionNumber rollNumber gender email photo contactNumber status academicYear section class',
        ...(!getAcademicScope()?.readOnly && { match: studentVisibilityFilter }),
      })
      .lean();

    if (!classRoom) return sendNotFound(res, 'Classroom not found');

    return sendSuccess(res, undefined, {
      classRoom: { _id: classRoom._id, displayName: classRoom.displayName, sessionName: classRoom.sessionName },
      students: classRoom.students || [],
      total: classRoom.students?.length ?? classRoom.studentCount,
    });
  } catch (err) {
    return sendError(res, err.message || 'Server error', err.statusCode || 500, err);
  }
};

// Assigns or clones a timetable for a classroom.
export const assignTimetable = async (req, res) => {
  try {
    const { id } = req.params;
    const { timetableId, cloneFromTimetableId, masterPeriodId } = req.body;

    const classRoom = await ClassRoom.findById(id);
    if (!classRoom) return sendNotFound(res, 'Classroom not found');

    let timetable;

    if (timetableId) {
      timetable = await ClassTimetable.findById(timetableId);
      if (!timetable) return sendNotFound(res, 'Timetable not found');

      timetable.sessionId = classRoom.sessionId;
      timetable.sessionName = classRoom.sessionName;
      timetable.classRoomId = classRoom._id;
      await timetable.save();
    } else if (cloneFromTimetableId) {
      const source = await ClassTimetable.findById(cloneFromTimetableId).lean();
      if (!source) return sendNotFound(res, 'Source timetable not found');

      const { _id, createdAt, updatedAt, ...rest } = source;
      timetable = await ClassTimetable.create({
        ...rest,
        classSectionKey: `${classRoom.className} - ${classRoom.sectionName}`,
        className: classRoom.className,
        sectionName: classRoom.sectionName,
        sessionId: classRoom.sessionId,
        sessionName: classRoom.sessionName,
        classRoomId: classRoom._id,
        createdBy: req.user?.name || 'admin',
      });
    } else if (masterPeriodId) {
      timetable = await ClassTimetable.create({
        classSectionKey: `${classRoom.className} - ${classRoom.sectionName}`,
        className: classRoom.className,
        sectionName: classRoom.sectionName,
        sessionId: classRoom.sessionId,
        sessionName: classRoom.sessionName,
        classRoomId: classRoom._id,
        masterPeriodId,
        allocations: [],
        createdBy: req.user?.name || 'admin',
      });
    } else {
      return sendBadRequest(res, 'Provide one of: timetableId, cloneFromTimetableId, or masterPeriodId');
    }

    classRoom.timetableId = timetable._id;
    classRoom.masterPeriodId = String(timetable.masterPeriodId || masterPeriodId || '');
    await classRoom.save();

    return sendSuccess(res, 'Timetable assigned to classroom', {
      timetable,
      classRoom: { _id: classRoom._id, displayName: classRoom.displayName, timetableId: classRoom.timetableId },
    });
  } catch (err) {
    return sendError(res, err.message || 'Server error', err.statusCode || 500, err);
  }
};

// Retrieves the timetable associated with a classroom.
export const getClassTimetable = async (req, res) => {
  try {
    const { id } = req.params;
    const store = readProcurement(req);
    const classRoom = await store.get('classRooms', id);
    if (!classRoom) return sendNotFound(res, 'Classroom not found');

    if (classRoom.timetableId) {
      const timetable = await store.get('classTimetables', String(classRoom.timetableId));
      if (timetable) return sendSuccess(res, undefined, { timetable });
    }
    const candidates = await store.find('classTimetables', { sessionId: String(classRoom.sessionId) });
    const match = candidates.find(
      (tt) =>
        (tt.scheduleType || 'regular') === 'regular' &&
        ((tt.classRoomId && recordIds(classRoom).includes(String(tt.classRoomId))) ||
          (tt.className === classRoom.className && classKey(tt.sectionName) === classKey(classRoom.sectionName)))
    );
    return sendSuccess(res, match ? undefined : 'No timetable assigned yet', { timetable: match || null });
  } catch (err) {
    return sendError(res, err.message || 'Server error', err.statusCode || 500, err);
  }
};

// Retrieves the full academic and enrollment history for a student across all sessions.
export const getStudentFullHistory = async (req, res) => {
  try {
    const { studentId } = req.params;

    let student;
    if (isValidObjectId(studentId)) {
      student = await Student.findById(studentId)
        .select('name admissionNumber rollNumber email gender photo status academicYear currentClassRoomId sessionId className sectionName promotionHistory')
        .populate('currentClassRoomId', 'displayName className sectionName classTeacherId classTeacherName sessionName room')
        .lean();
    }
    if (!student) {
      student = await Student.findOne({ admissionNumber: studentId.toUpperCase() })
        .select('name admissionNumber rollNumber email gender photo status academicYear currentClassRoomId sessionId className sectionName promotionHistory')
        .populate('currentClassRoomId', 'displayName className sectionName classTeacherId classTeacherName sessionName room')
        .lean();
    }

    if (!student) {
      return sendNotFound(res, 'Student not found');
    }

    const history = await StudentSessionHistory.find({ studentId: student._id })
      .populate('sessionId', 'sessionName startDate endDate isCurrent')
      .populate('classTeacherId', 'name employeeId email photo')
      .sort({ enrolledAt: 1 })
      .lean();

    let currentClassRoom = student.currentClassRoomId || null;
    if (currentClassRoom && currentClassRoom.classTeacherId) {
      const ct = await Teacher.findById(currentClassRoom.classTeacherId)
        .select('name employeeId email photo')
        .lean();
      currentClassRoom = { ...currentClassRoom, classTeacher: ct };
    }

    return sendSuccess(res, undefined, {
      student: {
        _id: student._id,
        name: student.name,
        admissionNumber: student.admissionNumber,
        email: student.email,
        gender: student.gender,
        photo: student.photo,
        status: student.status,
        rollNumber: student.rollNumber,
        currentClass: currentClassRoom
          ? {
              _id: currentClassRoom._id,
              displayName: currentClassRoom.displayName,
              className: currentClassRoom.className,
              sectionName: currentClassRoom.sectionName,
              sessionName: currentClassRoom.sessionName,
              classTeacher: currentClassRoom.classTeacher || null,
              classTeacherName: currentClassRoom.classTeacherName,
              room: currentClassRoom.room,
              status: 'active',
            }
          : null,
      },
      history,
      totalSessions: history.length,
    });
  } catch (err) {
    return sendError(res, err.message || 'Server error', err.statusCode || 500, err);
  }
};

// Promotes all students in a classroom to a new session and classroom.
export const promoteClassRoom = async (req, res) => {
  try {
    const { id } = req.params;

    if (getAcademicScope()?.grades.length) {
      return sendError(res, 'Use Session Management to promote students for the next academic session.', 409);
    }
    const { targetSessionId, targetClassName: rawTargetClass, targetSectionName: rawTargetSection, action = 'promote' } = req.body;

    if (!targetSessionId || !rawTargetClass || !rawTargetSection) {
      return sendBadRequest(res, 'targetSessionId, targetClassName and targetSectionName are required');
    }

    const [sourceRoom, targetSession] = await Promise.all([
      ClassRoom.findById(id).populate('students'),
      AcademicSession.findById(targetSessionId),
    ]);

    if (!sourceRoom) return sendNotFound(res, 'Source classroom not found');
    if (!targetSession) return sendNotFound(res, 'Target session not found');

    const actorName = req.user?.name || 'admin';
    const targetClassName = toClassName(rawTargetClass);
    const targetSectionName = toSectionName(rawTargetSection);
    if (!normalizeClassName(targetClassName) || !normalizeSectionName(targetSectionName)) {
      return sendBadRequest(res, 'Choose a valid target class and section.');
    }
    const displayName = formatDisplayName(targetClassName, targetSectionName, targetSession.sessionName);

    let targetRoom = await ClassRoom.findOne({
      sessionId: targetSession._id,
      className: targetClassName,
      sectionName: targetSectionName,
    });

    if (!targetRoom) {
      targetRoom = await ClassRoom.create({
        sessionId: targetSession._id,
        sessionName: targetSession.sessionName,
        className: targetClassName,
        sectionName: targetSectionName,
        displayName,
        createdBy: actorName,
      });
    }

    const now = new Date();
    const results = { promoted: [], skipped: [], errors: [] };

    for (const student of sourceRoom.students) {
      try {
        await StudentSessionHistory.findOneAndUpdate(
          { studentId: student._id, sessionId: sourceRoom.sessionId, status: 'active' },
          { status: 'completed', completedAt: now, completedBy: actorName, action }
        );

        if (targetRoom.students.some((s) => s.equals(student._id))) {
          results.skipped.push({ id: student._id, name: student.name, reason: 'Already enrolled in target' });
          continue;
        }

        await StudentSessionHistory.findOneAndUpdate(
          { studentId: student._id, sessionId: targetSession._id },
          {
            studentId: student._id,
            studentName: student.name,
            admissionNumber: student.admissionNumber,
            sessionId: targetSession._id,
            sessionName: targetSession.sessionName,
            classRoomId: targetRoom._id,
            className: targetClassName,
            sectionName: targetSectionName,
            rollNumber: student.rollNumber,
            action: action === 'passout' ? 'passout' : 'promoted',
            status: action === 'passout' ? 'completed' : 'active',
            enrolledAt: now,
            enrolledBy: actorName,
          },
          { upsert: true, new: true }
        );

        await Student.findByIdAndUpdate(student._id, {
          $push: {
            promotionHistory: {
              fromClass: sourceRoom.className,
              toClass: targetClassName,
              fromSection: sourceRoom.sectionName,
              toSection: targetSectionName,
              action,
              sessionName: targetSession.sessionName,
              sessionId: targetSession._id,
              classRoomId: targetRoom._id,
              promotedAt: now,
              promotedBy: actorName,
            },
          },
          currentClassRoomId: action === 'passout' ? null : targetRoom._id,
          sessionId: action === 'passout' ? null : targetSession._id,
          academicYear: targetSession.sessionName,
          status: action === 'passout' ? 'Passout' : 'active',
          class: action === 'passout' ? (student.class || student.className) : targetClassName,
          section: action === 'passout' ? (student.section || student.sectionName) : targetSectionName,
        });

        if (action !== 'passout') {
          targetRoom.students.push(student._id);
        }

        results.promoted.push({ id: student._id, name: student.name });
      } catch (e) {
        results.errors.push({ id: student._id, name: student.name, reason: e.message });
      }
    }

    sourceRoom.status = 'completed';
    await sourceRoom.save();

    targetRoom.studentCount = targetRoom.students.length;
    await targetRoom.save();

    return sendSuccess(
      res,
      `${results.promoted.length} student(s) ${action === 'passout' ? 'passed out' : 'promoted'} to ${displayName}`,
      {
        results,
        sourceClassRoom: { _id: sourceRoom._id, status: sourceRoom.status },
        targetClassRoom: { _id: targetRoom._id, displayName: targetRoom.displayName, studentCount: targetRoom.studentCount },
      }
    );
  } catch (err) {
    return sendError(res, err.message || 'Server error', err.statusCode || 500, err);
  }
};
