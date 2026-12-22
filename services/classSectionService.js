import mongoose from 'mongoose';
import { checkFallback } from '../config/db.js';
import ClassRoom from '../models/ClassRoom.js';
import { formatClassName, formatSectionName } from '../utils/academicClass.js';
import { getAcademicScope } from '../utils/academicScope.js';
import { readProcurement, writeProcurement } from './procurementStore.js';

export const DEFAULT_SECTION_NAME = 'SECTION_A';

export const hasCapacityLimit = (capacity) =>
  capacity !== null && capacity !== undefined && capacity !== '' && Number.isFinite(Number(capacity)) && Number(capacity) > 0;

export const normalizedCapacity = (capacity) => (hasCapacityLimit(capacity) ? Number(capacity) : null);

export const formatRoomDisplayName = (className, sectionName, sessionName = '') => {
  const cls = formatClassName(className);
  const sec = formatSectionName(sectionName).replace(/^Section\s*/i, '');
  return sessionName ? `${cls} – ${sec} (${sessionName})` : `${cls} – ${sec}`;
};

// Creates default Section A (unlimited capacity) for every configured class in the session
// that does not currently have any active (non-archived) section.
export async function ensureDefaultSectionsInStore(store, { sessionId, sessionName = '', classNames = [] } = {}) {
  if (!sessionId || !Array.isArray(classNames) || !classNames.length) return [];
  const existing = await store.find('classRooms', { sessionId: String(sessionId) });
  const classesWithSection = new Set(
    existing
      .filter((room) => room.status !== 'archived' && room.className)
      .map((room) => room.className)
  );
  const missingGrades = [...new Set(classNames)].filter((name) => name && !classesWithSection.has(name));
  if (!missingGrades.length) return [];

  const created = [];
  for (const className of missingGrades) {
    try {
      const room = await store.create('classRooms', {
        sessionId,
        sessionName,
        className,
        sectionName: DEFAULT_SECTION_NAME,
        displayName: formatRoomDisplayName(className, DEFAULT_SECTION_NAME, sessionName),
        room: '',
        capacity: null,
        students: [],
        studentCount: 0,
        isDefault: true,
        status: 'active',
        createdBy: 'System default',
      });
      created.push(room);
    } catch (err) {
      if (err?.code !== 11000) throw err;
    }
  }
  return created;
}

// Fast-path idempotent provisioner safe to invoke from read endpoints.
// Uses a quick read first and only writes when at least one class in scope lacks any section.
export async function ensureDefaultSectionsForScope(req, targetScope = null) {
  const scope = targetScope || getAcademicScope();
  if (!scope || scope.legacy || scope.readOnly || !scope.sessionId || !scope.grades?.length) {
    return;
  }
  const classNames = scope.grades.map((grade) => grade.name).filter(Boolean);
  if (!classNames.length) return;

  const reader = readProcurement(req);
  const existing = await reader.find('classRooms', { sessionId: scope.sessionId });
  const covered = new Set(
    existing
      .filter((room) => room.status !== 'archived' && room.className)
      .map((room) => room.className)
  );
  if (classNames.every((name) => covered.has(name))) return;

  // For MongoDB standalone/replica-set safety during read-time provisioning, handle
  // upserts idempotently so concurrent requests never clash on unique indexes.
  if (checkFallback() || !mongoose.isValidObjectId(scope.sessionId)) {
    await writeProcurement(req, ['classRooms'], (store) =>
      ensureDefaultSectionsInStore(store, {
        sessionId: scope.sessionId,
        sessionName: scope.session?.sessionName || '',
        classNames,
      })
    );
    return;
  }

  const sessionObjId = new mongoose.Types.ObjectId(String(scope.sessionId));
  const sessionName = scope.session?.sessionName || '';
  const missingGrades = classNames.filter((name) => !covered.has(name));
  for (const className of missingGrades) {
    try {
      await ClassRoom.create({
        schoolId: req?.schoolId || scope.schoolId,
        sessionId: sessionObjId,
        sessionName,
        className,
        sectionName: DEFAULT_SECTION_NAME,
        displayName: formatRoomDisplayName(className, DEFAULT_SECTION_NAME, sessionName),
        room: '',
        capacity: null,
        students: [],
        studentCount: 0,
        isDefault: true,
        status: 'active',
        createdBy: 'System default',
      });
    } catch (err) {
      if (err?.code !== 11000) throw err;
    }
  }
}
