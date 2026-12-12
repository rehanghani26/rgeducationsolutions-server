import { checkFallback } from '../../config/db.js';
import ClassRoom from '../../models/ClassRoom.js';
import Student from '../../models/Student.js';
import Teacher from '../../models/Teacher.js';
import User from '../../models/User.js';
import { FallbackDb } from '../dbFallback.js';
import { isValidObjectId } from '../../utils/commonUtil.js';
import { isStudentVisible, studentVisibilityFilter } from '../../utils/studentStatus.js';
import { normalizeRoleName } from '../notificationService.js';

const idStr = (val) => String(val?._id || val?.id || val || '').trim();

const normalizeSchool = (schoolId) =>
  String(schoolId || '')
    .trim()
    .toUpperCase();

const matchesSchool = (record, schoolId) => {
  if (!schoolId) return true;
  return String(record?.schoolId || 'IQRA_P01001').trim().toUpperCase() === schoolId;
};

/**
 * Resolves active school leadership Users (super-admin, school-admin, principal, director).
 */
export async function resolveSchoolLeaders(
  schoolId,
  roles = ['super-admin', 'school-admin', 'principal', 'director'],
  excludeUserIds = []
) {
  const cleanSchool = normalizeSchool(schoolId);
  const roleSet = new Set(roles.map(normalizeRoleName));
  const excludeSet = new Set((excludeUserIds || []).map(String).filter(Boolean));

  let users = [];
  if (checkFallback()) {
    users = (FallbackDb.find('users') || []).filter(
      (u) => matchesSchool(u, cleanSchool) && u.isActive !== false && u.status !== 'inactive'
    );
  } else {
    const queryRoles = Array.from(
      new Set([
        ...roles,
        'superadmin',
        'admin',
      ])
    ).filter((r) => roleSet.has(normalizeRoleName(r)));

    users = await User.find({
      ...(cleanSchool ? { schoolId: cleanSchool } : {}),
      role: { $in: queryRoles },
      isActive: { $ne: false },
    })
      .setOptions({ skipTenantFilter: true })
      .select('_id name username email phone role profileId')
      .lean()
      .catch(() => []);
  }

  return users
    .filter((u) => roleSet.has(normalizeRoleName(u.role)))
    .filter((u) => !excludeSet.has(idStr(u)))
    .map((u) => ({
      userId: idStr(u),
      userIds: [idStr(u), ...(u.profileId ? [String(u.profileId)] : [])],
      role: normalizeRoleName(u.role),
      name: u.name || u.username || 'Administrator',
      email: u.email || '',
      phone: u.phone || '',
    }));
}

/**
 * Batch resolves Students and their linked User/Parent contact details.
 */
export async function resolveStudentRecipients(schoolId, studentIds = []) {
  const cleanSchool = normalizeSchool(schoolId);
  const cleanIds = Array.from(new Set((studentIds || []).map(String).filter(Boolean)));
  const result = new Map();
  if (!cleanIds.length) return result;

  let students = [];
  if (checkFallback()) {
    const idSet = new Set(cleanIds);
    students = (FallbackDb.find('students') || []).filter(
      (s) => matchesSchool(s, cleanSchool) && idSet.has(idStr(s)) && isStudentVisible(s)
    );
  } else {
    const validIds = cleanIds.filter((id) => isValidObjectId(id));
    if (validIds.length) {
      students = await Student.find({
        _id: { $in: validIds },
        ...studentVisibilityFilter,
        ...(cleanSchool ? { schoolId: cleanSchool } : {}),
      })
        .setOptions({ skipTenantFilter: true })
        .select('name firstName lastName email contactNumber parentName parentEmail parentContact user admissionNumber className sectionName')
        .lean()
        .catch(() => []);
    }
  }

  for (const s of students) {
    const sid = idStr(s);
    const studentName = s.name || `${s.firstName || ''} ${s.lastName || ''}`.trim() || 'Student';
    const userIds = Array.from(new Set([sid, s.user ? idStr(s.user) : ''].filter(Boolean)));

    result.set(sid, {
      student: s,
      studentRecipient: {
        userId: sid,
        userIds,
        role: 'student',
        name: studentName,
        email: s.email || '',
        phone: s.contactNumber || '',
      },
      parentRecipient:
        s.parentEmail || s.parentContact
          ? {
              externalOnly: true,
              role: 'parent',
              name: s.parentName || `Parent of ${studentName}`,
              email: s.parentEmail || '',
              phone: s.parentContact || '',
            }
          : null,
    });
  }

  return result;
}

/**
 * Batch resolves Teachers and their linked User accounts.
 */
export async function resolveTeacherRecipients(schoolId, teacherIds = []) {
  const cleanSchool = normalizeSchool(schoolId);
  const cleanIds = Array.from(new Set((teacherIds || []).map(String).filter(Boolean)));
  const result = new Map();
  if (!cleanIds.length) return result;

  let teachers = [];
  let users = [];

  if (checkFallback()) {
    const idSet = new Set(cleanIds);
    teachers = (FallbackDb.find('teachers') || []).filter(
      (t) => matchesSchool(t, cleanSchool) && idSet.has(idStr(t))
    );
    users = (FallbackDb.find('users') || []).filter((u) => matchesSchool(u, cleanSchool));
  } else {
    const validIds = cleanIds.filter((id) => isValidObjectId(id));
    if (validIds.length) {
      teachers = await Teacher.find({
        _id: { $in: validIds },
        ...(cleanSchool ? { schoolId: cleanSchool } : {}),
      })
        .setOptions({ skipTenantFilter: true })
        .select('name firstName lastName email phone employeeId role user department')
        .lean()
        .catch(() => []);

      const linkedUserIds = teachers.map((t) => t.user).filter((id) => isValidObjectId(id));
      const teacherEmails = teachers.map((t) => String(t.email || '').toLowerCase()).filter(Boolean);
      const empIds = teachers.map((t) => String(t.employeeId || '').toUpperCase()).filter(Boolean);

      users = await User.find({
        ...(cleanSchool ? { schoolId: cleanSchool } : {}),
        $or: [
          { profileId: { $in: validIds } },
          ...(linkedUserIds.length ? [{ _id: { $in: linkedUserIds } }] : []),
          ...(teacherEmails.length ? [{ email: { $in: teacherEmails } }] : []),
          ...(empIds.length ? [{ employeeId: { $in: empIds } }] : []),
        ],
      })
        .setOptions({ skipTenantFilter: true })
        .select('_id name email phone role profileId employeeId')
        .lean()
        .catch(() => []);
    }
  }

  for (const t of teachers) {
    const tid = idStr(t);
    const linkedUser = users.find(
      (u) =>
        (t.user && idStr(u) === idStr(t.user)) ||
        String(u.profileId || '') === tid ||
        (t.employeeId && String(u.employeeId || '').toUpperCase() === String(t.employeeId).toUpperCase()) ||
        (t.email && String(u.email || '').toLowerCase() === String(t.email).toLowerCase())
    );
    const teacherName = t.name || `${t.firstName || ''} ${t.lastName || ''}`.trim() || 'Staff Member';
    const userIds = Array.from(
      new Set([linkedUser ? idStr(linkedUser) : '', tid].filter(Boolean))
    );

    result.set(tid, {
      teacher: t,
      recipient: {
        userId: linkedUser ? idStr(linkedUser) : tid,
        userIds,
        role: normalizeRoleName(linkedUser?.role || t.role || 'teacher'),
        name: teacherName,
        email: linkedUser?.email || t.email || '',
        phone: linkedUser?.phone || t.phone || '',
      },
    });
  }

  return result;
}

/**
 * Finds the assigned Class Teacher for a student's classroom/section.
 */
export async function resolveClassTeacherRecipient(
  schoolId,
  { sessionId = null, classRoomId = null, classId = null, className = '', sectionId = null, sectionName = '' } = {}
) {
  const cleanSchool = normalizeSchool(schoolId);
  let room = null;

  if (checkFallback()) {
    const rooms = FallbackDb.find('classRooms') || [];
    room =
      (classRoomId && rooms.find((r) => idStr(r) === idStr(classRoomId))) ||
      rooms.find(
        (r) =>
          matchesSchool(r, cleanSchool) &&
          (!sessionId || String(r.sessionId || '') === String(sessionId)) &&
          ((classId && String(r.classId) === String(classId)) ||
            (className && String(r.className || '').toLowerCase() === String(className).toLowerCase())) &&
          ((sectionId && String(r.sectionId) === String(sectionId)) ||
            (sectionName &&
              String(r.sectionName || '').toLowerCase() === String(sectionName).toLowerCase()))
      );
  } else {
    if (classRoomId && isValidObjectId(classRoomId)) {
      room = await ClassRoom.findById(classRoomId)
        .setOptions({ skipTenantFilter: true })
        .select('classTeacherId')
        .lean()
        .catch(() => null);
    }
    if (!room && (classId || className)) {
      const orClass = [];
      if (classId) orClass.push({ classId: String(classId) });
      if (className) orClass.push({ className: new RegExp(`^${className.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') });

      const orSec = [];
      if (sectionId) orSec.push({ sectionId: String(sectionId) });
      if (sectionName) orSec.push({ sectionName: new RegExp(`^${sectionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') });

      const query = {
        ...(cleanSchool ? { schoolId: cleanSchool } : {}),
        ...(sessionId && isValidObjectId(sessionId) ? { sessionId } : {}),
        status: 'active',
        ...(orClass.length ? { $or: orClass } : {}),
      };
      if (orSec.length) {
        query.$and = [{ $or: orSec }];
      }
      room = await ClassRoom.findOne(query)
        .setOptions({ skipTenantFilter: true })
        .select('classTeacherId')
        .lean()
        .catch(() => null);
    }
  }

  if (!room?.classTeacherId) return null;
  const resolved = await resolveTeacherRecipients(cleanSchool, [idStr(room.classTeacherId)]);
  return resolved.get(idStr(room.classTeacherId))?.recipient || null;
}

/**
 * Resolves recipient contact details for a LeaveRequest applicant (+ parent if student).
 */
export async function resolveLeaveApplicantRecipients(schoolId, leave) {
  const cleanSchool = normalizeSchool(schoolId);
  if (!leave) return { applicant: null, parent: null };

  if (leave.applicantModel === 'Student') {
    const map = await resolveStudentRecipients(cleanSchool, [idStr(leave.applicantId)]);
    const found = map.get(idStr(leave.applicantId));
    if (found) {
      return {
        applicant: found.studentRecipient,
        parent: found.parentRecipient,
      };
    }
  }

  if (leave.applicantModel === 'Teacher') {
    const map = await resolveTeacherRecipients(cleanSchool, [idStr(leave.applicantId)]);
    const found = map.get(idStr(leave.applicantId));
    if (found) {
      return {
        applicant: found.recipient,
        parent: null,
      };
    }
  }

  // Fallback to User lookup
  const targetUserId = idStr(leave.user || leave.applicantId);
  if (targetUserId) {
    let u = null;
    if (checkFallback()) {
      u = FallbackDb.findById('users', targetUserId);
    } else if (isValidObjectId(targetUserId)) {
      u = await User.findById(targetUserId)
        .setOptions({ skipTenantFilter: true })
        .select('_id name username email phone role profileId')
        .lean()
        .catch(() => null);
    }
    if (u) {
      return {
        applicant: {
          userId: idStr(u),
          userIds: [idStr(u), ...(u.profileId ? [String(u.profileId)] : [])],
          role: normalizeRoleName(u.role || leave.applicantRole),
          name: u.name || leave.applicantName || 'User',
          email: u.email || '',
          phone: u.phone || '',
        },
        parent: null,
      };
    }
  }

  return {
    applicant: targetUserId
      ? {
          userId: targetUserId,
          userIds: [targetUserId],
          role: normalizeRoleName(leave.applicantRole || 'student'),
          name: leave.applicantName || 'Applicant',
          email: '',
          phone: '',
        }
      : null,
    parent: null,
  };
}
