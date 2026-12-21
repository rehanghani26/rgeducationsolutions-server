import { checkFallback } from '../config/db.js';
import NotificationPreference from '../models/NotificationPreference.js';
import SchoolEmail, { emailStatuses } from '../models/SchoolEmail.js';
import Student from '../models/Student.js';
import Teacher from '../models/Teacher.js';
import User from '../models/User.js';
import {
  buildAnalyticsFromRecords,
  enrichEmailRecord,
  parseDateBoundary,
  parsePage,
} from './emailMonitoringService.js';
import {
  isEmailConfigured,
  prepareNotificationEmail,
  sendEmail,
} from './emailService.js';
import {
  isValidEmailAddress,
  isVerifiedSchoolEmail,
} from './emailVerificationService.js';
import { FallbackDb } from './dbFallback.js';
import {
  getUserNotificationPreference,
  saveUserNotificationPreference,
} from './notificationService.js';
import { getEmailConfiguration } from './notifications/emailConfiguration.js';
import { activeEmailTemplate, emailTypes } from './notifications/emailTypes.js';
import { getTenantNotificationSettings } from './notifications/tenantSettings.js';
import { emailPeriods, emailPolicyError } from './schoolEmailService.js';
import { formatClassName, formatSectionName } from '../utils/academicClass.js';
import { logActivity } from '../utils/activityLogger.js';
import { escapeRegex, isValidObjectId, normalizeEmail } from '../utils/commonUtil.js';

export const ENTITY_KINDS = new Set(['student', 'teacher', 'user']);

const DEFAULT_PAGE_SIZE = 20;

const MODULE_ALIAS_MAP = new Map([
  ['feereminder', ['feeReminder', 'fees']],
  ['fees', ['fees', 'feeReminder']],
  ['results', ['results', 'exams']],
  ['exams', ['exams', 'results']],
  ['notices', ['notices']],
  ['attendance', ['attendance']],
  ['leave', ['leave']],
  ['teachers', ['teachers']],
  ['birthday', ['birthday']],
  ['custom', ['custom']],
  ['security', ['security']],
  ['library', ['library']],
  ['general', ['general']],
]);

const ENTITY_TOGGLE_MODULES = emailTypes
  .filter((t) => t.id !== 'verification')
  .map((t) => ({
    id: t.id,
    label: t.label,
    description: t.description,
  }));

const idStr = (val) => String(val?._id || val?.id || val || '').trim();

const matchesSchool = (record, cleanSchool) =>
  String(record?.schoolId || '')
    .trim()
    .toUpperCase() === cleanSchool;

function aliasesForModule(moduleId) {
  const clean = String(moduleId || '').trim();
  if (!clean) return [];
  const mapped = MODULE_ALIAS_MAP.get(clean.toLowerCase()) || [clean];
  return Array.from(
    new Set([...mapped, ...mapped.map((k) => k.toLowerCase())])
  );
}

export function isPreferenceBlockingModuleEmail(pref, moduleId = '') {
  if (!pref) return false;
  if (pref.channels?.email === false) return true;
  if (!moduleId) return false;

  const aliases = aliasesForModule(moduleId);
  const mutedSet = new Set(
    (Array.isArray(pref.mutedModules) ? pref.mutedModules : []).map((m) =>
      String(m || '')
        .trim()
        .toLowerCase()
    )
  );
  if (aliases.some((alias) => mutedSet.has(alias.toLowerCase()))) {
    return true;
  }

  const moduleChannels =
    pref.moduleChannels && typeof pref.moduleChannels === 'object'
      ? pref.moduleChannels
      : {};
  const normalizedEntries = new Map(
    Object.entries(moduleChannels).map(([k, v]) => [String(k).toLowerCase(), v])
  );
  return aliases.some(
    (alias) => normalizedEntries.get(alias.toLowerCase())?.email === false
  );
}

function formatPersonDisplayName(name = '') {
  const clean = String(name || '').trim();
  if (!clean) return '';
  return clean.replace(/\b([a-z])/g, (m) => m.toUpperCase());
}

function buildStudentSubtitle(student) {
  const rawCls =
    typeof student.class === 'object'
      ? student.class?.name || student.class?.label || ''
      : student.className || student.class || '';
  const rawSec =
    typeof student.section === 'object'
      ? student.section?.name || student.section?.label || ''
      : student.sectionName || student.section || '';
  const cls = formatClassName(rawCls) || rawCls;
  const sec = formatSectionName(rawSec) || rawSec;
  const parts = [cls, sec, student.admissionNumber ? `Adm. ${student.admissionNumber}` : ''].filter(
    Boolean
  );
  return parts.join(' · ') || 'Student';
}

function buildStaffSubtitle(record, fallbackLabel) {
  const parts = [record.designation, record.department, record.employeeId].filter(
    (v) => typeof v === 'string' && v.trim()
  );
  return parts.join(' · ') || fallbackLabel;
}

export async function resolveEntityProfile(schoolId, kind, id) {
  const cleanSchool = String(schoolId || '')
    .trim()
    .toUpperCase();
  const cleanKind = String(kind || '')
    .trim()
    .toLowerCase();
  const cleanId = String(id || '').trim();
  if (!cleanSchool || !ENTITY_KINDS.has(cleanKind) || !cleanId) return null;

  const fallback = checkFallback();

  if (cleanKind === 'student') {
    let student = null;
    let linkedUser = null;

    if (fallback) {
      const students = (FallbackDb.find('students') || []).filter((s) =>
        matchesSchool(s, cleanSchool)
      );
      student =
        students.find((s) => idStr(s) === cleanId) ||
        students.find((s) => s.admissionNumber === cleanId) ||
        null;
      if (!student || student.isDeleted || String(student.status || '').toLowerCase() === 'deleted') {
        return null;
      }
      const users = (FallbackDb.find('users') || []).filter((u) =>
        matchesSchool(u, cleanSchool)
      );
      const studentId = idStr(student);
      linkedUser =
        (student.user && users.find((u) => idStr(u) === idStr(student.user))) ||
        users.find((u) => idStr(u.profileId) === studentId) ||
        null;
    } else {
      const query = isValidObjectId(cleanId)
        ? { schoolId: cleanSchool, $or: [{ _id: cleanId }, { admissionNumber: cleanId }] }
        : { schoolId: cleanSchool, admissionNumber: cleanId };
      student = await Student.findOne(query)
        .setOptions({ skipTenantFilter: true })
        .select('_id user name firstName lastName email isEmailVerified emailServiceEnabled status isDeleted class className section sectionName admissionNumber')
        .lean();
      if (!student || student.isDeleted || String(student.status || '').toLowerCase() === 'deleted') {
        return null;
      }
      const studentId = idStr(student);
      linkedUser = await User.findOne({
        schoolId: cleanSchool,
        $or: [
          ...(student.user ? [{ _id: student.user }] : []),
          { profileId: studentId },
        ],
      })
        .setOptions({ skipTenantFilter: true })
        .select('_id email isEmailVerified emailServiceEnabled isActive status role profileId')
        .lean();
    }

    const primaryId = idStr(student);
    const studentEmail = normalizeEmail(student.email);
    const linkedEmail = normalizeEmail(linkedUser?.email);
    const email = studentEmail || linkedEmail;
    const isEmailVerified = Boolean(
      (student.isEmailVerified === true && studentEmail === email) ||
        (linkedUser?.isEmailVerified === true && linkedEmail === email)
    );
    const emailServiceEnabled =
      student.emailServiceEnabled !== false && linkedUser?.emailServiceEnabled !== false;
    const userIds = Array.from(
      new Set([primaryId, idStr(student.user), idStr(linkedUser)].filter(Boolean))
    );

    return {
      kind: 'student',
      entityTypeLabel: 'Student',
      primaryId,
      linkedUserId: idStr(linkedUser),
      linkedTeacherId: '',
      linkedStudentId: primaryId,
      userIds,
      name:
        String(student.name || '').trim() ||
        [student.firstName, student.lastName].filter(Boolean).join(' ').trim() ||
        'Student',
      subtitle: buildStudentSubtitle(student),
      email,
      isEmailVerified,
      emailServiceEnabled,
      status: student.status || 'active',
    };
  }

  if (cleanKind === 'teacher') {
    let teacher = null;
    let linkedUser = null;

    if (fallback) {
      const teachers = (FallbackDb.find('teachers') || []).filter((t) =>
        matchesSchool(t, cleanSchool)
      );
      teacher =
        teachers.find((t) => idStr(t) === cleanId) ||
        teachers.find(
          (t) => String(t.employeeId || '').toUpperCase() === cleanId.toUpperCase()
        ) ||
        null;
      if (!teacher) return null;
      const teacherId = idStr(teacher);
      const empKey = String(teacher.employeeId || '').trim().toUpperCase();
      const users = (FallbackDb.find('users') || []).filter((u) =>
        matchesSchool(u, cleanSchool)
      );
      linkedUser =
        (teacher.user && users.find((u) => idStr(u) === idStr(teacher.user))) ||
        users.find((u) => idStr(u.profileId) === teacherId) ||
        (empKey
          ? users.find((u) => String(u.employeeId || '').trim().toUpperCase() === empKey)
          : null) ||
        null;
    } else {
      const query = isValidObjectId(cleanId)
        ? {
            schoolId: cleanSchool,
            $or: [{ _id: cleanId }, { employeeId: cleanId.toUpperCase() }],
          }
        : { schoolId: cleanSchool, employeeId: cleanId.toUpperCase() };
      teacher = await Teacher.findOne(query)
        .setOptions({ skipTenantFilter: true })
        .select('_id user name firstName lastName email isEmailVerified emailServiceEnabled status employeeId designation department role')
        .lean();
      if (!teacher) return null;
      const teacherId = idStr(teacher);
      const empKey = String(teacher.employeeId || '').trim().toUpperCase();
      linkedUser = await User.findOne({
        schoolId: cleanSchool,
        $or: [
          ...(teacher.user ? [{ _id: teacher.user }] : []),
          { profileId: teacherId },
          ...(empKey ? [{ employeeId: empKey }] : []),
        ],
      })
        .setOptions({ skipTenantFilter: true })
        .select('_id email isEmailVerified emailServiceEnabled isActive status role profileId employeeId')
        .lean();
    }

    const primaryId = idStr(teacher);
    const teacherEmail = normalizeEmail(teacher.email);
    const linkedEmail = normalizeEmail(linkedUser?.email);
    const email = teacherEmail || linkedEmail;
    const isEmailVerified = Boolean(
      (teacher.isEmailVerified === true && teacherEmail === email) ||
        (linkedUser?.isEmailVerified === true && linkedEmail === email)
    );
    const emailServiceEnabled =
      teacher.emailServiceEnabled !== false && linkedUser?.emailServiceEnabled !== false;
    const userIds = Array.from(
      new Set([idStr(linkedUser), primaryId, idStr(teacher.user)].filter(Boolean))
    );

    return {
      kind: 'teacher',
      entityTypeLabel: 'Teacher',
      primaryId,
      linkedUserId: idStr(linkedUser),
      linkedTeacherId: primaryId,
      linkedStudentId: '',
      userIds,
      name:
        String(teacher.name || '').trim() ||
        [teacher.firstName, teacher.lastName].filter(Boolean).join(' ').trim() ||
        'Teacher',
      subtitle: buildStaffSubtitle(teacher, 'Teacher'),
      email,
      isEmailVerified,
      emailServiceEnabled,
      status: teacher.status || 'active',
    };
  }

  // kind === 'user'
  let user = null;
  let linkedTeacher = null;
  let linkedStudent = null;

  if (fallback) {
    const users = (FallbackDb.find('users') || []).filter((u) =>
      matchesSchool(u, cleanSchool)
    );
    user = users.find((u) => idStr(u) === cleanId) || null;
    if (!user) return null;
    const userId = idStr(user);
    const profileId = idStr(user.profileId);
    const empKey = String(user.employeeId || '').trim().toUpperCase();

    const teachers = (FallbackDb.find('teachers') || []).filter((t) =>
      matchesSchool(t, cleanSchool)
    );
    linkedTeacher =
      teachers.find((t) => idStr(t) === profileId || idStr(t.user) === userId) ||
      (empKey
        ? teachers.find((t) => String(t.employeeId || '').trim().toUpperCase() === empKey)
        : null) ||
      null;

    const students = (FallbackDb.find('students') || []).filter((s) =>
      matchesSchool(s, cleanSchool)
    );
    linkedStudent =
      students.find((s) => idStr(s) === profileId || idStr(s.user) === userId) || null;
  } else {
    if (!isValidObjectId(cleanId)) return null;
    user = await User.findOne({ _id: cleanId, schoolId: cleanSchool })
      .setOptions({ skipTenantFilter: true })
      .select('_id name username email isEmailVerified emailServiceEnabled isActive status role employeeId designation department profileId')
      .lean();
    if (!user) return null;
    const userId = idStr(user);
    const profileId = idStr(user.profileId);
    const empKey = String(user.employeeId || '').trim().toUpperCase();

    const [teacherDoc, studentDoc] = await Promise.all([
      Teacher.findOne({
        schoolId: cleanSchool,
        $or: [
          ...(profileId && isValidObjectId(profileId) ? [{ _id: profileId }] : []),
          { user: userId },
          ...(empKey ? [{ employeeId: empKey }] : []),
        ],
      })
        .setOptions({ skipTenantFilter: true })
        .select('_id user email isEmailVerified emailServiceEnabled')
        .lean(),
      profileId || user.role === 'student'
        ? Student.findOne({
            schoolId: cleanSchool,
            $or: [
              ...(profileId && isValidObjectId(profileId) ? [{ _id: profileId }] : []),
              { user: userId },
            ],
          })
            .setOptions({ skipTenantFilter: true })
            .select('_id user email isEmailVerified emailServiceEnabled')
            .lean()
        : Promise.resolve(null),
    ]);
    linkedTeacher = teacherDoc;
    linkedStudent = studentDoc;
  }

  const primaryId = idStr(user);
  const userEmail = normalizeEmail(user.email);
  const partnerEmail =
    normalizeEmail(linkedTeacher?.email) || normalizeEmail(linkedStudent?.email);
  const email = userEmail || partnerEmail;
  const isEmailVerified = Boolean(
    (user.isEmailVerified === true && userEmail === email) ||
      (linkedTeacher?.isEmailVerified === true &&
        normalizeEmail(linkedTeacher?.email) === email) ||
      (linkedStudent?.isEmailVerified === true &&
        normalizeEmail(linkedStudent?.email) === email)
  );
  const emailServiceEnabled =
    user.emailServiceEnabled !== false &&
    linkedTeacher?.emailServiceEnabled !== false &&
    linkedStudent?.emailServiceEnabled !== false;

  const userIds = Array.from(
    new Set(
      [primaryId, idStr(user.profileId), idStr(linkedTeacher), idStr(linkedStudent)].filter(
        Boolean
      )
    )
  );

  return {
    kind: 'user',
    entityTypeLabel: 'User',
    primaryId,
    linkedUserId: primaryId,
    linkedTeacherId: idStr(linkedTeacher),
    linkedStudentId: idStr(linkedStudent),
    userIds,
    name: String(user.name || user.username || 'User').trim(),
    subtitle: buildStaffSubtitle(user, user.role || 'Staff'),
    email,
    isEmailVerified,
    emailServiceEnabled,
    status: user.isActive === false || user.status === 'inactive' ? 'inactive' : 'active',
  };
}

async function loadPreferencesForIds(schoolId, ids = []) {
  const uniqueIds = Array.from(new Set(ids.map(String).filter(Boolean)));
  if (!uniqueIds.length) return [];

  if (checkFallback()) {
    const idSet = new Set(uniqueIds);
    return (FallbackDb.find('notificationPreferences') || []).filter(
      (p) =>
        idSet.has(String(p.userId)) &&
        (!schoolId || String(p.schoolId || schoolId).toUpperCase() === schoolId)
    );
  }

  return NotificationPreference.find({
    schoolId,
    userId: { $in: uniqueIds },
  })
    .setOptions({ skipTenantFilter: true })
    .lean()
    .catch(() => []);
}

export async function loadPersonEmailState(schoolId, entity) {
  const cleanSchool = String(schoolId || '')
    .trim()
    .toUpperCase();
  const [settings, prefs] = await Promise.all([
    getTenantNotificationSettings(cleanSchool),
    loadPreferencesForIds(cleanSchool, entity.userIds),
  ]);
  const emailConfig = getEmailConfiguration(settings.emailConfiguration);

  const prefEmailDisabled = prefs.some((p) => p.channels?.email === false);
  const emailServiceEnabled = Boolean(entity.emailServiceEnabled && !prefEmailDisabled);

  const mutedSet = new Set();
  const moduleChannels = {};
  for (const p of prefs) {
    for (const m of Array.isArray(p.mutedModules) ? p.mutedModules : []) {
      const clean = String(m || '').trim().toLowerCase();
      if (clean) mutedSet.add(clean);
    }
    if (p.moduleChannels && typeof p.moduleChannels === 'object') {
      for (const [key, val] of Object.entries(p.moduleChannels)) {
        moduleChannels[key] = {
          ...(moduleChannels[key] || {}),
          ...(val && typeof val === 'object' ? val : {}),
        };
      }
    }
  }

  const modules = ENTITY_TOGGLE_MODULES.map((mod) => {
    const aliases = aliasesForModule(mod.id);
    const blockedByPref = prefs.some((p) =>
      isPreferenceBlockingModuleEmail({ ...p, channels: { ...(p.channels || {}), email: true } }, mod.id)
    );
    const schoolModuleEnabled = !emailConfig.disabledModules.includes(mod.id);
    return {
      id: mod.id,
      label: mod.label,
      description: mod.description,
      personEmailEnabled: !blockedByPref,
      schoolModuleEnabled,
      aliases,
    };
  });

  return {
    emailServiceEnabled,
    entityFlagEnabled: entity.emailServiceEnabled !== false,
    preferenceEmailEnabled: !prefEmailDisabled,
    mutedModules: Array.from(mutedSet),
    moduleChannels,
    schoolEmailEnabled: settings.enableEmailAlerts !== false,
    smtpConfigured: isEmailConfigured(),
    schoolDisabledModules: emailConfig.disabledModules,
    modules,
  };
}

// Checks whether specific recipients in a school have their email service or module emails disabled.
export async function findBlockedRecipientsForSchoolEmail(schoolId, recipients = [], moduleId = '') {
  const cleanSchool = String(schoolId || '')
    .trim()
    .toUpperCase();
  const blockedReasonsByEmail = new Map();
  const normalizedList = Array.from(
    new Set((recipients || []).map((r) => normalizeEmail(r)).filter(Boolean))
  );
  if (!cleanSchool || !normalizedList.length) {
    return { blockedReasonsByEmail, allowedRecipients: recipients || [] };
  }

  const recipientSet = new Set(normalizedList);
  let students = [];
  let teachers = [];
  let users = [];

  if (checkFallback()) {
    students = (FallbackDb.find('students') || []).filter(
      (s) =>
        matchesSchool(s, cleanSchool) &&
        !s.isDeleted &&
        String(s.status || '').toLowerCase() !== 'deleted' &&
        recipientSet.has(normalizeEmail(s.email))
    );
    teachers = (FallbackDb.find('teachers') || []).filter(
      (t) =>
        matchesSchool(t, cleanSchool) &&
        recipientSet.has(normalizeEmail(t.email))
    );
    users = (FallbackDb.find('users') || []).filter(
      (u) =>
        matchesSchool(u, cleanSchool) &&
        recipientSet.has(normalizeEmail(u.email))
    );
  } else {
    const emailQueries = normalizedList.map((addr) => new RegExp('^' + escapeRegex(addr) + '$', 'i'));
    [students, teachers, users] = await Promise.all([
      Student.find({
        schoolId: cleanSchool,
        isDeleted: { $ne: true },
        status: { $ne: 'deleted' },
        email: { $in: emailQueries },
      })
        .setOptions({ skipTenantFilter: true })
        .select('_id user email emailServiceEnabled')
        .lean()
        .catch(() => []),
      Teacher.find({
        schoolId: cleanSchool,
        email: { $in: emailQueries },
      })
        .setOptions({ skipTenantFilter: true })
        .select('_id user email emailServiceEnabled')
        .lean()
        .catch(() => []),
      User.find({
        schoolId: cleanSchool,
        email: { $in: emailQueries },
      })
        .setOptions({ skipTenantFilter: true })
        .select('_id profileId email emailServiceEnabled')
        .lean()
        .catch(() => []),
    ]);
  }

  const candidateIds = new Set();
  const recordsByEmail = new Map();
  const attach = (row) => {
    const em = normalizeEmail(row?.email);
    if (!em || !recipientSet.has(em)) return;
    if (!recordsByEmail.has(em)) recordsByEmail.set(em, []);
    recordsByEmail.get(em).push(row);
    for (const candidate of [idStr(row), idStr(row.user), idStr(row.profileId)]) {
      if (candidate) candidateIds.add(candidate);
    }
  };

  students.forEach(attach);
  teachers.forEach(attach);
  users.forEach(attach);

  const prefs = await loadPreferencesForIds(cleanSchool, Array.from(candidateIds));
  const prefById = new Map(prefs.map((p) => [String(p.userId), p]));

  for (const em of normalizedList) {
    const matchedRows = recordsByEmail.get(em) || [];
    if (!matchedRows.length) continue;

    if (matchedRows.some((r) => r.emailServiceEnabled === false)) {
      blockedReasonsByEmail.set(em, 'Email service is turned off for this recipient.');
      continue;
    }

    let reason = '';
    for (const row of matchedRows) {
      for (const candidate of [idStr(row), idStr(row.user), idStr(row.profileId)]) {
        if (!candidate) continue;
        const pref = prefById.get(candidate);
        if (!pref) continue;
        if (pref.channels?.email === false) {
          reason = 'Email service is turned off for this recipient.';
          break;
        }
        if (moduleId && isPreferenceBlockingModuleEmail(pref, moduleId)) {
          reason = `Email alerts for the ${moduleId} module are turned off for this recipient.`;
          break;
        }
      }
      if (reason) break;
    }
    if (reason) blockedReasonsByEmail.set(em, reason);
  }

  const allowedRecipients = (recipients || []).filter(
    (addr) => !blockedReasonsByEmail.has(normalizeEmail(addr))
  );

  return { blockedReasonsByEmail, allowedRecipients };
}

function buildEntityScopePredicate(entity) {
  const cleanEmail = normalizeEmail(entity.email);
  const entityIds = new Set(entity.userIds);
  if (entity.primaryId) entityIds.add(entity.primaryId);
  const allowedTypes = new Set(['Student', 'Teacher', 'User', 'BirthdayWish']);

  return (raw) => {
    const recipients = Array.isArray(raw.recipients) ? raw.recipients : [];
    if (
      cleanEmail &&
      recipients.some((r) => normalizeEmail(r) === cleanEmail)
    ) {
      return true;
    }
    const rawEntityId = String(raw.entityId || '').trim();
    const rawEntityType = String(raw.entityType || '').trim();
    if (rawEntityId && entityIds.has(rawEntityId) && (!rawEntityType || allowedTypes.has(rawEntityType))) {
      return true;
    }
    return false;
  };
}

function buildEntityMongoFilter(cleanSchool, entity, query = {}) {
  const { search, status, module, source, from, to } = query;
  if (search && (typeof search !== 'string' || search.length > 250)) {
    throw emailPolicyError('Enter a shorter search term.', 400);
  }
  if (status && !emailStatuses.includes(status)) {
    throw emailPolicyError('Unknown email status.', 400);
  }

  const cleanEmail = normalizeEmail(entity.email);
  const entityIds = Array.from(new Set([entity.primaryId, ...entity.userIds].filter(Boolean)));
  const personClauses = [];
  if (cleanEmail) {
    personClauses.push({ recipients: new RegExp('^' + escapeRegex(cleanEmail) + '$', 'i') });
  }
  if (entityIds.length) {
    personClauses.push({
      entityId: { $in: entityIds },
      $or: [
        { entityType: { $in: ['Student', 'Teacher', 'User', 'BirthdayWish'] } },
        { entityType: { $exists: false } },
        { entityType: '' },
      ],
    });
  }

  const baseFilter = {
    schoolId: cleanSchool,
    $and: [{ $or: personClauses }],
  };

  if (search) {
    const term = new RegExp(escapeRegex(search.trim()), 'i');
    baseFilter.$and.push({
      $or: [
        'recipients',
        'subject',
        'event',
        'messageId',
        'module',
        'previewText',
        'actor.name',
        'actor.email',
      ].map((key) => ({ [key]: term })),
    });
  }

  if (status) baseFilter.status = status;

  if (module) {
    const cleanMod = String(module).trim();
    if (cleanMod === 'test') {
      baseFilter.$and.push({ $or: [{ module: 'test' }, { source: 'test' }] });
    } else {
      const aliases = aliasesForModule(cleanMod);
      baseFilter.$and.push({
        $or: [
          { module: { $in: aliases } },
          { templateType: { $in: aliases } },
          { event: new RegExp('^' + escapeRegex(cleanMod) + '\\b', 'i') },
          { event: new RegExp('^mailing\\.' + escapeRegex(cleanMod) + '$', 'i') },
        ],
      });
    }
  }

  if (source) {
    baseFilter.source = String(source).trim();
  }

  if (from || to) {
    const createdAt = {};
    if (from) createdAt.$gte = parseDateBoundary(from);
    if (to) createdAt.$lt = new Date(+parseDateBoundary(to) + 86_400_000);
    if (from && to && from > to) {
      throw emailPolicyError('The end date must follow the start date.', 400);
    }
    baseFilter.createdAt = createdAt;
  }

  return baseFilter;
}

function filterEntityFallbackRows(allRows, entity, query = {}) {
  const { search, status, module, source, from, to } = query;
  if (search && (typeof search !== 'string' || search.length > 250)) {
    throw emailPolicyError('Enter a shorter search term.', 400);
  }
  if (status && !emailStatuses.includes(status)) {
    throw emailPolicyError('Unknown email status.', 400);
  }
  let fromMs = null;
  let toMs = null;
  if (from) fromMs = +parseDateBoundary(from);
  if (to) toMs = +parseDateBoundary(to) + 86_400_000;
  if (from && to && from > to) {
    throw emailPolicyError('The end date must follow the start date.', 400);
  }

  const term = search ? search.trim().toLowerCase() : '';
  const modAliases = module ? new Set(aliasesForModule(module).map((k) => k.toLowerCase())) : null;

  return allRows
    .map(enrichEmailRecord)
    .filter((item) => {
      if (status && item.status !== status) return false;
      if (module) {
        if (module === 'test') {
          if (item.module !== 'test' && item.source !== 'test') return false;
        } else if (
          !modAliases.has(String(item.module || '').toLowerCase()) &&
          !modAliases.has(String(item.templateType || '').toLowerCase())
        ) {
          return false;
        }
      }
      if (source && item.source !== source) return false;
      const ts = +new Date(item.createdAt);
      if (fromMs !== null && ts < fromMs) return false;
      if (toMs !== null && ts >= toMs) return false;
      if (term) {
        const haystack = [
          ...(item.recipients || []),
          item.subject,
          item.previewText,
          item.event,
          item.messageId,
          item.module,
          item.moduleLabel,
          item.entityLabel,
          item.actor?.name,
          item.actor?.email,
          item.reason,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(term)) return false;
      }
      return true;
    })
    .sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt));
}

export async function getEntityEmailOverviewAndTimeline(schoolId, kind, id, query = {}) {
  const cleanSchool = String(schoolId || '')
    .trim()
    .toUpperCase();
  const entity = await resolveEntityProfile(cleanSchool, kind, id);
  if (!entity) throw emailPolicyError(`${kind} profile was not found in this school.`, 404);

  const page = parsePage(query, DEFAULT_PAGE_SIZE);
  const periods = emailPeriods();
  const [serviceStatus, settings] = await Promise.all([
    loadPersonEmailState(cleanSchool, entity),
    getTenantNotificationSettings(cleanSchool),
  ]);
  const emailConfig = getEmailConfiguration(settings.emailConfiguration);

  const templates = emailTypes
    .filter((t) => t.id !== 'verification')
    .map((t) => {
      const active = activeEmailTemplate(emailConfig, t.id);
      return {
        id: t.id,
        label: t.label,
        description: t.description,
        defaultSubject: active.subject || t.defaultTemplate?.subject || '',
        defaultTitle: active.title || t.defaultTemplate?.title || '',
        presetName: active.presetName || active.name || '',
        disabledBySchool: emailConfig.disabledModules.includes(t.id),
      };
    });

  let messages = [];
  let total = 0;
  let allEntityRows = [];

  const canMatchPerson = Boolean(entity.email || entity.primaryId);
  if (canMatchPerson) {
    if (checkFallback()) {
      const predicate = buildEntityScopePredicate(entity);
      allEntityRows = (FallbackDb.find('schoolEmails') || []).filter(
        (raw) => matchesSchool(raw, cleanSchool) && predicate(raw)
      );
      const filtered = filterEntityFallbackRows(allEntityRows, entity, query);
      total = filtered.length;
      messages = filtered.slice((page - 1) * DEFAULT_PAGE_SIZE, page * DEFAULT_PAGE_SIZE);
    } else {
      const baseScopeFilter = buildEntityMongoFilter(cleanSchool, entity, {});
      const queryFilter = buildEntityMongoFilter(cleanSchool, entity, query);
      const [docs, docTotal, summaryRows] = await Promise.all([
        SchoolEmail.find(queryFilter)
          .sort({ createdAt: -1, _id: -1 })
          .skip((page - 1) * DEFAULT_PAGE_SIZE)
          .limit(DEFAULT_PAGE_SIZE)
          .lean(),
        SchoolEmail.countDocuments(queryFilter),
        SchoolEmail.find(baseScopeFilter)
          .select('createdAt status count acceptedCount module templateType source event actor')
          .sort({ createdAt: -1 })
          .limit(2000)
          .lean(),
      ]);
      messages = docs.map(enrichEmailRecord);
      total = docTotal;
      allEntityRows = summaryRows;
    }
  }

  const analytics = buildAnalyticsFromRecords(allEntityRows, periods);

  return {
    entity: {
      kind: entity.kind,
      entityTypeLabel: entity.entityTypeLabel,
      id: entity.primaryId,
      name: entity.name,
      subtitle: entity.subtitle,
      email: entity.email,
      isEmailVerified: entity.isEmailVerified,
      emailServiceEnabled: serviceStatus.emailServiceEnabled,
      status: entity.status,
      linkedUserId: entity.linkedUserId,
    },
    serviceStatus,
    templates,
    summary: analytics.usage,
    byModule: analytics.byModule,
    bySource: analytics.bySource,
    messages,
    total,
    page,
    pageSize: DEFAULT_PAGE_SIZE,
  };
}

export async function updateEntityEmailService(req, kind, id, payload = {}) {
  const cleanSchool = String(req?.schoolId || req?.user?.schoolId || '')
    .trim()
    .toUpperCase();
  const entity = await resolveEntityProfile(cleanSchool, kind, id);
  if (!entity) throw emailPolicyError(`${kind} profile was not found in this school.`, 404);

  const hasMasterToggle = Object.hasOwn(payload, 'emailServiceEnabled');
  if (hasMasterToggle && typeof payload.emailServiceEnabled !== 'boolean') {
    throw emailPolicyError('emailServiceEnabled must be true or false.', 400);
  }
  const hasMutedModules = Array.isArray(payload.mutedModules);
  const hasModuleToggle =
    payload.moduleId !== undefined && typeof payload.moduleEmailEnabled === 'boolean';
  if (!hasMasterToggle && !hasMutedModules && !hasModuleToggle) {
    throw emailPolicyError('Specify email service or module toggle changes.', 400);
  }

  const masterEnabled = hasMasterToggle
    ? payload.emailServiceEnabled
    : entity.emailServiceEnabled;

  if (hasMasterToggle) {
    if (checkFallback()) {
      if (entity.kind === 'student' || entity.linkedStudentId) {
        const sid = entity.linkedStudentId || entity.primaryId;
        FallbackDb.update('students', sid, { emailServiceEnabled: masterEnabled });
      }
      if (entity.kind === 'teacher' || entity.linkedTeacherId) {
        const tid = entity.linkedTeacherId || entity.primaryId;
        FallbackDb.update('teachers', tid, { emailServiceEnabled: masterEnabled });
      }
      if (entity.linkedUserId) {
        FallbackDb.update('users', entity.linkedUserId, {
          emailServiceEnabled: masterEnabled,
        });
      }
    } else {
      const updates = [];
      if (entity.kind === 'student' || entity.linkedStudentId) {
        const sid = entity.linkedStudentId || entity.primaryId;
        if (isValidObjectId(sid)) {
          updates.push(
            Student.updateOne(
              { _id: sid, schoolId: cleanSchool },
              { $set: { emailServiceEnabled: masterEnabled } }
            ).setOptions({ skipTenantFilter: true })
          );
        }
      }
      if (entity.kind === 'teacher' || entity.linkedTeacherId) {
        const tid = entity.linkedTeacherId || entity.primaryId;
        if (isValidObjectId(tid)) {
          updates.push(
            Teacher.updateOne(
              { _id: tid, schoolId: cleanSchool },
              { $set: { emailServiceEnabled: masterEnabled } }
            ).setOptions({ skipTenantFilter: true })
          );
        }
      }
      if (entity.linkedUserId && isValidObjectId(entity.linkedUserId)) {
        updates.push(
          User.updateOne(
            { _id: entity.linkedUserId, schoolId: cleanSchool },
            { $set: { emailServiceEnabled: masterEnabled } }
          ).setOptions({ skipTenantFilter: true })
        );
      }
      await Promise.all(updates);
    }
  }

  const prefTargetIds = Array.from(
    new Set([entity.linkedUserId, entity.primaryId].filter(Boolean))
  );
  for (const targetUid of prefTargetIds) {
    const existing = await getUserNotificationPreference(cleanSchool, targetUid);
    const nextMuted = hasMutedModules
      ? payload.mutedModules.map((m) => String(m || '').trim().toLowerCase()).filter(Boolean)
      : [...(existing.mutedModules || [])];
    const nextModuleChannels = { ...(existing.moduleChannels || {}) };

    if (hasModuleToggle) {
      const cleanMod = String(payload.moduleId || '').trim();
      const aliases = aliasesForModule(cleanMod);
      if (aliases.length) {
        const aliasLowerSet = new Set(aliases.map((a) => a.toLowerCase()));
        const filteredMuted = nextMuted.filter((m) => !aliasLowerSet.has(m.toLowerCase()));
        if (!payload.moduleEmailEnabled) {
          filteredMuted.push(...aliasLowerSet);
        }
        nextMuted.length = 0;
        nextMuted.push(...Array.from(new Set(filteredMuted)));

        for (const alias of aliases) {
          nextModuleChannels[alias] = {
            inApp: nextModuleChannels[alias]?.inApp ?? true,
            sms: nextModuleChannels[alias]?.sms ?? true,
            push: nextModuleChannels[alias]?.push ?? true,
            ...(nextModuleChannels[alias] || {}),
            email: payload.moduleEmailEnabled,
          };
        }
      }
    }

    await saveUserNotificationPreference(cleanSchool, targetUid, {
      channels: {
        ...(existing.channels || {}),
        ...(hasMasterToggle ? { email: masterEnabled } : {}),
      },
      mutedModules: nextMuted,
      moduleChannels: nextModuleChannels,
    });
  }

  const refreshedEntity = await resolveEntityProfile(cleanSchool, kind, id);
  const serviceStatus = await loadPersonEmailState(cleanSchool, refreshedEntity);

  await logActivity({
    schoolId: cleanSchool,
    userId: req?.user?._id || req?.user?.id || null,
    action: `${entity.kind.toUpperCase()}_EMAIL_SERVICE_UPDATED`,
    module: entity.kind,
    recordId: entity.primaryId,
    details: hasModuleToggle
      ? `${payload.moduleEmailEnabled ? 'Enabled' : 'Disabled'} ${payload.moduleId} email notifications for ${entity.name}`
      : `${masterEnabled ? 'Enabled' : 'Disabled'} email service for ${entity.name}`,
    ipAddress: req?.ip,
    userAgent: req?.get?.('user-agent'),
    metadata: {
      entityKind: entity.kind,
      email: entity.email,
      emailServiceEnabled: serviceStatus.emailServiceEnabled,
      ...(hasModuleToggle
        ? { moduleId: payload.moduleId, moduleEmailEnabled: payload.moduleEmailEnabled }
        : {}),
    },
  });

  return {
    entity: {
      kind: refreshedEntity.kind,
      entityTypeLabel: refreshedEntity.entityTypeLabel,
      id: refreshedEntity.primaryId,
      name: refreshedEntity.name,
      subtitle: refreshedEntity.subtitle,
      email: refreshedEntity.email,
      isEmailVerified: refreshedEntity.isEmailVerified,
      emailServiceEnabled: serviceStatus.emailServiceEnabled,
      status: refreshedEntity.status,
      linkedUserId: refreshedEntity.linkedUserId,
    },
    serviceStatus,
  };
}

export async function sendDirectEntityEmail(req, kind, id, payload = {}) {
  const cleanSchool = String(req?.schoolId || req?.user?.schoolId || '')
    .trim()
    .toUpperCase();
  const entity = await resolveEntityProfile(cleanSchool, kind, id);
  if (!entity) throw emailPolicyError(`${kind} profile was not found in this school.`, 404);

  if (!isValidEmailAddress(entity.email)) {
    throw emailPolicyError(`This ${entity.kind} does not have a valid email address.`, 400);
  }

  const verified = await isVerifiedSchoolEmail(cleanSchool, entity.email);
  if (!verified && !entity.isEmailVerified) {
    throw emailPolicyError('Verify this email address before sending direct emails.', 403);
  }

  if (!isEmailConfigured()) {
    throw emailPolicyError(
      'Email service (SMTP) is not configured yet. Configure SMTP settings first.',
      503
    );
  }

  const requestedType = String(payload.type || 'custom').trim();
  const typeDef =
    emailTypes.find((t) => t.id === requestedType && t.id !== 'verification') ||
    emailTypes.find((t) => t.id === 'custom');

  const rawSubject = String(payload.subject ?? '').trim();
  if (/[\r\n]/.test(rawSubject)) {
    throw emailPolicyError('Email subject must be a single line.', 400);
  }
  if (rawSubject.length > 160) {
    throw emailPolicyError('Email subject must be 160 characters or fewer.', 400);
  }

  const cleanMessage = String(payload.message ?? '').trim();
  if (!cleanMessage) {
    throw emailPolicyError('Enter a message to send.', 400);
  }
  if (cleanMessage.length > 8000) {
    throw emailPolicyError('Email message must be 8000 characters or fewer.', 400);
  }

  const settings = await getTenantNotificationSettings(cleanSchool);
  const emailConfig = getEmailConfiguration(settings.emailConfiguration);
  const template = activeEmailTemplate(emailConfig, typeDef.id);

  const schoolName = settings.schoolName || 'School ERP';
  const displayRecipientName = formatPersonDisplayName(entity.name) || entity.entityTypeLabel;
  const isPersonalTemplate = typeDef.id === 'custom';
  const defaultTitle = isPersonalTemplate ? 'Personal Message' : typeDef.label;
  const emailTitle = String(
    payload.title || rawSubject || defaultTitle
  ).trim();
  const moduleBadgeLabel = isPersonalTemplate ? 'Personal Message' : typeDef.label;

  // Avoid duplicate greeting if message already begins with a salutation or template lacks one
  const startsWithGreeting = /^(dear|hello|hi|respected|greetings|good\s+(morning|afternoon|evening))\b/i.test(
    cleanMessage
  );
  const effectiveTemplate = { ...template };
  if (startsWithGreeting && typeof effectiveTemplate.body === 'string') {
    effectiveTemplate.body = effectiveTemplate.body.replace(
      /^(dear|hello|hi)\s+\{\{name\}\}[,:\s\n]*/i,
      ''
    );
  } else if (
    isPersonalTemplate &&
    typeof effectiveTemplate.body === 'string' &&
    !/\{\{name\}\}/i.test(effectiveTemplate.body)
  ) {
    effectiveTemplate.body = `Dear {{name}},\n\n${effectiveTemplate.body}\n\nWarm regards,\n{{school}}`;
  }

  const compactDetails = [
    { label: entity.entityTypeLabel, value: displayRecipientName },
    ...(entity.subtitle ? [{ label: 'Details', value: entity.subtitle }] : []),
  ];

  const rendered = await prepareNotificationEmail({
    template: effectiveTemplate,
    branding: emailConfig.branding,
    schoolName,
    schoolLogo: settings.schoolLogo,
    schoolMotto: settings.schoolMotto,
    module: moduleBadgeLabel,
    title: emailTitle,
    message: cleanMessage,
    values: {
      name: displayRecipientName,
      role: entity.subtitle || entity.entityTypeLabel,
      recipientName: displayRecipientName,
    },
    details: compactDetails,
    detailsLayout: 'compact',
  });

  const finalSubject = (
    rawSubject ? `${rawSubject} · ${schoolName}` : rendered.subject || `${emailTitle} · ${schoolName}`
  )
    .replace(/[\r\n]+/g, ' ')
    .trim();

  if (!finalSubject) {
    throw emailPolicyError('Enter an email subject.', 400);
  }

  const senderDisplayName =
    emailConfig.branding?.senderName ||
    (schoolName ? `${schoolName} · RG Education Solutions` : 'RG Education Solutions');

  const result = await sendEmail({
    to: entity.email,
    subject: finalSubject,
    html: rendered.html,
    text: rendered.text,
    attachments: rendered.attachments,
    replyTo: emailConfig.branding?.replyTo,
    senderName: senderDisplayName,
    schoolId: cleanSchool,
    event: `${entity.kind}.direct_email`,
    tracking: {
      module: typeDef.id,
      source: 'direct',
      templateType: typeDef.id,
      templatePreset: template.presetId || template.style || '',
      templateName: template.presetName || template.name || '',
      layout: template.layout || template.style || '',
      actor: req?.user || null,
      entityType: entity.entityTypeLabel,
      entityId: entity.primaryId,
      entityLabel: entity.name,
      previewText: cleanMessage,
    },
  });

  if (!result?.success) {
    throw emailPolicyError('Unable to deliver email right now.', 502);
  }

  await logActivity({
    schoolId: cleanSchool,
    userId: req?.user?._id || req?.user?.id || null,
    action: `${entity.kind.toUpperCase()}_DIRECT_EMAIL_SENT`,
    module: entity.kind,
    recordId: entity.primaryId,
    details: `Sent direct email "${finalSubject}" to ${entity.name} (${entity.email})`,
    ipAddress: req?.ip,
    userAgent: req?.get?.('user-agent'),
    metadata: {
      entityKind: entity.kind,
      to: entity.email,
      templateType: typeDef.id,
      messageId: result.messageId || '',
    },
  });

  return {
    sent: true,
    to: entity.email,
    subject: finalSubject,
    templateType: typeDef.id,
    messageId: result.messageId || '',
  };
}
