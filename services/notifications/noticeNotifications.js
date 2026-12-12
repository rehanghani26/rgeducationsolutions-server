import { checkFallback } from '../../config/db.js';
import Parent from '../../models/Parent.js';
import Student from '../../models/Student.js';
import Teacher from '../../models/Teacher.js';
import User from '../../models/User.js';
import { isStudentVisible, unavailableStudentStatuses } from '../../utils/studentStatus.js';
import { FallbackDb } from '../dbFallback.js';
import {
  dispatchNotification,
  getTenantNotificationSettings,
  normalizeRoleName,
} from '../notificationService.js';

const idStr = (val) => String(val?._id || val?.id || val || '').trim();

const matchesSchool = (record, cleanSchool) => {
  if (!cleanSchool) return true;
  return String(record?.schoolId || 'IQRA_P01001').trim().toUpperCase() === cleanSchool;
};

const STAFF_TEACHER_ROLES = new Set([
  'teacher',
  'head-teacher',
  'hod',
  'coordinator',
  'principal',
  'director',
]);

/**
 * Resolves all active recipients in a school matching targetRoles (or 'all').
 * Supports all built-in roles, custom-* roles, students, and external parent contacts.
 */
export async function resolveNoticeAudienceRecipients(schoolId, targetRoles = ['all']) {
  const cleanSchool = String(schoolId || '').trim().toUpperCase();
  const normalizedRoles = Array.from(
    new Set((Array.isArray(targetRoles) ? targetRoles : [targetRoles]).map(normalizeRoleName).filter(Boolean))
  );
  const includeAll = normalizedRoles.length === 0 || normalizedRoles.includes('all');
  const roleSet = new Set(normalizedRoles);

  const userRecipients = new Map(); // userId -> recipient
  const externalRecipients = new Map(); // email/phone -> recipient

  const mergeUserRecipient = (entry) => {
    const uid = idStr(entry?.userId);
    if (!uid) return;
    const existing = userRecipients.get(uid);
    if (existing) {
      existing.userIds = Array.from(new Set([...(existing.userIds || []), ...(entry.userIds || []), uid]));
      if (!existing.email && entry.email) existing.email = entry.email;
      if (!existing.phone && entry.phone) existing.phone = entry.phone;
      if (!existing.name && entry.name) existing.name = entry.name;
      return;
    }
    userRecipients.set(uid, {
      userId: uid,
      userIds: Array.from(new Set([uid, ...(entry.userIds || [])].filter(Boolean))),
      role: entry.role || '',
      name: entry.name || 'User',
      email: entry.email || '',
      phone: entry.phone || '',
    });
  };

  const addExternal = (entry) => {
    const email = String(entry?.email || '').trim().toLowerCase();
    const phone = String(entry?.phone || '').trim();
    const key = email || phone;
    if (!key) return;
    const existing = externalRecipients.get(key);
    if (existing) {
      if (!existing.email && email) existing.email = email;
      if (!existing.phone && phone) existing.phone = phone;
      return;
    }
    externalRecipients.set(key, {
      externalOnly: true,
      role: entry.role || 'parent',
      name: entry.name || 'Parent / Guardian',
      email,
      phone,
    });
  };

  const needTeachers = includeAll || Array.from(roleSet).some((r) => STAFF_TEACHER_ROLES.has(r));
  const needStudents = includeAll || roleSet.has('student');
  const needParents = includeAll || roleSet.has('parent');

  let users = [];
  let teachers = [];
  let students = [];
  let parents = [];

  if (checkFallback()) {
    users = (FallbackDb.find('users') || []).filter(
      (u) => matchesSchool(u, cleanSchool) && u.isActive !== false && u.status !== 'inactive'
    );
    if (needTeachers) {
      teachers = (FallbackDb.find('teachers') || []).filter(
        (t) => matchesSchool(t, cleanSchool) && t.status !== 'inactive'
      );
    }
    if (needStudents || needParents) {
      students = (FallbackDb.find('students') || []).filter(
        (s) =>
          matchesSchool(s, cleanSchool) &&
          isStudentVisible(s) &&
          s.status !== 'inactive' &&
          s.status !== 'Passout'
      );
    }
    if (needParents) {
      parents = (FallbackDb.find('parents') || []).filter(
        (p) => matchesSchool(p, cleanSchool) && p.status !== 'inactive'
      );
    }
  } else {
    const queries = [
      User.find({
        ...(cleanSchool ? { schoolId: cleanSchool } : {}),
        isActive: { $ne: false },
      })
        .setOptions({ skipTenantFilter: true })
        .select('_id name username email phone alternatePhone role profileId')
        .lean()
        .catch(() => []),
      needTeachers
        ? Teacher.find({
            ...(cleanSchool ? { schoolId: cleanSchool } : {}),
            status: { $ne: 'inactive' },
          })
            .setOptions({ skipTenantFilter: true })
            .select('_id user name firstName lastName email phone alternatePhone role')
            .lean()
            .catch(() => [])
        : Promise.resolve([]),
      needStudents || needParents
        ? Student.find({
            ...(cleanSchool ? { schoolId: cleanSchool } : {}),
            status: { $nin: ['inactive', 'Passout', ...unavailableStudentStatuses] },
          })
            .setOptions({ skipTenantFilter: true })
            .select('_id user name firstName lastName email contactNumber parentName parentEmail parentContact')
            .lean()
            .catch(() => [])
        : Promise.resolve([]),
      needParents
        ? Parent.find({
            ...(cleanSchool ? { schoolId: cleanSchool } : {}),
            status: { $ne: 'inactive' },
          })
            .setOptions({ skipTenantFilter: true })
            .select('_id user name email phone')
            .lean()
            .catch(() => [])
        : Promise.resolve([]),
    ];

    [users, teachers, students, parents] = await Promise.all(queries);
  }

  // Track user IDs by profileId for linking teachers/students
  const userByProfileId = new Map();
  for (const u of users) {
    const uid = idStr(u);
    const uRole = normalizeRoleName(u.role);
    if (u.profileId) userByProfileId.set(String(u.profileId), u);
    if (includeAll || roleSet.has(uRole)) {
      mergeUserRecipient({
        userId: uid,
        userIds: [uid, u.profileId ? String(u.profileId) : ''].filter(Boolean),
        role: uRole,
        name: u.name || u.username || 'User',
        email: u.email || '',
        phone: u.phone || u.alternatePhone || '',
      });
    }
  }

  for (const t of teachers) {
    const tid = idStr(t);
    const linked = userByProfileId.get(tid);
    const tRole = normalizeRoleName(linked?.role || t.role || 'teacher');
    if (!includeAll && !roleSet.has(tRole)) continue;
    const primaryId = linked ? idStr(linked) : idStr(t.user) || tid;
    mergeUserRecipient({
      userId: primaryId,
      userIds: [primaryId, tid, t.user ? idStr(t.user) : ''].filter(Boolean),
      role: tRole,
      name: t.name || `${t.firstName || ''} ${t.lastName || ''}`.trim() || 'Faculty',
      email: linked?.email || t.email || '',
      phone: linked?.phone || t.phone || t.alternatePhone || '',
    });
  }

  for (const s of students) {
    const sid = idStr(s);
    const studentName = s.name || `${s.firstName || ''} ${s.lastName || ''}`.trim() || 'Student';
    if (needStudents) {
      mergeUserRecipient({
        userId: sid,
        userIds: [sid, s.user ? idStr(s.user) : ''].filter(Boolean),
        role: 'student',
        name: studentName,
        email: s.email || '',
        phone: s.contactNumber || '',
      });
    }
    if (needParents && (s.parentEmail || s.parentContact)) {
      addExternal({
        role: 'parent',
        name: s.parentName || `Parent of ${studentName}`,
        email: s.parentEmail || '',
        phone: s.parentContact || '',
      });
    }
  }

  for (const p of parents) {
    if (!needParents) break;
    addExternal({
      role: 'parent',
      name: p.name || 'Parent',
      email: p.email || '',
      phone: p.phone || '',
    });
  }

  return {
    normalizedRoles: includeAll ? ['all'] : normalizedRoles,
    includeAll,
    recipients: [...userRecipients.values(), ...externalRecipients.values()],
  };
}

const mapNoticePriority = (priority) => {
  const p = String(priority || 'medium').toLowerCase();
  if (p === 'urgent') return 'urgent';
  if (p === 'high') return 'high';
  if (p === 'low') return 'low';
  return 'normal';
};

/**
 * Dispatches multi-channel notifications for a published/updated notice across targetRoles.
 */
export async function dispatchNoticeNotification({
  schoolId,
  sessionId = null,
  notice,
  eventType = 'published',
  actor = null,
  channelsOverride = null,
  force = false,
}) {
  try {
    if (!notice) return { skipped: true, reason: 'No notice provided' };

    const settings = await getTenantNotificationSettings(schoolId);
    const modCfg = settings.notificationModuleSettings?.notices || {};
    if (!force && modCfg.enabled === false) {
      return { skipped: true, reason: 'Notice notifications disabled in settings' };
    }
    if (!force && eventType === 'published' && modCfg.onPublish === false) {
      return { skipped: true, reason: 'Publish notifications disabled in settings' };
    }
    if (!force && eventType === 'scheduled_published' && modCfg.onScheduledPublish === false) {
      return { skipped: true, reason: 'Scheduled publish notifications disabled in settings' };
    }
    if (!force && eventType === 'updated' && modCfg.onUpdate === false) {
      return { skipped: true, reason: 'Update notifications disabled in settings' };
    }

    const noticeChannels = notice.notificationConfig?.channels || {};
    const resolvedOverride = {};
    for (const key of ['inApp', 'push', 'email', 'sms']) {
      if (channelsOverride && channelsOverride[key] !== undefined) {
        resolvedOverride[key] = Boolean(channelsOverride[key]);
      } else if (noticeChannels[key] === false) {
        resolvedOverride[key] = false;
      }
    }

    const { normalizedRoles, includeAll, recipients } = await resolveNoticeAudienceRecipients(
      settings.schoolId,
      notice.targetRoles
    );

    const noticeId = idStr(notice);
    const eventKey =
      eventType === 'scheduled_published'
        ? 'notices.scheduled_published'
        : eventType === 'updated'
          ? 'notices.updated'
          : 'notices.published';

    const prefix =
      eventType === 'updated'
        ? 'Notice Updated: '
        : eventType === 'scheduled_published'
          ? 'Scheduled Notice Live: '
          : '';

    const snippet = String(notice.content || '').trim();
    const shortMsg = snippet.length > 220 ? `${snippet.slice(0, 217)}...` : snippet;
    const audienceLabel = includeAll ? 'All Roles' : normalizedRoles.join(', ');

    const result = await dispatchNotification({
      schoolId: settings.schoolId,
      sessionId: sessionId || notice.sessionId || null,
      module: 'notices',
      eventKey,
      type: 'notice',
      priority: mapNoticePriority(notice.priority),
      title: `${notice.icon || '📢'} ${prefix}${notice.title}`,
      message: shortMsg,
      actionUrl: noticeId ? `/notices?noticeId=${encodeURIComponent(noticeId)}` : '/notices',
      entityType: 'Notice',
      entityId: noticeId,
      actor: actor || notice.createdBy || null,
      targetMode: includeAll ? 'broadcast' : 'roles',
      roleVisibility: normalizedRoles,
      recipients,
      channelsOverride: Object.keys(resolvedOverride).length ? resolvedOverride : null,
      emailDetails: [
        { label: 'Notice Code', value: notice.noticeCode || '—' },
        { label: 'Category', value: notice.category || 'General' },
        { label: 'Priority', value: String(notice.priority || 'medium').toUpperCase() },
        { label: 'Target Audience', value: audienceLabel },
        { label: 'Published By', value: notice.author || actor?.name || 'Administration' },
        ...(notice.expiresAt
          ? [{ label: 'Valid Until', value: new Date(notice.expiresAt).toLocaleString() }]
          : []),
      ],
      metadata: {
        noticeId,
        noticeCode: notice.noticeCode || '',
        category: notice.category || 'General',
        targetRoles: normalizedRoles,
        eventType,
      },
    });

    const delivery = result?.deliveryPromise ? await result.deliveryPromise : null;
    return {
      skipped: false,
      recipientCount: recipients.length,
      targetRoles: normalizedRoles,
      notificationId: result?.notification ? idStr(result.notification) : null,
      delivery: {
        inApp: Boolean(result?.notification),
        email: delivery?.email || { sent: 0, failed: 0 },
        sms: delivery?.sms || { sent: 0, failed: 0 },
        push: delivery?.push || { sent: 0, failed: 0 },
        dispatchedAt: new Date().toISOString(),
      },
    };
  } catch (err) {
    console.error('dispatchNoticeNotification error:', err.message);
    return { skipped: true, error: err.message };
  }
}
