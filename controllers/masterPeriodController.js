import {
  defaultMasterPeriod, listClassTimetables, listMasterPeriods, removeMasterPeriod, saveMasterPeriod, setDefaultMasterPeriod, writePeriodRecords,
} from '../services/masterPeriodService.js';
import { classKey, gradeByValue, normalizeSectionName } from '../utils/academicClass.js';
import { academicFields, academicGrade, getAcademicScope } from '../utils/academicScope.js';
import { procurementError, recordId, recordIds, sendProcurementError } from '../utils/procurementValues.js';
import { sendCreated, sendSuccess } from '../utils/responseUtil.js';

const handle = (action) => async (req, res) => {
  try {
    return await action(req, res);
  } catch (error) {
    if (error?.conflicts) {
      return res.status(error.statusCode || 409).json({
        success: false,
        message: error.message,
        conflicts: error.conflicts,
      });
    }
    return sendProcurementError(res, error);
  }
};

const sendData = (res, data) => sendSuccess(res, undefined, data, 200, data);

export const getMasterPeriods = handle(async (req, res) =>
  sendData(res, { schedules: await listMasterPeriods(req, req.query.type) })
);

export const getMasterPeriodById = handle(async (req, res) => {
  const schedule = (await listMasterPeriods(req)).find((item) => recordIds(item).includes(req.params.id));
  if (!schedule) throw procurementError('Schedule not found.', 404);
  return sendData(res, { schedule });
});

export const createMasterPeriod = handle(async (req, res) => {
  const schedule = await saveMasterPeriod(req);
  return sendCreated(res, 'Schedule created.', { schedule }, { schedule });
});

export const updateMasterPeriod = handle(async (req, res) =>
  sendData(res, { schedule: await saveMasterPeriod(req, { id: req.params.id }) })
);

export const setDefaultMasterSchedule = handle(async (req, res) =>
  sendData(res, { schedule: await setDefaultMasterPeriod(req) })
);

export const deleteMasterPeriod = handle(async (req, res) => {
  await removeMasterPeriod(req);
  return sendSuccess(res, 'Schedule deleted successfully');
});

const matchesType = (timetable, type) => (timetable.scheduleType || 'regular') === type;
const normalizeClassKey = (key) => classKey(key).replace(/\s+[-\u2013\u2014]\s+/g, ' - ');

function timetableTarget(row, grades) {
  const [classFromKey, sectionFromKey] = classKey(row.classSectionKey).split(/\s+[-\u2013\u2014]\s+/, 2);
  const grade = gradeByValue(grades, row.className) || gradeByValue(grades, classFromKey);
  const rawSection = row.sectionName || sectionFromKey || '';
  const sectionName = normalizeSectionName(rawSection) || rawSection;
  return {
    className: classKey(grade?.name || row.className || classFromKey),
    section: classKey(sectionName).replace(/^section\s+/, ''),
  };
}

function sameTimetableSection(record, target, grades) {
  if (normalizeClassKey(record.classSectionKey) === normalizeClassKey(target.classSectionKey)) return true;
  const existing = timetableTarget(record, grades);
  const desired = timetableTarget(target, grades);
  return existing.className && existing.className === desired.className && desired.section && existing.section === desired.section;
}

export const getClassTimetable = handle(async (req, res) => {
  const { classSection, className, scheduleType = 'regular' } = req.query;
  const target = className || classSection;
  const exactSection = Boolean(classSection && /\s[-\u2013\u2014]\s/.test(classSection));
  const timetables = await listClassTimetables(req, scheduleType);

  if (!target) return sendData(res, { timetables });
  const timetable = timetables.find((item) => item.classSectionKey === target ||
    (!exactSection && item.className === target));
  return sendData(res, { timetable: timetable || null, timetables });
});

async function saveTimetables(req, sectionNames) {
  const {
    classSectionKey, className = '', sectionName = '',
    scheduleType = 'regular', masterPeriodId, allocations = [], timetableId, createOnly,
  } = req.body || {};
  const target = className || classSectionKey;
  if (!timetableId && !target) throw procurementError('className is required.');
  if (sectionNames && timetableId) throw procurementError('Edit saved timetables individually.');
  if (sectionNames && !['regular', 'exam'].includes(scheduleType)) throw procurementError('Choose a regular or exam schedule.');
  if (!Array.isArray(allocations)) throw procurementError('Provide a list of period allocations.');
  const scope = getAcademicScope();
  const grade = sectionNames && scope ? academicGrade(scope, target) : null;
  const gradeName = grade?.name || className || target;
  const create = Boolean(sectionNames) || createOnly === true;

  return writePeriodRecords(req, ['classTimetables', 'masterPeriods', 'classRooms'], async (store, session) => {
    const rooms = scope ? await store.find('classRooms', session) : [];
    const findRoom = (clsName, secName) => {
      const targetKey = classKey(secName);
      return rooms.find((room) =>
        room.className === clsName &&
        room.status !== 'archived' &&
        classKey(room.sectionName) === targetKey);
    };
    const destinations = sectionNames ? sectionNames.map((rawSection) => {
      const canonicalSec = normalizeSectionName(rawSection);
      if (!canonicalSec) throw procurementError('Choose a valid section.');
      const room = findRoom(gradeName, canonicalSec);
      if (scope && !room) {
        throw procurementError(`Section "${canonicalSec}" does not exist for this class. Add the section first.`, 400);
      }
      const name = room?.sectionName || canonicalSec;
      return { className: gradeName, sectionName: name, classSectionKey: gradeName + ' - ' + name };
    }) : [{
      classSectionKey: classSectionKey || (sectionName ? `${target} - ${normalizeSectionName(sectionName) || sectionName}` : target),
      className: grade?.name || className || target.split(/\s+[-\u2013\u2014]\s+/)[0],
      sectionName: normalizeSectionName(sectionName) || sectionName,
    }];
    const entries = (await store.find('classTimetables', session)).filter((item) => matchesType(item, scheduleType));
    const matches = destinations.map((destination) => {
      const existing = timetableId
        ? entries.find((item) => recordIds(item).includes(String(timetableId)))
        : entries.find((item) => item.classSectionKey === destination.classSectionKey ||
          (destination.className && destination.sectionName && item.className === destination.className && item.sectionName === destination.sectionName) ||
          (create && sameTimetableSection(item, destination, scope?.grades || [])));
      if (timetableId && !existing) throw procurementError('This timetable is no longer available.', 404);
      if (create && existing) {
        throw procurementError(destination.classSectionKey + ' already has a timetable. Use Edit in the saved list.', 409);
      }
      return { destination, existing };
    });

    const existing = matches[0].existing;
    let linkedId = String(masterPeriodId ?? existing?.masterPeriodId ?? '');
    if ((linkedId && linkedId !== existing?.masterPeriodId) || !existing) {
      const schedules = await store.find('masterPeriods', session);
      if (linkedId && !schedules.some((item) => recordIds(item).includes(linkedId) && matchesType(item, scheduleType))) {
        throw procurementError('The selected master schedule is unavailable in this academic session.', 409);
      }
      if (!linkedId) linkedId = String(recordId(defaultMasterPeriod(schedules, scheduleType)) || '');
    }

    const timetables = [];
    for (const { destination, existing: saved } of matches) {
      const fields = { masterPeriodId: linkedId, allocations };
      if (!timetableId) Object.assign(fields, {
        ...destination, className: destination.className || saved?.className || '', scheduleType,
      });
      if (scope) Object.assign(fields, academicFields(scope, 'classTimetables', fields, { creating: !saved }));
      const room = scheduleType === 'regular' && findRoom(fields.className || saved?.className, fields.sectionName || saved?.sectionName);
      const link = room && (!room.timetableId || (saved && String(room.timetableId) === String(recordId(saved))));
      if (link) fields.classRoomId = recordId(room);
      const timetable = saved ? await store.update('classTimetables', recordId(saved), fields)
        : await store.create('classTimetables', { ...fields, ...session, createdBy: req.user?.name || 'admin' });
      if (link) await store.update('classRooms', recordId(room), { timetableId: recordId(timetable) });
      timetables.push(timetable);
    }
    return timetables;
  });
}

export const saveClassTimetable = handle(async (req, res) => {
  const [timetable] = await saveTimetables(req);
  return sendData(res, { timetable });
});

export const createSectionTimetables = handle(async (req, res) => {
  const rawSections = req.body?.sectionNames;
  if (!Array.isArray(rawSections) || rawSections.length === 0) {
    throw procurementError('Choose one or more created sections.');
  }
  const sectionNames = rawSections.map((val) => normalizeSectionName(val));
  if (sectionNames.some((val) => !val)) {
    throw procurementError('Choose valid section names.');
  }
  if (new Set(sectionNames.map(classKey)).size !== sectionNames.length) throw procurementError('Choose each section once.');
  const timetables = await saveTimetables(req, sectionNames);
  return sendCreated(res, 'Section timetables created.', { timetables }, { timetables });
});

export const copyClassTimetable = handle(async (req, res) => {
  const { sourceTimetableId, targetClassRoomIds, overwrite = false } = req.body || {};
  if (!sourceTimetableId || !Array.isArray(targetClassRoomIds) || targetClassRoomIds.length === 0) {
    throw procurementError('Choose a source timetable and at least one target section.');
  }
  const uniqueTargetIds = [...new Set(targetClassRoomIds.map((id) => String(id).trim()).filter(Boolean))];
  if (!uniqueTargetIds.length) throw procurementError('Choose at least one target section.');
  const scope = getAcademicScope();

  const timetables = await writePeriodRecords(req, ['classTimetables', 'classRooms'], async (store, session) => {
    const entries = await store.find('classTimetables', session);
    const source = entries.find((item) => recordIds(item).includes(String(sourceTimetableId)));
    if (!source) throw procurementError('Source timetable not found in this academic session.', 404);
    const type = source.scheduleType || 'regular';
    const rooms = await store.find('classRooms', session);
    const targets = uniqueTargetIds.map((id) => {
      const room = rooms.find((item) => recordIds(item).includes(id) && item.status !== 'archived');
      if (!room) throw procurementError('One of the selected sections was not found.', 404);
      if (source.className && room.className !== source.className) {
        throw procurementError('Target sections must belong to the same class as the source timetable.', 400);
      }
      const existing = entries.find((item) => {
        if (recordIds(item).includes(String(recordId(source)))) return false;
        if (!matchesType(item, type)) return false;
        return (
          (item.classRoomId && recordIds(room).includes(String(item.classRoomId))) ||
          (room.timetableId && recordIds(item).includes(String(room.timetableId))) ||
          (item.className === room.className && classKey(item.sectionName) === classKey(room.sectionName))
        );
      });
      return { room, existing };
    });

    const conflicts = targets.filter(({ existing }) => Boolean(existing)).map(({ room }) => room.sectionName);
    if (conflicts.length && overwrite !== true) {
      throw Object.assign(
        procurementError('Some selected sections already have a timetable. Confirm overwrite to replace them.', 409),
        { conflicts }
      );
    }

    const savedList = [];
    for (const { room, existing } of targets) {
      const roomId = String(recordId(room));
      const fields = {
        classSectionKey: `${room.className} - ${room.sectionName}`,
        className: room.className,
        sectionName: room.sectionName,
        scheduleType: type,
        masterPeriodId: String(source.masterPeriodId || ''),
        allocations: (source.allocations || []).map((slot) => ({ ...slot })),
        classRoomId: roomId,
        sessionName: room.sessionName || scope?.session?.sessionName || '',
      };
      if (scope) Object.assign(fields, academicFields(scope, 'classTimetables', fields, { creating: !existing }));
      const saved = existing
        ? await store.update('classTimetables', recordId(existing), fields)
        : await store.create('classTimetables', { ...fields, ...session, createdBy: req.user?.name || 'admin' });
      if (type === 'regular') {
        await store.update('classRooms', roomId, {
          timetableId: recordId(saved),
          masterPeriodId: String(source.masterPeriodId || ''),
        });
      }
      savedList.push(saved);
    }
    return savedList;
  });

  return sendSuccess(res, `Timetable applied to ${timetables.length} section(s).`, { timetables }, 200, { timetables });
});

export const deleteClassTimetable = handle(async (req, res) => {
  const { id } = req.params;
  await writePeriodRecords(req, ['classTimetables', 'classRooms'], async (store, session) => {
    const entries = await store.find('classTimetables', session);
    const exact = entries.find((entry) => recordIds(entry).includes(id));
    if (!exact && req.query.byId === 'true') throw procurementError('This timetable is no longer available.', 404);
    const targets = exact ? [exact] : entries.filter((entry) =>
      [entry.classSectionKey, entry.className].includes(id));
    if (!targets.length) return;
    const ids = new Set(targets.map((entry) => String(recordId(entry))));
    const rooms = session.sessionId ? await store.find('classRooms', session) : [];
    for (const room of rooms) {
      if (ids.has(String(room.timetableId))) await store.update('classRooms', recordId(room), { timetableId: null });
    }
    for (const entry of targets) await store.remove('classTimetables', recordId(entry));
  });
  return sendSuccess(res, 'Class timetable deleted successfully');
});
