import { checkFallback } from '../config/db.js';
import { DEFAULT_ROLE_PERMISSIONS } from '../config/defaultRolePermissions.js';
import Notice from '../models/Notice.js';
import RolePermission from '../models/RolePermission.js';
import { logActivity } from '../utils/activityLogger.js';
import { isValidObjectId } from '../utils/commonUtil.js';
import { FallbackDb } from './dbFallback.js';
import { dispatchNoticeNotification } from './notifications/noticeNotifications.js';
import { resolveUserIdentityIds } from './notificationService.js';
import { allowsRoleAccess, getActiveRoleConfig, isCustomRole, normalizeRole } from './roleAccessService.js';

const idStr = (val) => String(val?._id || val?.id || val || '').trim();

const CATEGORY_ICONS = {
  General: '📢',
  Academic: '📅',
  Exam: '📝',
  Event: '🎉',
  Holiday: '🌴',
  Fee: '💳',
  Transport: '🚌',
  Urgent: '🚨',
  'HR & Staff': '👔',
  Library: '📚',
};

const ROLE_DISPLAY_NAMES = {
  all: 'All Roles (School-Wide)',
  'super-admin': 'Super Admin',
  'school-admin': 'School Admin',
  principal: 'Principal',
  director: 'Director',
  teacher: 'Teacher',
  'head-teacher': 'Head Teacher',
  hod: 'HOD (Head of Dept)',
  coordinator: 'Coordinator',
  accountant: 'Accountant',
  librarian: 'Librarian',
  peon: 'Peon / Support Staff',
  student: 'Student',
  parent: 'Parent / Guardian',
};

const ROLE_GROUPS = {
  all: 'Broadcast',
  'super-admin': 'Leadership',
  'school-admin': 'Leadership',
  principal: 'Leadership',
  director: 'Leadership',
  teacher: 'Teaching & Academic',
  'head-teacher': 'Teaching & Academic',
  hod: 'Teaching & Academic',
  coordinator: 'Teaching & Academic',
  accountant: 'Operations & Support',
  librarian: 'Operations & Support',
  peon: 'Operations & Support',
  student: 'Students & Families',
  parent: 'Students & Families',
};

const makeError = (message, statusCode = 400) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

const getSchoolId = (req) =>
  String(req?.schoolId || req?.user?.schoolId || 'IQRA_P01001')
    .trim()
    .toUpperCase();

const matchesSchool = (record, schoolId) => {
  if (!schoolId) return true;
  return String(record?.schoolId || 'IQRA_P01001').trim().toUpperCase() === schoolId;
};

export function normalizeTargetRoles(input) {
  const raw = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(',').map((s) => s.trim())
      : ['all'];
  const cleaned = Array.from(
    new Set(
      raw
        .map((r) => normalizeRole(r))
        .filter(Boolean)
    )
  );
  if (cleaned.length === 0 || cleaned.includes('all')) {
    return ['all'];
  }
  return cleaned;
}

export function resolveEffectiveStatus(notice, now = new Date()) {
  if (!notice) return 'published';
  const rawStatus = String(notice.status || '').toLowerCase();
  if (rawStatus === 'draft' || rawStatus === 'archived' || rawStatus === 'expired') {
    return rawStatus;
  }
  if (rawStatus === 'scheduled') {
    const pubAt = notice.publishAt ? new Date(notice.publishAt) : null;
    if (pubAt && pubAt > now) return 'scheduled';
    const expAt = notice.expiresAt ? new Date(notice.expiresAt) : null;
    if (expAt && expAt <= now) return 'expired';
    return 'published';
  }
  if (rawStatus === 'published' || !rawStatus) {
    if (notice.active === false && !rawStatus) return 'archived';
    const expAt = notice.expiresAt ? new Date(notice.expiresAt) : null;
    if (expAt && expAt <= now) return 'expired';
    return 'published';
  }
  return 'published';
}

function buildTimelineEntry({
  action,
  label,
  details = '',
  actor = null,
  timestamp = new Date(),
  meta = {},
}) {
  return {
    action: String(action || 'UPDATED').toUpperCase(),
    label: String(label || 'Notice updated'),
    details: String(details || ''),
    actorId: idStr(actor?._id || actor?.id || actor?.userId),
    actorName: String(actor?.name || actor?.username || 'System'),
    actorRole: normalizeRole(actor?.role || 'system') || 'system',
    timestamp: timestamp instanceof Date ? timestamp : new Date(timestamp),
    meta,
  };
}

function parseOptionalDate(val, fieldName) {
  if (val === undefined || val === null || val === '') return null;
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) {
    throw makeError(`Invalid date/time provided for ${fieldName}.`, 400);
  }
  return d;
}

async function resolveNoticeCapabilities(req) {
  const schoolId = getSchoolId(req);
  const role = normalizeRole(req.user?.role);
  const policy = req.roleAccess || (await getActiveRoleConfig(schoolId, role));
  const userIds = resolveUserIdentityIds(req.user);

  const can = (action) => allowsRoleAccess(policy, 'notifications', action);
  const isManager =
    role === 'super-admin' ||
    can('MANAGE_ALL_NOTICES') ||
    ['school-admin', 'principal', 'director'].includes(role);

  return {
    schoolId,
    role,
    policy,
    userIds,
    isManager,
    canCreate: can('CREATE_NOTIFICATION'),
    canEdit: can('EDIT_NOTICE'),
    canDelete: can('DELETE_NOTICE'),
    canSchedule: can('SCHEDULE_NOTICE'),
    canPin: can('PIN_NOTICE'),
    canAnalytics: can('VIEW_NOTICE_ANALYTICS') || isManager,
  };
}

function isNoticeAuthor(notice, userIds = []) {
  const creatorId = idStr(notice?.createdBy?.userId);
  if (creatorId && userIds.includes(creatorId)) return true;
  return false;
}

function noticeMatchesRole(notice, userRole) {
  const roles = normalizeTargetRoles(notice?.targetRoles);
  if (roles.includes('all')) return true;
  if (!userRole) return false;
  return roles.includes(normalizeRole(userRole));
}

function generateNoticeCode() {
  const year = new Date().getFullYear();
  const rand = Math.random().toString(36).substring(2, 6).toUpperCase();
  return `NTC-${year}-${rand}`;
}

/**
 * Atomically transitions due scheduled notices -> published (+ dispatches notifications)
 * and expired published notices -> expired for a given school.
 */
export async function reconcileDueNoticesForSchool(schoolId, { now = new Date() } = {}) {
  const cleanSchool = String(schoolId || '').trim().toUpperCase();
  if (!cleanSchool) return { published: 0, expired: 0 };

  let published = 0;
  let expired = 0;

  if (checkFallback()) {
    const rows = (FallbackDb.find('notices') || []).filter((n) => matchesSchool(n, cleanSchool));
    for (const row of rows) {
      const nid = idStr(row);
      const status = String(row.status || 'published').toLowerCase();
      if (status === 'scheduled' && row.publishAt && new Date(row.publishAt) <= now) {
        const expAt = row.expiresAt ? new Date(row.expiresAt) : null;
        const nextStatus = expAt && expAt <= now ? 'expired' : 'published';
        const timeline = [...(row.timeline || [])];
        timeline.push(
          buildTimelineEntry({
            action: 'PUBLISHED',
            label: 'Scheduled Notice Published',
            details: `Went live automatically at scheduled time (${new Date(row.publishAt).toLocaleString()}).`,
            timestamp: now,
          })
        );
        if (nextStatus === 'expired') {
          timeline.push(
            buildTimelineEntry({
              action: 'EXPIRED',
              label: 'Notice Expired',
              details: 'Validity window elapsed immediately after publish window.',
              timestamp: now,
            })
          );
        }

        const updated = FallbackDb.update('notices', nid, {
          status: nextStatus,
          active: nextStatus === 'published',
          publishedAt: row.publishedAt || now.toISOString(),
          ...(nextStatus === 'expired' ? { expiredAt: now.toISOString() } : {}),
          timeline,
        });
        published += 1;

        if (
          updated &&
          nextStatus === 'published' &&
          updated.notificationConfig?.sendNotification !== false &&
          !updated.notificationConfig?.notificationSent
        ) {
          const dispatch = await dispatchNoticeNotification({
            schoolId: cleanSchool,
            sessionId: updated.sessionId || null,
            notice: updated,
            eventType: 'scheduled_published',
            actor: updated.createdBy || null,
          });
          const nextTimeline = [...(updated.timeline || [])];
          if (!dispatch?.skipped) {
            nextTimeline.push(
              buildTimelineEntry({
                action: 'NOTIFIED',
                label: 'Notifications Dispatched',
                details: `Alerted ${dispatch.recipientCount} recipient(s) across ${normalizeTargetRoles(updated.targetRoles).join(', ')}.`,
                timestamp: new Date(),
                meta: dispatch.delivery,
              })
            );
          }
          FallbackDb.update('notices', nid, {
            notificationConfig: {
              ...(updated.notificationConfig || {}),
              notificationSent: !dispatch?.skipped,
              notificationSentAt: !dispatch?.skipped ? new Date().toISOString() : null,
              lastDispatch: dispatch?.delivery || null,
            },
            timeline: nextTimeline,
          });
        }
      } else if (
        (status === 'published' || !row.status) &&
        row.active !== false &&
        row.expiresAt &&
        new Date(row.expiresAt) <= now
      ) {
        const timeline = [
          ...(row.timeline || []),
          buildTimelineEntry({
            action: 'EXPIRED',
            label: 'Notice Expired',
            details: 'Moved to notice history automatically after expiry timestamp.',
            timestamp: now,
          }),
        ];
        FallbackDb.update('notices', nid, {
          status: 'expired',
          active: false,
          expiredAt: now.toISOString(),
          timeline,
        });
        expired += 1;
      }
    }
    return { published, expired };
  }

  // MongoDB mode: due scheduled notices
  const dueScheduled = await Notice.find({
    schoolId: cleanSchool,
    status: 'scheduled',
    publishAt: { $lte: now },
  })
    .setOptions({ skipTenantFilter: true })
    .lean()
    .catch(() => []);

  for (const row of dueScheduled) {
    const expAt = row.expiresAt ? new Date(row.expiresAt) : null;
    const nextStatus = expAt && expAt <= now ? 'expired' : 'published';
    const events = [
      buildTimelineEntry({
        action: 'PUBLISHED',
        label: 'Scheduled Notice Published',
        details: `Went live automatically at scheduled time (${new Date(row.publishAt).toLocaleString()}).`,
        timestamp: now,
      }),
    ];
    if (nextStatus === 'expired') {
      events.push(
        buildTimelineEntry({
          action: 'EXPIRED',
          label: 'Notice Expired',
          details: 'Validity window elapsed.',
          timestamp: now,
        })
      );
    }

    const claimed = await Notice.findOneAndUpdate(
      { _id: row._id, schoolId: cleanSchool, status: 'scheduled' },
      {
        $set: {
          status: nextStatus,
          active: nextStatus === 'published',
          publishedAt: row.publishedAt || now,
          ...(nextStatus === 'expired' ? { expiredAt: now } : {}),
        },
        $push: { timeline: { $each: events } },
      },
      { new: true }
    )
      .setOptions({ skipTenantFilter: true })
      .lean()
      .catch(() => null);

    if (!claimed) continue;
    published += 1;

    if (
      nextStatus === 'published' &&
      claimed.notificationConfig?.sendNotification !== false &&
      !claimed.notificationConfig?.notificationSent
    ) {
      const dispatch = await dispatchNoticeNotification({
        schoolId: cleanSchool,
        sessionId: claimed.sessionId || null,
        notice: claimed,
        eventType: 'scheduled_published',
        actor: claimed.createdBy || null,
      });

      const updateOps = {
        $set: {
          'notificationConfig.notificationSent': !dispatch?.skipped,
          'notificationConfig.notificationSentAt': !dispatch?.skipped ? new Date() : null,
          'notificationConfig.lastDispatch': dispatch?.delivery || null,
        },
      };
      if (!dispatch?.skipped) {
        updateOps.$push = {
          timeline: buildTimelineEntry({
            action: 'NOTIFIED',
            label: 'Notifications Dispatched',
            details: `Alerted ${dispatch.recipientCount} recipient(s) across ${normalizeTargetRoles(claimed.targetRoles).join(', ')}.`,
            timestamp: new Date(),
            meta: dispatch.delivery,
          }),
        };
      }
      await Notice.updateOne({ _id: claimed._id }, updateOps)
        .setOptions({ skipTenantFilter: true })
        .catch(() => null);
    }
  }

  // MongoDB mode: due expired notices
  const dueExpired = await Notice.find({
    schoolId: cleanSchool,
    status: 'published',
    expiresAt: { $ne: null, $lte: now },
  })
    .setOptions({ skipTenantFilter: true })
    .select('_id')
    .lean()
    .catch(() => []);

  for (const row of dueExpired) {
    const res = await Notice.updateOne(
      { _id: row._id, schoolId: cleanSchool, status: 'published' },
      {
        $set: { status: 'expired', active: false, expiredAt: now },
        $push: {
          timeline: buildTimelineEntry({
            action: 'EXPIRED',
            label: 'Notice Expired',
            details: 'Moved to notice history automatically after expiry timestamp.',
            timestamp: now,
          }),
        },
      }
    )
      .setOptions({ skipTenantFilter: true })
      .catch(() => null);
    if (res?.modifiedCount) expired += 1;
  }

  return { published, expired };
}

export function serializeNotice(notice, caps, { includeAnalytics = false } = {}) {
  const plain = notice?.toObject ? notice.toObject() : { ...(notice || {}) };
  const nid = idStr(plain);
  const userIds = caps?.userIds || [];
  const effectiveStatus = resolveEffectiveStatus(plain);
  const targetRoles = normalizeTargetRoles(plain.targetRoles);

  const readBy = Array.isArray(plain.readBy) ? plain.readBy : [];
  const acknowledgedBy = Array.isArray(plain.acknowledgedBy) ? plain.acknowledgedBy : [];
  const timeline = Array.isArray(plain.timeline) ? [...plain.timeline] : [];
  if (timeline.length === 0) {
    timeline.push({
      action: 'CREATED',
      label: 'Notice Published',
      details: `Published by ${plain.author || 'Administration'}`,
      actorName: plain.author || 'Administration',
      actorRole: plain.createdBy?.role || 'school-admin',
      timestamp: plain.createdAt || new Date(),
    });
  }
  timeline.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

  const userRead = readBy.find((r) => userIds.includes(String(r.userId)));
  const userAck = acknowledgedBy.find((r) => userIds.includes(String(r.userId)));
  const isOwner = isNoticeAuthor(plain, userIds);
  const canManageRecord = Boolean(caps?.isManager || isOwner);
  const canInspectAnalytics = Boolean(
    includeAnalytics && (caps?.canAnalytics || isOwner)
  );
  const visibleTimeline = canManageRecord
    ? timeline
    : timeline.filter((ev) => String(ev.action || '').toUpperCase() === 'PUBLISHED');

  return {
    ...plain,
    _id: plain._id || nid,
    id: nid,
    status: effectiveStatus,
    effectiveStatus,
    targetScope: targetRoles.includes('all') ? 'all' : 'roles',
    targetRoles,
    readCount: readBy.length,
    acknowledgedCount: acknowledgedBy.length,
    isRead: Boolean(userRead),
    readAt: userRead?.readAt || null,
    isAcknowledged: Boolean(userAck),
    acknowledgedAt: userAck?.acknowledgedAt || null,
    timeline: visibleTimeline.length
      ? visibleTimeline
      : [
          {
            action: 'PUBLISHED',
            label: 'Published',
            details: plain.content ? String(plain.content).slice(0, 180) : 'Official circular',
            actorName: plain.author || 'Administration',
            actorRole: plain.createdBy?.role || 'school-admin',
            timestamp: plain.publishedAt || plain.publishAt || plain.createdAt || new Date(),
          },
        ],
    readBy: canInspectAnalytics ? readBy : undefined,
    acknowledgedBy: canInspectAnalytics ? acknowledgedBy : undefined,
    permissions: {
      canEdit: Boolean(caps?.canEdit && canManageRecord),
      canDelete: Boolean(caps?.canDelete && canManageRecord),
      canPin: Boolean(caps?.canPin && canManageRecord),
      canSchedule: Boolean(caps?.canSchedule && canManageRecord),
      canArchive: Boolean((caps?.canEdit || caps?.canDelete) && canManageRecord),
      canPublishNow: Boolean(
        (caps?.canCreate || caps?.canEdit) &&
          canManageRecord &&
          ['draft', 'scheduled'].includes(effectiveStatus)
      ),
      canNotify: Boolean(
        (caps?.canCreate || caps?.canEdit) &&
          canManageRecord &&
          effectiveStatus === 'published'
      ),
      canViewAnalytics: Boolean(caps?.canAnalytics || isOwner),
    },
  };
}

/**
 * Lists all built-in and custom roles for the tenant, plus preset audience groups.
 */
export async function getNoticeRolesCatalog(req) {
  const schoolId = getSchoolId(req);
  let customRows = [];
  if (checkFallback()) {
    customRows = (FallbackDb.find('rolePermissions') || []).filter(
      (r) => String(r.schoolId || '').toUpperCase() === schoolId && isCustomRole(r.role)
    );
  } else {
    customRows = await RolePermission.find({ schoolId })
      .select('role name')
      .lean()
      .catch(() => []);
    customRows = customRows.filter((r) => isCustomRole(r.role));
  }

  const builtInRoles = Object.keys(DEFAULT_ROLE_PERMISSIONS).map((role) => ({
    role,
    label: ROLE_DISPLAY_NAMES[role] || role,
    group: ROLE_GROUPS[role] || 'Staff',
    isCustom: false,
  }));

  const customRoles = customRows.map((r) => ({
    role: r.role,
    label: r.name || r.role.replace(/^custom-/, '').replaceAll('-', ' '),
    group: 'Custom Roles',
    isCustom: true,
  }));

  const allRoles = [...builtInRoles, ...customRoles];

  const presets = [
    {
      id: 'all',
      label: 'All Roles (School-Wide)',
      description: 'Broadcast to every staff member, teacher, student, and parent',
      roles: ['all'],
    },
    {
      id: 'all_staff',
      label: 'All Staff & Administration',
      description: 'Leadership, teaching faculty, accountant, librarian, and support staff',
      roles: [
        'super-admin',
        'school-admin',
        'principal',
        'director',
        'teacher',
        'head-teacher',
        'hod',
        'coordinator',
        'accountant',
        'librarian',
        'peon',
        ...customRoles.map((r) => r.role),
      ],
    },
    {
      id: 'faculty',
      label: 'Faculty & Academic Heads',
      description: 'Teachers, Head Teachers, HODs, Coordinators, Principal',
      roles: ['principal', 'teacher', 'head-teacher', 'hod', 'coordinator'],
    },
    {
      id: 'students_parents',
      label: 'Students & Parents',
      description: 'Learners and parent contacts',
      roles: ['student', 'parent'],
    },
    {
      id: 'leadership',
      label: 'School Leadership',
      description: 'Super Admin, School Admin, Principal, Director',
      roles: ['super-admin', 'school-admin', 'principal', 'director'],
    },
  ];

  return {
    roles: allRoles,
    presets,
  };
}

/**
 * Lists notices filtered by role, access scope, status, category, priority, date range, and search.
 */
export async function listNotices(req, query = {}) {
  const caps = await resolveNoticeCapabilities(req);
  await reconcileDueNoticesForSchool(caps.schoolId);

  const view = String(query.view || 'board').toLowerCase(); // 'board' | 'manage'
  const statusFilter = String(query.status || 'all').toLowerCase();
  const categoryFilter = String(query.category || 'all').trim();
  const priorityFilter = String(query.priority || 'all').toLowerCase();
  const targetRoleFilter = query.targetRole ? normalizeRole(query.targetRole) : 'all';
  const scopeFilter = String(query.scope || '').toLowerCase(); // 'all_roles' | 'my_role'
  const search = String(query.search || '').trim().toLowerCase();
  const unreadOnly = String(query.unreadOnly || '') === 'true';
  const pinnedOnly = String(query.pinnedOnly || '') === 'true';
  const fromDate = query.fromDate ? new Date(query.fromDate) : null;
  const toDate = query.toDate ? new Date(query.toDate) : null;
  const page = Math.max(1, parseInt(query.page || '1', 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(query.limit || '50', 10) || 50));

  let raw = [];
  if (checkFallback()) {
    raw = (FallbackDb.find('notices') || []).filter((n) => matchesSchool(n, caps.schoolId));
  } else {
    raw = await Notice.find({ schoolId: caps.schoolId })
      .sort({ pinned: -1, publishAt: -1, createdAt: -1 })
      .lean();
  }

  const now = new Date();
  // Filter by role-wise & access-wise permissions
  const accessible = raw.filter((item) => {
    const eff = resolveEffectiveStatus(item, now);
    const owner = isNoticeAuthor(item, caps.userIds);
    const roleMatch = noticeMatchesRole(item, caps.role);

    if (view === 'manage') {
      if (caps.isManager) return true;
      if (owner) return true;
      return (eff === 'published' || eff === 'expired') && roleMatch;
    }

    // Board view: managers with scope=all_roles can inspect all; creators can see their own scheduled/drafts when requested
    if (caps.isManager && scopeFilter === 'all_roles') return true;
    if (eff === 'draft' || eff === 'archived') {
      return Boolean(caps.isManager && scopeFilter === 'all_roles') || owner;
    }
    if (eff === 'scheduled') {
      return Boolean(caps.isManager) || owner;
    }
    // Published or Expired: visible if role matches (or user is manager viewing all)
    return roleMatch || (caps.isManager && statusFilter === 'scheduled');
  });

  const serializedAll = accessible.map((n) => serializeNotice(n, caps, { includeAnalytics: view === 'manage' }));

  // Compute summary counts before applying tab/search filters
  const summary = {
    total: serializedAll.length,
    liveCount: serializedAll.filter((n) => n.effectiveStatus === 'published').length,
    scheduledCount: serializedAll.filter((n) => n.effectiveStatus === 'scheduled').length,
    draftCount: serializedAll.filter((n) => n.effectiveStatus === 'draft').length,
    expiredCount: serializedAll.filter((n) => n.effectiveStatus === 'expired').length,
    archivedCount: serializedAll.filter((n) => n.effectiveStatus === 'archived').length,
    historyCount: serializedAll.filter((n) =>
      ['expired', 'archived', 'published'].includes(n.effectiveStatus)
    ).length,
    pinnedCount: serializedAll.filter(
      (n) => n.effectiveStatus === 'published' && n.pinned
    ).length,
    unreadCount: serializedAll.filter(
      (n) => n.effectiveStatus === 'published' && !n.isRead
    ).length,
  };

  let filtered = serializedAll;
  if (statusFilter && statusFilter !== 'all') {
    if (statusFilter === 'active' || statusFilter === 'live') {
      filtered = filtered.filter((n) => n.effectiveStatus === 'published');
    } else if (statusFilter === 'history') {
      filtered = filtered.filter((n) =>
        ['expired', 'archived'].includes(n.effectiveStatus)
      );
    } else {
      filtered = filtered.filter((n) => n.effectiveStatus === statusFilter);
    }
  } else if (view === 'board') {
    // Default board list shows active live notices
    filtered = filtered.filter((n) => n.effectiveStatus === 'published');
  }

  if (categoryFilter && categoryFilter.toLowerCase() !== 'all') {
    filtered = filtered.filter(
      (n) => String(n.category || 'General').toLowerCase() === categoryFilter.toLowerCase()
    );
  }
  if (priorityFilter && priorityFilter !== 'all') {
    filtered = filtered.filter(
      (n) => String(n.priority || 'medium').toLowerCase() === priorityFilter
    );
  }
  if (targetRoleFilter && targetRoleFilter !== 'all') {
    filtered = filtered.filter(
      (n) =>
        n.targetRoles.includes('all') ||
        n.targetRoles.includes(targetRoleFilter)
    );
  }
  if (unreadOnly) {
    filtered = filtered.filter((n) => !n.isRead);
  }
  if (pinnedOnly) {
    filtered = filtered.filter((n) => n.pinned);
  }
  if (fromDate && !Number.isNaN(fromDate.getTime())) {
    filtered = filtered.filter((n) => new Date(n.publishAt || n.createdAt) >= fromDate);
  }
  if (toDate && !Number.isNaN(toDate.getTime())) {
    filtered = filtered.filter((n) => new Date(n.publishAt || n.createdAt) <= toDate);
  }
  if (search) {
    filtered = filtered.filter(
      (n) =>
        String(n.title || '').toLowerCase().includes(search) ||
        String(n.content || '').toLowerCase().includes(search) ||
        String(n.category || '').toLowerCase().includes(search) ||
        String(n.author || '').toLowerCase().includes(search) ||
        String(n.noticeCode || '').toLowerCase().includes(search)
    );
  }

  // Sort: Pinned live first, then by publishAt/createdAt desc (or upcoming publishAt asc for scheduled)
  filtered.sort((a, b) => {
    if (statusFilter === 'scheduled') {
      return new Date(a.publishAt || a.createdAt) - new Date(b.publishAt || b.createdAt);
    }
    const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
    if (pinDiff !== 0) return pinDiff;
    return new Date(b.publishedAt || b.publishAt || b.createdAt) - new Date(a.publishedAt || a.publishAt || a.createdAt);
  });

  const total = filtered.length;
  const pages = Math.max(1, Math.ceil(total / limit));
  const start = (page - 1) * limit;
  const items = filtered.slice(start, start + limit);

  return {
    notices: items,
    count: items.length,
    summary,
    viewer: {
      role: caps.role,
      isManager: caps.isManager,
      canCreate: caps.canCreate,
      canEdit: caps.canEdit,
      canDelete: caps.canDelete,
      canSchedule: caps.canSchedule,
      canPin: caps.canPin,
      canAnalytics: caps.canAnalytics,
    },
    pagination: {
      total,
      page,
      limit,
      pages,
      hasNextPage: page < pages,
      hasPrevPage: page > 1,
    },
  };
}

/**
 * Returns chronological timeline events across accessible notices.
 * - Admins / Notice Managers see full lifecycle activity across all roles (or filtered role).
 * - Non-admin readers (e.g., students, staff) see ONLY published notices targeted to their role or 'all',
 *   without internal admin activity (no dispatch counts, creation logs, drafts, or archives).
 */
export async function getNoticeTimeline(req, query = {}) {
  const caps = await resolveNoticeCapabilities(req);
  const requestedView = String(query.view || 'board').toLowerCase();
  const fullActivityAccess = Boolean(caps.isManager || (requestedView === 'manage' && caps.canCreate));

  const { notices } = await listNotices(req, {
    ...query,
    view: requestedView,
    status: fullActivityAccess ? 'all' : 'published',
    scope: caps.isManager ? query.scope || 'all_roles' : 'my_role',
    limit: 200,
  });

  const actionFilter = String(query.action || 'all').toUpperCase();
  const events = [];

  for (const n of notices) {
    if (!fullActivityAccess) {
      // Non-admin reader: strictly published notices targeting their role or 'all', showing only Publish milestone
      if (n.effectiveStatus !== 'published') continue;
      if (!noticeMatchesRole(n, caps.role)) continue;

      const pubEvent = (n.timeline || []).find(
        (ev) => String(ev.action || '').toUpperCase() === 'PUBLISHED'
      );
      const ts = pubEvent?.timestamp || n.publishedAt || n.publishAt || n.createdAt;
      const snippet = String(n.content || '').trim();
      events.push({
        id: `${n.id}:PUBLISHED:${new Date(ts).getTime()}`,
        noticeId: n.id,
        noticeCode: n.noticeCode,
        noticeTitle: n.title,
        noticeContent: snippet.length > 220 ? `${snippet.slice(0, 217)}...` : snippet,
        category: n.category,
        icon: n.icon,
        priority: n.priority,
        effectiveStatus: n.effectiveStatus,
        targetRoles: n.targetRoles,
        action: 'PUBLISHED',
        label: 'Published',
        details: snippet.length > 220 ? `${snippet.slice(0, 217)}...` : snippet,
        actorName: n.author || pubEvent?.actorName || 'Administration',
        actorRole: n.createdBy?.role || pubEvent?.actorRole || 'school-admin',
        timestamp: ts,
      });
      continue;
    }

    for (const ev of n.timeline || []) {
      if (actionFilter !== 'ALL' && String(ev.action || '').toUpperCase() !== actionFilter) {
        continue;
      }
      events.push({
        id: `${n.id}:${ev.action}:${new Date(ev.timestamp).getTime()}`,
        noticeId: n.id,
        noticeCode: n.noticeCode,
        noticeTitle: n.title,
        category: n.category,
        icon: n.icon,
        priority: n.priority,
        effectiveStatus: n.effectiveStatus,
        targetRoles: n.targetRoles,
        ...ev,
      });
    }
  }

  events.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
  const limit = Math.min(200, Math.max(1, parseInt(query.limit || '100', 10) || 100));

  return {
    events: events.slice(0, limit),
    total: events.length,
    fullActivityAccess,
  };
}

async function findNoticeDoc(schoolId, id) {
  if (checkFallback()) {
    const doc = FallbackDb.findById('notices', id);
    if (!doc || !matchesSchool(doc, schoolId)) return null;
    return doc;
  }
  if (!isValidObjectId(id)) return null;
  return Notice.findOne({ _id: id, schoolId });
}

export async function getNoticeById(req, id) {
  const caps = await resolveNoticeCapabilities(req);
  await reconcileDueNoticesForSchool(caps.schoolId);

  const doc = await findNoticeDoc(caps.schoolId, id);
  if (!doc) throw makeError('Notice not found.', 404);

  const eff = resolveEffectiveStatus(doc);
  const owner = isNoticeAuthor(doc, caps.userIds);
  const roleMatch = noticeMatchesRole(doc, caps.role);

  if (!caps.isManager && !owner) {
    if (!['published', 'expired'].includes(eff) || !roleMatch) {
      throw makeError('You do not have permission to view this notice.', 403);
    }
  }

  return serializeNotice(doc, caps, { includeAnalytics: true });
}

export async function createNotice(req) {
  const caps = await resolveNoticeCapabilities(req);
  if (!caps.canCreate) {
    throw makeError('Your role does not have permission to create notices.', 403);
  }

  const body = req.body || {};
  const title = String(body.title || '').trim();
  const content = String(body.content || '').trim();
  if (!title || !content) {
    throw makeError('Notice title and content are required.', 400);
  }

  const category = String(body.category || 'General').trim() || 'General';
  const icon = String(body.icon || '').trim() || CATEGORY_ICONS[category] || '📢';
  const priority = ['low', 'medium', 'high', 'urgent'].includes(
    String(body.priority || 'medium').toLowerCase()
  )
    ? String(body.priority || 'medium').toLowerCase()
    : 'medium';

  const targetRoles = normalizeTargetRoles(body.targetRoles);
  const requestedStatus = String(body.status || '').toLowerCase();
  const requestedScheduleMode = String(body.scheduleMode || 'immediate').toLowerCase();

  const now = new Date();
  let publishAt = parseOptionalDate(body.publishAt, 'publish date/time') || now;
  const expiresAt = parseOptionalDate(body.expiresAt, 'expiry date/time');

  const isScheduled =
    requestedStatus !== 'draft' &&
    (requestedScheduleMode === 'scheduled' || (body.publishAt && publishAt > new Date(now.getTime() + 15_000)));

  if (isScheduled && !caps.canSchedule) {
    throw makeError('Your role does not have permission to schedule future notices.', 403);
  }

  if (isScheduled && publishAt <= now) {
    throw makeError('Scheduled publish date/time must be in the future.', 400);
  }

  if (expiresAt && expiresAt <= publishAt) {
    throw makeError('Expiry date/time must be later than the publish date/time.', 400);
  }

  if (Boolean(body.pinned) && !caps.canPin) {
    throw makeError('Your role does not have permission to pin notices.', 403);
  }

  const status =
    requestedStatus === 'draft'
      ? 'draft'
      : isScheduled
        ? 'scheduled'
        : 'published';

  const actor = {
    userId: caps.userIds[0] || '',
    name: req.user?.name || req.user?.username || 'Administration',
    role: caps.role,
  };

  const notifInput = body.notificationConfig || {};
  const sendNotification =
    body.sendNotification !== undefined
      ? Boolean(body.sendNotification)
      : notifInput.sendNotification !== undefined
        ? Boolean(notifInput.sendNotification)
        : true;

  const channels = {
    inApp: notifInput.channels?.inApp ?? body.channels?.inApp ?? true,
    push: notifInput.channels?.push ?? body.channels?.push ?? true,
    email: notifInput.channels?.email ?? body.channels?.email ?? false,
    sms: notifInput.channels?.sms ?? body.channels?.sms ?? false,
  };

  const timeline = [
    buildTimelineEntry({
      action: 'CREATED',
      label: 'Notice Created',
      details: `Targeted to ${targetRoles.includes('all') ? 'All Roles' : targetRoles.join(', ')}.`,
      actor: req.user,
      timestamp: now,
    }),
  ];

  if (status === 'scheduled') {
    timeline.push(
      buildTimelineEntry({
        action: 'SCHEDULED',
        label: 'Scheduled for Publishing',
        details: `Scheduled to go live on ${publishAt.toLocaleString()}.`,
        actor: req.user,
        timestamp: now,
        meta: { publishAt: publishAt.toISOString(), expiresAt: expiresAt?.toISOString() || null },
      })
    );
  } else if (status === 'published') {
    timeline.push(
      buildTimelineEntry({
        action: 'PUBLISHED',
        label: 'Published Live',
        details: 'Notice published immediately to target notice boards.',
        actor: req.user,
        timestamp: now,
      })
    );
  }

  if (Boolean(body.pinned)) {
    timeline.push(
      buildTimelineEntry({
        action: 'PINNED',
        label: 'Pinned to Top',
        details: 'Highlighted at the top of the Notice Board.',
        actor: req.user,
        timestamp: now,
      })
    );
  }

  const payload = {
    schoolId: caps.schoolId,
    noticeCode: generateNoticeCode(),
    title,
    content,
    category,
    icon,
    priority,
    targetScope: targetRoles.includes('all') ? 'all' : 'roles',
    targetRoles,
    status,
    scheduleMode: isScheduled ? 'scheduled' : 'immediate',
    publishAt,
    publishedAt: status === 'published' ? now : null,
    expiresAt: expiresAt || null,
    author: actor.name,
    createdBy: actor,
    updatedBy: actor,
    pinned: Boolean(body.pinned),
    requiresAcknowledgement: Boolean(body.requiresAcknowledgement),
    active: status === 'published',
    notificationConfig: {
      sendNotification,
      channels,
      notificationSent: false,
      notificationSentAt: null,
      lastDispatch: null,
    },
    readBy: [],
    acknowledgedBy: [],
    timeline,
  };

  let created;
  if (checkFallback()) {
    created = FallbackDb.create('notices', payload);
  } else {
    created = await Notice.create(payload);
  }

  if (status === 'published' && sendNotification) {
    const dispatch = await dispatchNoticeNotification({
      schoolId: caps.schoolId,
      sessionId: created.sessionId || null,
      notice: created,
      eventType: 'published',
      actor: req.user,
    });
    if (!dispatch?.skipped) {
      const notifiedEvent = buildTimelineEntry({
        action: 'NOTIFIED',
        label: 'Notifications Dispatched',
        details: `Alerted ${dispatch.recipientCount} recipient(s) across ${targetRoles.join(', ')}.`,
        actor: req.user,
        timestamp: new Date(),
        meta: dispatch.delivery,
      });
      if (checkFallback()) {
        created = FallbackDb.update('notices', idStr(created), {
          notificationConfig: {
            ...(created.notificationConfig || {}),
            notificationSent: true,
            notificationSentAt: new Date().toISOString(),
            lastDispatch: dispatch.delivery,
          },
          timeline: [...(created.timeline || []), notifiedEvent],
        });
      } else {
        created = await Notice.findByIdAndUpdate(
          created._id,
          {
            $set: {
              'notificationConfig.notificationSent': true,
              'notificationConfig.notificationSentAt': new Date(),
              'notificationConfig.lastDispatch': dispatch.delivery,
            },
            $push: { timeline: notifiedEvent },
          },
          { new: true }
        );
      }
    }
  }

  await logActivity({
    schoolId: caps.schoolId,
    userId: caps.userIds[0],
    action: status === 'scheduled' ? 'SCHEDULE' : 'CREATE',
    module: 'notices',
    recordId: idStr(created),
    details: `${status === 'scheduled' ? 'Scheduled' : status === 'draft' ? 'Saved draft' : 'Published'} notice "${title}" for ${targetRoles.join(', ')}`,
    ipAddress: req.ip,
    userAgent: req.headers?.['user-agent'],
  });

  return serializeNotice(created, caps, { includeAnalytics: true });
}

function assertNoticeManageAccess(doc, caps, actionNeeded = 'edit') {
  const isOwner = isNoticeAuthor(doc, caps.userIds);
  if (actionNeeded === 'delete') {
    if (!caps.canDelete) throw makeError('Your role does not have permission to delete notices.', 403);
  } else if (actionNeeded === 'pin') {
    if (!caps.canPin) throw makeError('Your role does not have permission to pin notices.', 403);
  } else {
    if (!caps.canEdit && !caps.canCreate) {
      throw makeError('Your role does not have permission to update notices.', 403);
    }
  }
  if (!caps.isManager && !isOwner) {
    throw makeError('You can only manage notices created by you.', 403);
  }
}

export async function updateNotice(req, id) {
  const caps = await resolveNoticeCapabilities(req);
  const doc = await findNoticeDoc(caps.schoolId, id);
  if (!doc) throw makeError('Notice not found.', 404);
  assertNoticeManageAccess(doc, caps, 'edit');

  const body = req.body || {};
  const plain = doc.toObject ? doc.toObject() : { ...doc };
  const now = new Date();
  const changes = {};
  const timelineEvents = [];

  if (body.title !== undefined) {
    const t = String(body.title).trim();
    if (!t) throw makeError('Notice title cannot be empty.', 400);
    if (t !== plain.title) changes.title = t;
  }
  if (body.content !== undefined) {
    const c = String(body.content).trim();
    if (!c) throw makeError('Notice content cannot be empty.', 400);
    if (c !== plain.content) changes.content = c;
  }
  if (body.category !== undefined) {
    const cat = String(body.category || 'General').trim() || 'General';
    changes.category = cat;
    if (body.icon === undefined && !plain.icon) {
      changes.icon = CATEGORY_ICONS[cat] || '📢';
    }
  }
  if (body.icon !== undefined) {
    changes.icon = String(body.icon || '').trim() || CATEGORY_ICONS[changes.category || plain.category] || '📢';
  }
  if (body.priority !== undefined) {
    const p = String(body.priority).toLowerCase();
    if (['low', 'medium', 'high', 'urgent'].includes(p)) {
      changes.priority = p;
    }
  }
  if (body.targetRoles !== undefined) {
    const roles = normalizeTargetRoles(body.targetRoles);
    changes.targetRoles = roles;
    changes.targetScope = roles.includes('all') ? 'all' : 'roles';
  }
  if (body.requiresAcknowledgement !== undefined) {
    changes.requiresAcknowledgement = Boolean(body.requiresAcknowledgement);
  }
  if (body.pinned !== undefined && Boolean(body.pinned) !== Boolean(plain.pinned)) {
    if (!caps.canPin) throw makeError('Your role does not have permission to pin notices.', 403);
    changes.pinned = Boolean(body.pinned);
    timelineEvents.push(
      buildTimelineEntry({
        action: changes.pinned ? 'PINNED' : 'UNPINNED',
        label: changes.pinned ? 'Pinned to Top' : 'Unpinned',
        details: changes.pinned ? 'Notice pinned to top of board.' : 'Notice unpinned.',
        actor: req.user,
        timestamp: now,
      })
    );
  }

  let nextPublishAt =
    body.publishAt !== undefined
      ? parseOptionalDate(body.publishAt, 'publish date/time') || now
      : plain.publishAt
        ? new Date(plain.publishAt)
        : now;

  let nextExpiresAt =
    body.expiresAt !== undefined
      ? parseOptionalDate(body.expiresAt, 'expiry date/time')
      : plain.expiresAt
        ? new Date(plain.expiresAt)
        : null;

  const requestedStatus = body.status ? String(body.status).toLowerCase() : null;
  const requestedScheduleMode = body.scheduleMode ? String(body.scheduleMode).toLowerCase() : null;

  if (requestedScheduleMode === 'scheduled' || (requestedStatus === 'scheduled')) {
    if (!caps.canSchedule) throw makeError('Your role does not have permission to schedule notices.', 403);
    if (nextPublishAt <= now) {
      throw makeError('Scheduled publish date/time must be in the future.', 400);
    }
    changes.status = 'scheduled';
    changes.scheduleMode = 'scheduled';
    changes.publishAt = nextPublishAt;
    changes.active = false;
    timelineEvents.push(
      buildTimelineEntry({
        action: 'RESCHEDULED',
        label: 'Notice Scheduled / Rescheduled',
        details: `Scheduled for ${nextPublishAt.toLocaleString()}.`,
        actor: req.user,
        timestamp: now,
      })
    );
  } else if (requestedStatus === 'published' || requestedScheduleMode === 'immediate') {
    changes.status = 'published';
    changes.scheduleMode = 'immediate';
    changes.publishAt = now;
    changes.publishedAt = plain.publishedAt || now;
    changes.active = true;
    if (plain.status !== 'published') {
      timelineEvents.push(
        buildTimelineEntry({
          action: 'PUBLISHED',
          label: 'Published Live',
          details: 'Notice published live to target roles.',
          actor: req.user,
          timestamp: now,
        })
      );
    }
  } else if (requestedStatus === 'draft') {
    changes.status = 'draft';
    changes.active = false;
  } else if (requestedStatus === 'archived') {
    changes.status = 'archived';
    changes.active = false;
    changes.archivedAt = now;
    timelineEvents.push(
      buildTimelineEntry({
        action: 'ARCHIVED',
        label: 'Archived to History',
        details: 'Notice moved to archive history.',
        actor: req.user,
        timestamp: now,
      })
    );
  }

  if (body.expiresAt !== undefined) {
    if (nextExpiresAt && nextExpiresAt <= nextPublishAt) {
      throw makeError('Expiry date/time must be later than publish date/time.', 400);
    }
    changes.expiresAt = nextExpiresAt;
  }

  if (body.notificationConfig || body.sendNotification !== undefined || body.channels) {
    const prevNotif = plain.notificationConfig || {};
    changes.notificationConfig = {
      ...prevNotif,
      sendNotification:
        body.sendNotification !== undefined
          ? Boolean(body.sendNotification)
          : body.notificationConfig?.sendNotification ?? prevNotif.sendNotification ?? true,
      channels: {
        ...(prevNotif.channels || {}),
        ...(body.notificationConfig?.channels || {}),
        ...(body.channels || {}),
      },
    };
  }

  changes.updatedBy = {
    userId: caps.userIds[0] || '',
    name: req.user?.name || req.user?.username || 'Administration',
    role: caps.role,
  };

  if (timelineEvents.length === 0) {
    timelineEvents.push(
      buildTimelineEntry({
        action: 'UPDATED',
        label: 'Notice Updated',
        details: 'Updated notice details, audience, or validity settings.',
        actor: req.user,
        timestamp: now,
      })
    );
  }

  let updated;
  if (checkFallback()) {
    updated = FallbackDb.update('notices', idStr(plain), {
      ...changes,
      timeline: [...(plain.timeline || []), ...timelineEvents],
    });
  } else {
    updated = await Notice.findOneAndUpdate(
      { _id: plain._id, schoolId: caps.schoolId },
      {
        $set: changes,
        $push: { timeline: { $each: timelineEvents } },
      },
      { new: true }
    );
  }

  const finalStatus = resolveEffectiveStatus(updated);
  const becameLive = plain.status !== 'published' && finalStatus === 'published';
  const shouldNotify =
    (becameLive && updated.notificationConfig?.sendNotification !== false) ||
    (body.notifyOnUpdate === true && finalStatus === 'published');

  if (shouldNotify) {
    const dispatch = await dispatchNoticeNotification({
      schoolId: caps.schoolId,
      sessionId: updated.sessionId || null,
      notice: updated,
      eventType: becameLive ? 'published' : 'updated',
      actor: req.user,
      force: Boolean(body.notifyOnUpdate),
    });
    if (!dispatch?.skipped) {
      const ev = buildTimelineEntry({
        action: 'NOTIFIED',
        label: becameLive ? 'Notifications Dispatched' : 'Update Alert Dispatched',
        details: `Alerted ${dispatch.recipientCount} recipient(s).`,
        actor: req.user,
        timestamp: new Date(),
        meta: dispatch.delivery,
      });
      if (checkFallback()) {
        updated = FallbackDb.update('notices', idStr(updated), {
          notificationConfig: {
            ...(updated.notificationConfig || {}),
            notificationSent: true,
            notificationSentAt: new Date().toISOString(),
            lastDispatch: dispatch.delivery,
          },
          timeline: [...(updated.timeline || []), ev],
        });
      } else {
        updated = await Notice.findByIdAndUpdate(
          updated._id,
          {
            $set: {
              'notificationConfig.notificationSent': true,
              'notificationConfig.notificationSentAt': new Date(),
              'notificationConfig.lastDispatch': dispatch.delivery,
            },
            $push: { timeline: ev },
          },
          { new: true }
        );
      }
    }
  }

  await logActivity({
    schoolId: caps.schoolId,
    userId: caps.userIds[0],
    action: 'UPDATE',
    module: 'notices',
    recordId: idStr(updated),
    details: `Updated notice "${updated.title}"`,
    ipAddress: req.ip,
    userAgent: req.headers?.['user-agent'],
  });

  return serializeNotice(updated, caps, { includeAnalytics: true });
}

export async function togglePinNotice(req, id) {
  const caps = await resolveNoticeCapabilities(req);
  const doc = await findNoticeDoc(caps.schoolId, id);
  if (!doc) throw makeError('Notice not found.', 404);
  assertNoticeManageAccess(doc, caps, 'pin');

  const nextPinned = !doc.pinned;
  const ev = buildTimelineEntry({
    action: nextPinned ? 'PINNED' : 'UNPINNED',
    label: nextPinned ? 'Pinned to Top' : 'Unpinned',
    details: nextPinned ? 'Highlighted at the top of Notice Board.' : 'Removed pin highlight.',
    actor: req.user,
    timestamp: new Date(),
  });

  let updated;
  if (checkFallback()) {
    updated = FallbackDb.update('notices', idStr(doc), {
      pinned: nextPinned,
      timeline: [...(doc.timeline || []), ev],
    });
  } else {
    updated = await Notice.findOneAndUpdate(
      { _id: doc._id, schoolId: caps.schoolId },
      { $set: { pinned: nextPinned }, $push: { timeline: ev } },
      { new: true }
    );
  }
  return serializeNotice(updated, caps, { includeAnalytics: true });
}

export async function archiveNotice(req, id) {
  const caps = await resolveNoticeCapabilities(req);
  const doc = await findNoticeDoc(caps.schoolId, id);
  if (!doc) throw makeError('Notice not found.', 404);
  assertNoticeManageAccess(doc, caps, 'edit');

  const now = new Date();
  const ev = buildTimelineEntry({
    action: 'ARCHIVED',
    label: 'Archived to History',
    details: 'Moved out of active board into notice history.',
    actor: req.user,
    timestamp: now,
  });

  let updated;
  if (checkFallback()) {
    updated = FallbackDb.update('notices', idStr(doc), {
      status: 'archived',
      active: false,
      archivedAt: now.toISOString(),
      pinned: false,
      timeline: [...(doc.timeline || []), ev],
    });
  } else {
    updated = await Notice.findOneAndUpdate(
      { _id: doc._id, schoolId: caps.schoolId },
      {
        $set: { status: 'archived', active: false, archivedAt: now, pinned: false },
        $push: { timeline: ev },
      },
      { new: true }
    );
  }

  await logActivity({
    schoolId: caps.schoolId,
    userId: caps.userIds[0],
    action: 'ARCHIVE',
    module: 'notices',
    recordId: idStr(doc),
    details: `Archived notice "${doc.title}"`,
    ipAddress: req.ip,
    userAgent: req.headers?.['user-agent'],
  });

  return serializeNotice(updated, caps, { includeAnalytics: true });
}

export async function restoreNotice(req, id) {
  const caps = await resolveNoticeCapabilities(req);
  const doc = await findNoticeDoc(caps.schoolId, id);
  if (!doc) throw makeError('Notice not found.', 404);
  assertNoticeManageAccess(doc, caps, 'edit');

  const now = new Date();
  const clearExpired = doc.expiresAt && new Date(doc.expiresAt) <= now;
  const ev = buildTimelineEntry({
    action: 'RESTORED',
    label: 'Restored & Republished',
    details: clearExpired
      ? 'Restored from history and cleared past expiry date.'
      : 'Restored from history to active Notice Board.',
    actor: req.user,
    timestamp: now,
  });

  const setFields = {
    status: 'published',
    active: true,
    archivedAt: null,
    expiredAt: null,
    publishedAt: doc.publishedAt || now,
    ...(clearExpired ? { expiresAt: null } : {}),
  };

  let updated;
  if (checkFallback()) {
    updated = FallbackDb.update('notices', idStr(doc), {
      ...setFields,
      timeline: [...(doc.timeline || []), ev],
    });
  } else {
    updated = await Notice.findOneAndUpdate(
      { _id: doc._id, schoolId: caps.schoolId },
      { $set: setFields, $push: { timeline: ev } },
      { new: true }
    );
  }

  return serializeNotice(updated, caps, { includeAnalytics: true });
}

export async function publishNoticeNow(req, id) {
  req.body = { ...(req.body || {}), status: 'published', scheduleMode: 'immediate' };
  return updateNotice(req, id);
}

export async function resendNoticeNotification(req, id) {
  const caps = await resolveNoticeCapabilities(req);
  const doc = await findNoticeDoc(caps.schoolId, id);
  if (!doc) throw makeError('Notice not found.', 404);
  assertNoticeManageAccess(doc, caps, 'edit');

  if (resolveEffectiveStatus(doc) !== 'published') {
    throw makeError('Only live published notices can send notification alerts.', 400);
  }

  const dispatch = await dispatchNoticeNotification({
    schoolId: caps.schoolId,
    sessionId: doc.sessionId || null,
    notice: doc,
    eventType: 'published',
    actor: req.user,
    channelsOverride: req.body?.channels || null,
    force: true,
  });

  if (dispatch?.skipped) {
    throw makeError(dispatch.reason || 'Unable to dispatch notification.', 400);
  }

  const ev = buildTimelineEntry({
    action: 'NOTIFIED',
    label: 'Notification Alert Sent',
    details: `Dispatched reminder alert to ${dispatch.recipientCount} recipient(s).`,
    actor: req.user,
    timestamp: new Date(),
    meta: dispatch.delivery,
  });

  let updated;
  if (checkFallback()) {
    updated = FallbackDb.update('notices', idStr(doc), {
      notificationConfig: {
        ...(doc.notificationConfig || {}),
        notificationSent: true,
        notificationSentAt: new Date().toISOString(),
        lastDispatch: dispatch.delivery,
      },
      timeline: [...(doc.timeline || []), ev],
    });
  } else {
    updated = await Notice.findOneAndUpdate(
      { _id: doc._id, schoolId: caps.schoolId },
      {
        $set: {
          'notificationConfig.notificationSent': true,
          'notificationConfig.notificationSentAt': new Date(),
          'notificationConfig.lastDispatch': dispatch.delivery,
        },
        $push: { timeline: ev },
      },
      { new: true }
    );
  }

  return {
    notice: serializeNotice(updated, caps, { includeAnalytics: true }),
    delivery: dispatch,
  };
}

export async function markNoticeRead(req, id) {
  const caps = await resolveNoticeCapabilities(req);
  const doc = await findNoticeDoc(caps.schoolId, id);
  if (!doc) throw makeError('Notice not found.', 404);

  const primaryUserId = caps.userIds[0];
  if (!primaryUserId) return serializeNotice(doc, caps);

  const readBy = Array.isArray(doc.readBy) ? [...doc.readBy] : [];
  if (!readBy.some((r) => caps.userIds.includes(String(r.userId)))) {
    const entry = {
      userId: primaryUserId,
      userName: req.user?.name || req.user?.username || 'User',
      userRole: caps.role,
      readAt: new Date(),
    };
    if (checkFallback()) {
      const updated = FallbackDb.update('notices', idStr(doc), {
        readBy: [...readBy, { ...entry, readAt: entry.readAt.toISOString() }],
      });
      return serializeNotice(updated, caps, { includeAnalytics: true });
    }
    const updated = await Notice.findOneAndUpdate(
      { _id: doc._id, schoolId: caps.schoolId },
      { $push: { readBy: entry } },
      { new: true }
    );
    return serializeNotice(updated, caps, { includeAnalytics: true });
  }
  return serializeNotice(doc, caps, { includeAnalytics: true });
}

export async function acknowledgeNotice(req, id) {
  const caps = await resolveNoticeCapabilities(req);
  const doc = await findNoticeDoc(caps.schoolId, id);
  if (!doc) throw makeError('Notice not found.', 404);

  const primaryUserId = caps.userIds[0];
  if (!primaryUserId) return serializeNotice(doc, caps);

  const now = new Date();
  const readBy = Array.isArray(doc.readBy) ? [...doc.readBy] : [];
  const acknowledgedBy = Array.isArray(doc.acknowledgedBy) ? [...doc.acknowledgedBy] : [];

  const needRead = !readBy.some((r) => caps.userIds.includes(String(r.userId)));
  const needAck = !acknowledgedBy.some((r) => caps.userIds.includes(String(r.userId)));

  const userMeta = {
    userId: primaryUserId,
    userName: req.user?.name || req.user?.username || 'User',
    userRole: caps.role,
  };

  if (checkFallback()) {
    const updated = FallbackDb.update('notices', idStr(doc), {
      readBy: needRead ? [...readBy, { ...userMeta, readAt: now.toISOString() }] : readBy,
      acknowledgedBy: needAck
        ? [...acknowledgedBy, { ...userMeta, acknowledgedAt: now.toISOString() }]
        : acknowledgedBy,
    });
    return serializeNotice(updated, caps, { includeAnalytics: true });
  }

  const pushOps = {};
  if (needRead) pushOps.readBy = { ...userMeta, readAt: now };
  if (needAck) pushOps.acknowledgedBy = { ...userMeta, acknowledgedAt: now };

  if (Object.keys(pushOps).length > 0) {
    const updated = await Notice.findOneAndUpdate(
      { _id: doc._id, schoolId: caps.schoolId },
      { $push: pushOps },
      { new: true }
    );
    return serializeNotice(updated, caps, { includeAnalytics: true });
  }
  return serializeNotice(doc, caps, { includeAnalytics: true });
}

export async function deleteNotice(req, id) {
  const caps = await resolveNoticeCapabilities(req);
  const doc = await findNoticeDoc(caps.schoolId, id);
  if (!doc) throw makeError('Notice not found.', 404);
  assertNoticeManageAccess(doc, caps, 'delete');

  if (checkFallback()) {
    FallbackDb.delete('notices', idStr(doc));
  } else {
    await Notice.deleteOne({ _id: doc._id, schoolId: caps.schoolId });
  }

  await logActivity({
    schoolId: caps.schoolId,
    userId: caps.userIds[0],
    action: 'DELETE',
    module: 'notices',
    recordId: idStr(doc),
    details: `Deleted notice "${doc.title}"`,
    ipAddress: req.ip,
    userAgent: req.headers?.['user-agent'],
  });

  return { deleted: true, id: idStr(doc) };
}
