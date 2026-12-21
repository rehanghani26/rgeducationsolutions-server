import { checkFallback } from '../config/db.js';
import BirthdayWish from '../models/BirthdayWish.js';
import Setting from '../models/Setting.js';
import Student from '../models/Student.js';
import Teacher from '../models/Teacher.js';
import User from '../models/User.js';
import { FallbackDb } from './dbFallback.js';
import { formatClassName, formatSectionName } from '../utils/academicClass.js';
import { schoolClock } from '../utils/academicDates.js';
import { normalizeEmail } from '../utils/commonUtil.js';
import { isStudentVisible, studentVisibilityFilter } from '../utils/studentStatus.js';
import { normalizeRoleName, resolveUserIdentityIds } from './notificationService.js';

const DEFAULT_TIME_ZONE = 'Asia/Kolkata';
const DAY_MS = 86_400_000;
const MONTH_DAY_FMT = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
});
const LONG_MONTH_DAY_FMT = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'long',
  timeZone: 'UTC',
});

const ROLE_LABELS = {
  'super-admin': 'Super Admin',
  'school-admin': 'School Admin',
  director: 'Director',
  principal: 'Principal',
  teacher: 'Teacher',
  'head-teacher': 'Head Teacher',
  hod: 'HOD',
  coordinator: 'Coordinator',
  accountant: 'Accountant',
  librarian: 'Librarian',
  peon: 'Support Staff',
  student: 'Student',
};

const TEACHER_ROLES = new Set(['teacher', 'head-teacher', 'hod', 'coordinator']);

const idStr = (val) => String(val?._id || val?.id || val || '').trim();

const matchesFallbackSchool = (record, cleanSchool) =>
  String(record?.schoolId || 'IQRA_P01001')
    .trim()
    .toUpperCase() === cleanSchool;

export function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function formatRoleLabel(role = '') {
  const clean = normalizeRoleName(role);
  if (ROLE_LABELS[clean]) return ROLE_LABELS[clean];
  if (!clean) return 'Staff';
  return clean
    .replace(/^custom-/, '')
    .replace(/-/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export async function resolveSchoolTimeZone(schoolId) {
  const cleanSchool = String(schoolId || '').trim().toUpperCase();
  let tz = DEFAULT_TIME_ZONE;

  if (checkFallback()) {
    const settings = FallbackDb.getSettings() || {};
    tz = settings?.academicRollover?.timeZone || DEFAULT_TIME_ZONE;
  } else if (cleanSchool) {
    const setting = await Setting.findOne({ schoolId: cleanSchool })
      .setOptions({ skipTenantFilter: true })
      .select('academicRollover.timeZone')
      .lean()
      .catch(() => null);
    tz = setting?.academicRollover?.timeZone || DEFAULT_TIME_ZONE;
  }

  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
    return tz;
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}

export function getSchoolTodayKey(now = new Date(), timeZone = DEFAULT_TIME_ZONE) {
  try {
    return schoolClock(now, timeZone).day;
  } catch {
    return schoolClock(now, DEFAULT_TIME_ZONE).day;
  }
}

// Extracts calendar { year, month, day } safely without local-server timezone drift.
export function extractBirthDateParts(dob, todayKey = '') {
  if (!dob) return null;

  let year;
  let month;
  let day;

  if (typeof dob === 'string') {
    const trimmed = dob.trim();
    const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (match) {
      year = Number(match[1]);
      month = Number(match[2]);
      day = Number(match[3]);
    }
  }

  if (!year || !month || !day) {
    const parsed = new Date(dob);
    if (Number.isNaN(parsed.getTime())) return null;
    year = parsed.getUTCFullYear();
    month = parsed.getUTCMonth() + 1;
    day = parsed.getUTCDate();
  }

  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return null;
  }
  if (year < 1900 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }

  const checkDate = new Date(Date.UTC(year, month - 1, day));
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() + 1 !== month ||
    checkDate.getUTCDate() !== day
  ) {
    return null;
  }

  const ymd = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  if (todayKey && ymd > todayKey) return null;

  return { year, month, day, ymd };
}

export function celebrationMonthDayForYear(month, day, year) {
  if (month === 2 && day === 29 && !isLeapYear(year)) {
    return { month: 2, day: 28 };
  }
  return { month, day };
}

export function computeBirthdayTiming(parts, todayKey) {
  if (!parts || !todayKey) return null;
  const todayYear = Number(todayKey.slice(0, 4));
  const todayMonth = Number(todayKey.slice(5, 7));
  const todayDay = Number(todayKey.slice(8, 10));
  const todayUtcMs = Date.UTC(todayYear, todayMonth - 1, todayDay);

  const thisYearTarget = celebrationMonthDayForYear(parts.month, parts.day, todayYear);
  const thisYearMs = Date.UTC(todayYear, thisYearTarget.month - 1, thisYearTarget.day);

  let celebrationYear = todayYear;
  let target = thisYearTarget;
  let targetMs = thisYearMs;

  if (thisYearMs < todayUtcMs) {
    celebrationYear = todayYear + 1;
    target = celebrationMonthDayForYear(parts.month, parts.day, celebrationYear);
    targetMs = Date.UTC(celebrationYear, target.month - 1, target.day);
  }

  const daysUntil = Math.round((targetMs - todayUtcMs) / DAY_MS);
  const sampleDate = new Date(Date.UTC(2000, parts.month - 1, parts.day));
  const monthDayLabel = MONTH_DAY_FMT.format(sampleDate);
  const monthDayLongLabel = LONG_MONTH_DAY_FMT.format(sampleDate);

  return {
    daysUntil,
    isToday: daysUntil === 0,
    celebrationYear,
    monthDayLabel,
    monthDayLongLabel,
  };
}

function resolveStudentSubtitle(student) {
  const cls = formatClassName(student.class || student.className || '');
  const sec = formatSectionName(student.section || student.sectionName || '');
  const placement = [cls, sec].filter(Boolean).join(' · ');
  if (placement) return placement;
  if (student.admissionNumber) return `Adm ${student.admissionNumber}`;
  return 'Student';
}

function resolveTeacherSubtitle(teacher, roleLabel) {
  const parts = [teacher.designation, teacher.department].filter(
    (v) => typeof v === 'string' && v.trim()
  );
  return parts.length ? parts.join(' · ') : roleLabel;
}

function resolveUserSubtitle(user, roleLabel) {
  const parts = [user.designation, user.department].filter(
    (v) => typeof v === 'string' && v.trim()
  );
  return parts.length ? parts.join(' · ') : roleLabel;
}

// Loads active Students, Teachers, and Staff Users in a school and deduplicates linked accounts.
export async function loadSchoolBirthdayDirectory(schoolId) {
  const cleanSchool = String(schoolId || '').trim().toUpperCase();
  if (!cleanSchool) return [];

  let students = [];
  let teachers = [];
  let users = [];

  if (checkFallback()) {
    students = (FallbackDb.find('students') || []).filter(
      (s) =>
        matchesFallbackSchool(s, cleanSchool) &&
        isStudentVisible(s) &&
        (!s.status || s.status === 'active')
    );
    teachers = (FallbackDb.find('teachers') || []).filter(
      (t) => matchesFallbackSchool(t, cleanSchool) && t.status !== 'inactive'
    );
    users = (FallbackDb.find('users') || []).filter(
      (u) =>
        matchesFallbackSchool(u, cleanSchool) &&
        u.isActive !== false &&
        u.status !== 'inactive'
    );
  } else {
    [students, teachers, users] = await Promise.all([
      Student.find({
        schoolId: cleanSchool,
        $and: [
          studentVisibilityFilter,
          {
            $or: [
              { status: 'active' },
              { status: { $exists: false } },
              { status: null },
              { status: '' },
            ],
          },
        ],
      })
        .setOptions({ skipTenantFilter: true })
        .select(
          '_id user name firstName lastName email isEmailVerified emailServiceEnabled dob class className section sectionName admissionNumber photo imagesRef'
        )
        .lean()
        .catch(() => []),
      Teacher.find({
        schoolId: cleanSchool,
        status: { $ne: 'inactive' },
      })
        .setOptions({ skipTenantFilter: true })
        .select(
          '_id user name firstName lastName email isEmailVerified emailServiceEnabled dob employeeId designation department role +photoFile'
        )
        .lean()
        .catch(() => []),
      User.find({
        schoolId: cleanSchool,
        isActive: { $ne: false },
        status: { $ne: 'inactive' },
      })
        .setOptions({ skipTenantFilter: true })
        .select(
          '_id name username email isEmailVerified emailServiceEnabled dob role employeeId admissionNumber designation department profileId avatar photo imagesRef'
        )
        .lean()
        .catch(() => []),
    ]);
  }

  const userById = new Map();
  const userByProfileId = new Map();
  const userByEmployeeId = new Map();
  const userByEmail = new Map();

  for (const u of users) {
    const uid = idStr(u);
    if (!uid) continue;
    userById.set(uid, u);
    if (u.profileId) userByProfileId.set(String(u.profileId), u);
    if (u.employeeId) userByEmployeeId.set(String(u.employeeId).trim().toUpperCase(), u);
    const em = normalizeEmail(u.email);
    if (em) userByEmail.set(em, u);
  }

  const consumedUserIds = new Set();
  const studentEmails = new Set();
  const directory = [];

  // 1. Teachers (merged with linked User account so they are never duplicated)
  for (const t of teachers) {
    const tid = idStr(t);
    if (!tid) continue;
    const empKey = String(t.employeeId || '').trim().toUpperCase();
    const teacherEmail = normalizeEmail(t.email);
    const linkedUser =
      (t.user && userById.get(idStr(t.user))) ||
      userByProfileId.get(tid) ||
      (empKey ? userByEmployeeId.get(empKey) : null) ||
      (teacherEmail ? userByEmail.get(teacherEmail) : null) ||
      null;

    if (linkedUser) consumedUserIds.add(idStr(linkedUser));

    const dob = t.dob || linkedUser?.dob || null;
    const email = teacherEmail || normalizeEmail(linkedUser?.email);
    const isEmailVerified = Boolean(
      (t.isEmailVerified === true && teacherEmail === email) ||
        (linkedUser?.isEmailVerified === true && normalizeEmail(linkedUser?.email) === email)
    );
    const role = normalizeRoleName(linkedUser?.role || t.role || 'teacher');
    const roleLabel = formatRoleLabel(role);
    const name =
      String(t.name || '').trim() ||
      [t.firstName, t.lastName].filter(Boolean).join(' ').trim() ||
      String(linkedUser?.name || '').trim() ||
      'Teacher';
    const userIds = Array.from(
      new Set([idStr(linkedUser), tid, t.user ? idStr(t.user) : ''].filter(Boolean))
    );
    const photo =
      t.photoFile?.id ||
      linkedUser?.imagesRef?.id ||
      linkedUser?.imagesRef?.img ||
      linkedUser?.avatar ||
      linkedUser?.photo ||
      '';

    directory.push({
      id: tid,
      personKey: `teacher:${tid}`,
      category: 'teacher',
      role,
      roleLabel,
      name,
      subtitle: resolveTeacherSubtitle(t, roleLabel),
      email,
      isEmailVerified,
      emailServiceEnabled:
        t.emailServiceEnabled !== false && linkedUser?.emailServiceEnabled !== false,
      dob,
      photo,
      primaryUserId: idStr(linkedUser) || tid,
      userIds,
    });
  }

  // 2. Students (merged with any legacy shadow User account)
  for (const s of students) {
    const sid = idStr(s);
    if (!sid) continue;
    const linkedUser =
      (s.user && userById.get(idStr(s.user))) || userByProfileId.get(sid) || null;
    if (linkedUser) consumedUserIds.add(idStr(linkedUser));

    const studentEmail = normalizeEmail(s.email);
    const email = studentEmail || normalizeEmail(linkedUser?.email);
    if (email) studentEmails.add(email);

    const dob = s.dob || linkedUser?.dob || null;
    const isEmailVerified = Boolean(
      (s.isEmailVerified === true && studentEmail === email) ||
        (linkedUser?.isEmailVerified === true && normalizeEmail(linkedUser?.email) === email)
    );
    const name =
      String(s.name || '').trim() ||
      [s.firstName, s.lastName].filter(Boolean).join(' ').trim() ||
      'Student';
    const userIds = Array.from(
      new Set([sid, s.user ? idStr(s.user) : '', idStr(linkedUser)].filter(Boolean))
    );
    const photo = s.imagesRef?.id || s.imagesRef?.img || s.photo || '';

    directory.push({
      id: sid,
      personKey: `student:${sid}`,
      category: 'student',
      role: 'student',
      roleLabel: 'Student',
      name,
      subtitle: resolveStudentSubtitle(s),
      email,
      isEmailVerified,
      emailServiceEnabled:
        s.emailServiceEnabled !== false && linkedUser?.emailServiceEnabled !== false,
      dob,
      photo,
      primaryUserId: sid,
      userIds,
    });
  }

  // 3. Remaining Users (Admins, Principal, Accountant, Librarian, Peon, Custom Roles, etc.)
  for (const u of users) {
    const uid = idStr(u);
    if (!uid || consumedUserIds.has(uid)) continue;

    const role = normalizeRoleName(u.role || 'staff');
    if (role === 'parent') continue;
    if (role === 'student') {
      const email = normalizeEmail(u.email);
      if (u.profileId || (email && studentEmails.has(email))) continue;
    }

    const category =
      role === 'student' ? 'student' : TEACHER_ROLES.has(role) ? 'teacher' : 'user';
    const roleLabel = formatRoleLabel(role);
    const name = String(u.name || u.username || 'User').trim();
    const email = normalizeEmail(u.email);
    const photo = u.imagesRef?.id || u.imagesRef?.img || u.avatar || u.photo || '';

    directory.push({
      id: uid,
      personKey: `${category}:${uid}`,
      category,
      role,
      roleLabel,
      name,
      subtitle: resolveUserSubtitle(u, roleLabel),
      email,
      isEmailVerified: Boolean(u.isEmailVerified),
      emailServiceEnabled: u.emailServiceEnabled !== false,
      dob: u.dob || null,
      photo,
      primaryUserId: uid,
      userIds: Array.from(new Set([uid, u.profileId ? String(u.profileId) : ''].filter(Boolean))),
    });
  }

  return directory;
}

export async function loadBirthdayWishesForDay(schoolId, dayKey) {
  const cleanSchool = String(schoolId || '').trim().toUpperCase();
  if (!cleanSchool || !dayKey) return [];

  if (checkFallback()) {
    return (FallbackDb.find('birthdayWishes') || []).filter(
      (row) => matchesFallbackSchool(row, cleanSchool) && row.dayKey === dayKey
    );
  }

  return BirthdayWish.find({ schoolId: cleanSchool, dayKey })
    .setOptions({ skipTenantFilter: true })
    .lean()
    .catch(() => []);
}

export async function getSchoolBirthdays(
  schoolId,
  { now = new Date(), daysAhead = 30, currentUser = null, includeManageDetails = false } = {}
) {
  const cleanSchool = String(schoolId || '').trim().toUpperCase();
  const timeZone = await resolveSchoolTimeZone(cleanSchool);
  const todayKey = getSchoolTodayKey(now, timeZone);
  const clampedDays = Math.max(0, Math.min(60, Number(daysAhead) || 30));

  const [directory, dayWishes] = await Promise.all([
    loadSchoolBirthdayDirectory(cleanSchool),
    loadBirthdayWishesForDay(cleanSchool, todayKey),
  ]);

  const wishByPersonKey = new Map(dayWishes.map((w) => [String(w.personKey), w]));
  const currentUserIds = new Set(currentUser ? resolveUserIdentityIds(currentUser) : []);

  const today = [];
  const upcoming = [];
  let myBirthday = {
    isBirthdayToday: false,
    daysUntil: null,
    hasDob: false,
    name: currentUser?.name || currentUser?.username || '',
    monthDayLabel: '',
    monthDayLongLabel: '',
    personKey: '',
    category: '',
    roleLabel: '',
  };

  for (const person of directory) {
    const isSelf = person.userIds.some((id) => currentUserIds.has(id));
    const parts = extractBirthDateParts(person.dob, todayKey);
    const timing = parts ? computeBirthdayTiming(parts, todayKey) : null;

    if (isSelf) {
      myBirthday = {
        isBirthdayToday: Boolean(timing?.isToday),
        daysUntil: timing ? timing.daysUntil : null,
        hasDob: Boolean(timing),
        name: person.name,
        monthDayLabel: timing?.monthDayLabel || '',
        monthDayLongLabel: timing?.monthDayLongLabel || '',
        personKey: person.personKey,
        category: person.category,
        roleLabel: person.roleLabel,
      };
    }

    if (!timing) continue;
    if (timing.daysUntil > clampedDays) continue;

    const wish = wishByPersonKey.get(person.personKey);
    const baseItem = {
      id: person.id,
      personKey: person.personKey,
      category: person.category,
      role: person.role,
      roleLabel: person.roleLabel,
      name: person.name,
      subtitle: person.subtitle,
      photo: person.photo,
      monthDayLabel: timing.monthDayLabel,
      monthDayLongLabel: timing.monthDayLongLabel,
      daysUntil: timing.daysUntil,
      isToday: timing.isToday,
      isSelf,
    };

    if (includeManageDetails) {
      baseItem.email = person.email;
      baseItem.hasEmail = Boolean(person.email);
      baseItem.isEmailVerified = person.isEmailVerified;
      if (timing.isToday) {
        baseItem.wishStatus = wish
          ? {
              inAppSent: Boolean(wish.inAppSent),
              emailStatus: wish.emailStatus || 'pending',
              sentAt: wish.sentAt || null,
              lastAttemptAt: wish.lastAttemptAt || null,
              lastError: wish.lastError || '',
              triggerSource: wish.triggerSource || 'scheduler',
            }
          : {
              inAppSent: false,
              emailStatus: person.email
                ? person.isEmailVerified
                  ? 'pending'
                  : 'skipped_unverified'
                : 'skipped_no_email',
              sentAt: null,
              lastAttemptAt: null,
              lastError: '',
              triggerSource: '',
            };
      }
    }

    if (timing.isToday) {
      today.push(baseItem);
    } else {
      upcoming.push(baseItem);
    }
  }

  today.sort((a, b) => Number(b.isSelf) - Number(a.isSelf) || a.name.localeCompare(b.name));
  upcoming.sort((a, b) => a.daysUntil - b.daysUntil || a.name.localeCompare(b.name));

  const summarize = (list) => ({
    total: list.length,
    student: list.filter((item) => item.category === 'student').length,
    teacher: list.filter((item) => item.category === 'teacher').length,
    user: list.filter((item) => item.category === 'user').length,
  });

  return {
    date: todayKey,
    timeZone,
    canManage: Boolean(includeManageDetails),
    myBirthday,
    today,
    upcoming,
    counts: {
      today: summarize(today),
      upcoming: summarize(upcoming),
    },
  };
}
