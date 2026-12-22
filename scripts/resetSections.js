// Reset all existing sections, linked class timetables, and section references
// for the active academic session(s) so schools start fresh with 0 default sections.
//
// Dry run by default! Pass --apply to actually execute changes.
// Options:
//   --apply              Apply changes (otherwise dry run only)
//   --school=<SCHOOL_ID> Target a specific schoolId
//   --session=<ID>       Target a specific sessionId (defaults to each school's current session)
//   --fallback           Target server/uploads/fallback_db.json (creates a backup before writing)
import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '..', '.env') });
const FALLBACK_PATH = path.join(__dirname, '..', 'uploads', 'fallback_db.json');

const apply = process.argv.includes('--apply');
const useFallback = process.argv.includes('--fallback');
const schoolArg = process.argv.find((arg) => arg.startsWith('--school='))?.slice('--school='.length).trim().toUpperCase();
const sessionArg = process.argv.find((arg) => arg.startsWith('--session='))?.slice('--session='.length).trim();

function logSummary(label, summary) {
  console.log(`\n=== ${label} (${apply ? 'APPLY' : 'DRY RUN'}) ===`);
  for (const [key, value] of Object.entries(summary)) {
    console.log(`  ${key}: ${value}`);
  }
}

async function runFallback() {
  if (!fs.existsSync(FALLBACK_PATH)) {
    console.log('No fallback_db.json found.');
    return;
  }
  const db = JSON.parse(fs.readFileSync(FALLBACK_PATH, 'utf8'));
  const sessions = (db.academicSessions || []).filter((s) =>
    (!schoolArg || String(s.schoolId || '').toUpperCase() === schoolArg) &&
    (sessionArg ? String(s._id || s.id) === sessionArg : Boolean(s.isCurrent))
  );
  const sessionIds = new Set(sessions.map((s) => String(s._id || s.id)));
  const matchSchool = (doc) => !schoolArg || String(doc.schoolId || '').toUpperCase() === schoolArg;
  const matchSession = (doc) => sessionIds.has(String(doc.sessionId || ''));

  const rooms = (db.classRooms || []).filter((r) => matchSchool(r) && matchSession(r));
  const roomIds = new Set(rooms.map((r) => String(r._id || r.id)));
  const timetables = (db.classTimetables || []).filter((t) => matchSchool(t) && (matchSession(t) || roomIds.has(String(t.classRoomId || ''))));
  const history = (db.classTeacherHistories || []).filter((h) => matchSchool(h) && (matchSession(h) || roomIds.has(String(h.classRoomId || ''))));
  const legacySections = (db.sections || []).filter(matchSchool);
  const students = (db.students || []).filter((s) => matchSchool(s) && (matchSession(s) || roomIds.has(String(s.currentClassRoomId || ''))));
  const enrollments = (db.studentSessionHistories || []).filter((e) => matchSchool(e) && (matchSession(e) || roomIds.has(String(e.classRoomId || ''))));
  const teachers = (db.teachers || []).filter((t) => matchSchool(t) && (roomIds.has(String(t.currentClassRoomId || '')) || t.isClassTeacher));

  logSummary('Fallback JSON', {
    targetSessions: sessions.length,
    classRoomsToDelete: rooms.length,
    classTimetablesToDelete: timetables.length,
    classTeacherHistoriesToDelete: history.length,
    legacySectionsToDelete: legacySections.length,
    studentsToUnlink: students.length,
    studentSessionHistoriesToUnlink: enrollments.length,
    teachersToReset: teachers.length,
  });

  if (!apply) {
    console.log('\nDry run complete. Pass --apply --fallback to execute.');
    return;
  }

  const backupPath = FALLBACK_PATH.replace(/\.json$/, `.backup-${Date.now()}.json`);
  fs.copyFileSync(FALLBACK_PATH, backupPath);
  console.log(`Backup written to: ${backupPath}`);

  const roomIdSet = roomIds;
  const ttIdSet = new Set(timetables.map((t) => String(t._id || t.id)));
  const histIdSet = new Set(history.map((h) => String(h._id || h.id)));
  const secIdSet = new Set(legacySections.map((s) => String(s._id || s.id)));

  db.classRooms = (db.classRooms || []).filter((r) => !roomIdSet.has(String(r._id || r.id)));
  db.classTimetables = (db.classTimetables || []).filter((t) => !ttIdSet.has(String(t._id || t.id)));
  db.classTeacherHistories = (db.classTeacherHistories || []).filter((h) => !histIdSet.has(String(h._id || h.id)));
  db.sections = (db.sections || []).filter((s) => !secIdSet.has(String(s._id || s.id)));

  for (const s of db.students || []) {
    if (matchSchool(s) && (matchSession(s) || roomIdSet.has(String(s.currentClassRoomId || '')))) {
      s.section = null;
      s.currentClassRoomId = null;
      s.rollNumber = null;
    }
  }
  for (const e of db.studentSessionHistories || []) {
    if (matchSchool(e) && (matchSession(e) || roomIdSet.has(String(e.classRoomId || '')))) {
      e.classRoomId = null;
      e.sectionName = '';
      e.classTeacherId = null;
      e.classTeacherName = '';
    }
  }
  for (const t of db.teachers || []) {
    if (matchSchool(t) && (roomIdSet.has(String(t.currentClassRoomId || '')) || t.isClassTeacher)) {
      t.isClassTeacher = false;
      t.currentClassRoomId = null;
      t.currentClassRoomName = '';
    }
  }

  fs.writeFileSync(FALLBACK_PATH, JSON.stringify(db, null, 2), 'utf8');
  console.log('Fallback JSON reset complete.');
}

async function runMongo() {
  const mongoURI = (process.env.MONGODB_URI || '').trim().replace(/^["']|["']$/g, '');
  if (!mongoURI) {
    console.log('MONGODB_URI is not configured. Use --fallback to inspect/reset fallback_db.json.');
    return;
  }
  try {
    dns.setServers(['8.8.8.8', '1.1.1.1']);
  } catch {
    // Ignore DNS override failures
  }
  await mongoose.connect(mongoURI, { serverSelectionTimeoutMS: 10000 });
  const db = mongoose.connection.db;

  const schoolFilter = schoolArg ? { schoolId: schoolArg } : {};
  const sessionQuery = {
    ...schoolFilter,
    ...(sessionArg
      ? { _id: mongoose.isValidObjectId(sessionArg) ? new mongoose.Types.ObjectId(sessionArg) : sessionArg }
      : { isCurrent: true }),
  };
  const sessions = await db.collection('academicsessions').find(sessionQuery).toArray();
  const sessionObjIds = sessions.map((s) => s._id);
  const sessionStrIds = sessions.map((s) => String(s._id));
  const sessionMatch = { sessionId: { $in: [...sessionObjIds, ...sessionStrIds] } };

  const roomDocs = await db.collection('classrooms').find({ ...schoolFilter, ...sessionMatch }).project({ _id: 1 }).toArray();
  const roomObjIds = roomDocs.map((r) => r._id);
  const roomStrIds = roomDocs.map((r) => String(r._id));

  const timetableQuery = {
    ...schoolFilter,
    $or: [sessionMatch, ...(roomObjIds.length ? [{ classRoomId: { $in: [...roomObjIds, ...roomStrIds] } }] : [])],
  };
  const historyQuery = {
    ...schoolFilter,
    $or: [sessionMatch, ...(roomObjIds.length ? [{ classRoomId: { $in: [...roomObjIds, ...roomStrIds] } }] : [])],
  };
  const studentQuery = {
    ...schoolFilter,
    $or: [sessionMatch, ...(roomObjIds.length ? [{ currentClassRoomId: { $in: [...roomObjIds, ...roomStrIds] } }] : [])],
  };
  const teacherQuery = {
    ...schoolFilter,
    $or: [
      ...(roomObjIds.length ? [{ currentClassRoomId: { $in: [...roomObjIds, ...roomStrIds] } }] : []),
      { isClassTeacher: true },
    ],
  };

  const enrollQuery = {
    ...schoolFilter,
    $or: [sessionMatch, ...(roomObjIds.length ? [{ classRoomId: { $in: [...roomObjIds, ...roomStrIds] } }] : [])],
  };

  const [
    classRoomsCount,
    timetablesCount,
    historiesCount,
    legacySectionsCount,
    studentsCount,
    enrollmentsCount,
    teachersCount,
  ] = await Promise.all([
    db.collection('classrooms').countDocuments({ ...schoolFilter, ...sessionMatch }),
    db.collection('classtimetables').countDocuments(timetableQuery),
    db.collection('classteacherhistories').countDocuments(historyQuery),
    db.collection('sections').countDocuments(schoolFilter),
    db.collection('students').countDocuments(studentQuery),
    db.collection('studentsessionhistories').countDocuments(enrollQuery),
    db.collection('teachers').countDocuments(teacherQuery),
  ]);

  logSummary('MongoDB', {
    targetSessions: sessions.length,
    classRoomsToDelete: classRoomsCount,
    classTimetablesToDelete: timetablesCount,
    classTeacherHistoriesToDelete: historiesCount,
    legacySectionsToDelete: legacySectionsCount,
    studentsToUnlink: studentsCount,
    studentSessionHistoriesToUnlink: enrollmentsCount,
    teachersToReset: teachersCount,
  });

  if (sessions.length > 1) {
    console.log('\nPer-school breakdown:');
    for (const s of sessions) {
      const sIds = [s._id, String(s._id)];
      const [rCnt, tCnt, stCnt] = await Promise.all([
        db.collection('classrooms').countDocuments({ schoolId: s.schoolId, sessionId: { $in: sIds } }),
        db.collection('classtimetables').countDocuments({ schoolId: s.schoolId, sessionId: { $in: sIds } }),
        db.collection('students').countDocuments({ schoolId: s.schoolId, sessionId: { $in: sIds } }),
      ]);
      console.log(`  schoolId=${s.schoolId} session="${s.sessionName}" rooms=${rCnt} timetables=${tCnt} students=${stCnt}`);
    }
  }

  if (!apply) {
    console.log('\nDry run complete. Pass --apply to execute.');
    await mongoose.disconnect();
    return;
  }

  const [delRooms, delTT, delHist, delSec, updStudents, updEnroll, updTeachers] = await Promise.all([
    db.collection('classrooms').deleteMany({ ...schoolFilter, ...sessionMatch }),
    db.collection('classtimetables').deleteMany(timetableQuery),
    db.collection('classteacherhistories').deleteMany(historyQuery),
    db.collection('sections').deleteMany(schoolFilter),
    db.collection('students').updateMany(studentQuery, {
      $set: { section: null, currentClassRoomId: null, rollNumber: null },
    }),
    db.collection('studentsessionhistories').updateMany(
      { ...schoolFilter, $or: [sessionMatch, ...(roomObjIds.length ? [{ classRoomId: { $in: [...roomObjIds, ...roomStrIds] } }] : [])] },
      { $set: { classRoomId: null, sectionName: '', classTeacherId: null, classTeacherName: '' } }
    ),
    db.collection('teachers').updateMany(teacherQuery, {
      $set: { isClassTeacher: false, currentClassRoomId: null, currentClassRoomName: '' },
    }),
  ]);

  logSummary('MongoDB Applied', {
    deletedClassRooms: delRooms.deletedCount,
    deletedClassTimetables: delTT.deletedCount,
    deletedClassTeacherHistories: delHist.deletedCount,
    deletedLegacySections: delSec.deletedCount,
    updatedStudents: updStudents.modifiedCount,
    updatedEnrollments: updEnroll.modifiedCount,
    resetTeachers: updTeachers.modifiedCount,
  });

  await mongoose.disconnect();
}

(useFallback ? runFallback() : runMongo()).catch(async (error) => {
  console.error('Reset failed:', error.message);
  try { await mongoose.disconnect(); } catch {}
  process.exit(1);
});
