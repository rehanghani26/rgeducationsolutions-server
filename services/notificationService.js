import { getTenantNotificationSettings } from './notifications/tenantSettings.js';
export { getTenantNotificationSettings };
import { checkFallback } from '../config/db.js';
import Notification from '../models/Notification.js';
import NotificationEndpoint from '../models/NotificationEndpoint.js';
import NotificationPreference from '../models/NotificationPreference.js';
import School from '../models/School.js';
import Setting from '../models/Setting.js';
import { FallbackDb } from './dbFallback.js';
import { isEmailConfigured, sendNotificationEmail } from './emailService.js';
import { loadVerifiedEmailSet } from './emailVerificationService.js';
import { activeEmailTemplate, typeForEvent } from './notifications/emailTypes.js';
import {
  getSnsStatus,
  normalizePhoneNumber,
  publishToEndpoint,
  registerPlatformEndpoint,
  sendSms,
} from './snsService.js';
import { emitSseNotification } from './sseHub.js';
import { getWebPushStatus, sendWebPush } from './webPushService.js';
import { getModuleMeta } from './notifications/moduleEvents.js';
import tenantContext from '../utils/tenantContext.js';
import { isValidObjectId } from '../utils/commonUtil.js';

// File: notificationService.js
// Modular multi-channel notification orchestrator (In-App + SSE, AWS SES Email,
// Browser Web Push VAPID, and AWS SNS SMS / Mobile Push Endpoints).

const idStr = (val) => String(val?._id || val?.id || val || '').trim();

export const normalizeRoleName = (role) => {
  const clean = String(role || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-');
  if (clean === 'superadmin') return 'super-admin';
  if (clean === 'admin') return 'school-admin';
  return clean;
};

// Resolves all candidate IDs for a request user (handles both User._id and Student/Teacher profileId).
export function resolveUserIdentityIds(reqUser) {
  const ids = new Set();
  for (const raw of [
    reqUser?._id,
    reqUser?.id,
    reqUser?.userId,
    reqUser?.profileId,
    reqUser?.studentId,
  ]) {
    const str = idStr(raw);
    if (str) ids.add(str);
  }
  return Array.from(ids);
}

// Returns aggregated channel health/capabilities for Settings & Push registration.
export async function getNotificationChannelConfig(schoolId) {
  const settings = await getTenantNotificationSettings(schoolId);
  const sns = getSnsStatus(settings);
  const webPush = await getWebPushStatus();
  const emailReady = isEmailConfigured();

  return {
    schoolId: settings.schoolId,
    vapidPublicKey: webPush.publicKey,
    channels: {
      inApp: {
        enabled: settings.enableInAppNotifications,
        ready: true,
      },
      email: {
        enabled: settings.enableEmailAlerts,
        ready: emailReady,
        provider: 'AWS SES SMTP',
      },
      browserPush: {
        enabled: settings.enablePushNotifications && settings.enableBrowserPush,
        ready: webPush.ready,
        provider: 'Web Push (VAPID)',
        keySource: webPush.source,
      },
      snsSms: {
        enabled: settings.enableSmsAlerts,
        ready: sns.smsReady,
        region: sns.region,
        senderId: settings.snsSmsSenderId,
        smsType: settings.snsSmsType,
        provider: 'AWS SNS SMS',
      },
      snsMobilePush: {
        enabled: settings.enablePushNotifications,
        ready: sns.mobilePushReady,
        region: sns.region,
        hasAndroidPlatformArn: sns.hasAndroidPlatformArn,
        hasIosPlatformArn: sns.hasIosPlatformArn,
        provider: 'AWS SNS Mobile Push',
      },
    },
  };
}

// Fetches or creates per-user preferences.
export async function getUserNotificationPreference(schoolId, userId) {
  const cleanUser = idStr(userId);
  const cleanSchool = String(schoolId || tenantContext.getSchoolId() || '')
    .trim()
    .toUpperCase();
  if (!cleanUser) {
    return {
      channels: { inApp: true, email: true, sms: true, push: true },
      mutedModules: [],
      moduleChannels: {},
    };
  }

  let pref = null;
  if (checkFallback()) {
    pref = (FallbackDb.find('notificationPreferences') || []).find(
      (p) =>
        String(p.userId) === cleanUser &&
        (!cleanSchool || String(p.schoolId || '').toUpperCase() === cleanSchool)
    );
  } else {
    pref = await NotificationPreference.findOne({ schoolId: cleanSchool, userId: cleanUser })
      .setOptions({ skipTenantFilter: true })
      .lean()
      .catch(() => null);
  }

  return (
    pref || {
      userId: cleanUser,
      schoolId: cleanSchool,
      channels: { inApp: true, email: true, sms: true, push: true },
      mutedModules: [],
      moduleChannels: {},
    }
  );
}

export async function saveUserNotificationPreference(schoolId, userId, updates = {}) {
  const cleanUser = idStr(userId);
  const cleanSchool = String(schoolId || tenantContext.getSchoolId() || '')
    .trim()
    .toUpperCase();

  const existing = await getUserNotificationPreference(cleanSchool, cleanUser);
  const nextData = {
    schoolId: cleanSchool,
    userId: cleanUser,
    channels: {
      inApp: updates?.channels?.inApp ?? existing.channels?.inApp ?? true,
      email: updates?.channels?.email ?? existing.channels?.email ?? true,
      sms: updates?.channels?.sms ?? existing.channels?.sms ?? true,
      push: updates?.channels?.push ?? existing.channels?.push ?? true,
    },
    mutedModules: Array.isArray(updates?.mutedModules)
      ? updates.mutedModules.map((m) => String(m).trim().toLowerCase()).filter(Boolean)
      : existing.mutedModules || [],
    moduleChannels:
      updates?.moduleChannels && typeof updates.moduleChannels === 'object'
        ? updates.moduleChannels
        : existing.moduleChannels || {},
  };

  if (checkFallback()) {
    const existingRow = (FallbackDb.find('notificationPreferences') || []).find(
      (p) =>
        String(p.userId) === cleanUser &&
        (!cleanSchool || String(p.schoolId || '').toUpperCase() === cleanSchool)
    );
    if (existingRow) {
      return FallbackDb.update('notificationPreferences', idStr(existingRow), nextData);
    }
    return FallbackDb.create('notificationPreferences', nextData);
  }

  return NotificationPreference.findOneAndUpdate(
    { schoolId: cleanSchool, userId: cleanUser },
    { $set: nextData },
    { new: true, upsert: true }
  )
    .setOptions({ skipTenantFilter: true })
    .lean();
}

// Registers a Browser Web Push subscription or an AWS SNS Mobile device token.
export async function registerNotificationEndpoint({
  schoolId,
  userIds = [],
  primaryUserId,
  userRole = '',
  channel = 'web_push',
  platform = 'web',
  subscription = null,
  deviceToken = '',
  platformApplicationArn = '',
  deviceLabel = '',
  userAgent = '',
}) {
  const cleanSchool = String(schoolId || tenantContext.getSchoolId() || '')
    .trim()
    .toUpperCase();
  const ownerId = idStr(primaryUserId || userIds[0]);
  if (!ownerId) throw new Error('Authenticated user ID is required.');

  const settings = await getTenantNotificationSettings(cleanSchool);

  if (channel === 'web_push') {
    const endpoint = String(subscription?.endpoint || '').trim();
    const p256dh = String(subscription?.keys?.p256dh || '').trim();
    const auth = String(subscription?.keys?.auth || '').trim();
    if (!endpoint || !p256dh || !auth) {
      throw new Error('Valid browser push subscription (endpoint, p256dh, auth) is required.');
    }

    const docData = {
      schoolId: cleanSchool,
      userId: ownerId,
      userRole: normalizeRoleName(userRole),
      channel: 'web_push',
      platform: 'web',
      endpoint,
      keys: { p256dh, auth },
      deviceLabel: String(deviceLabel || '').trim() || 'Web Browser',
      userAgent: String(userAgent || '').slice(0, 300),
      isActive: true,
      lastUsedAt: new Date(),
      lastError: '',
    };

    if (checkFallback()) {
      const existing = (FallbackDb.find('notificationEndpoints') || []).find(
        (ep) => ep.endpoint === endpoint && String(ep.schoolId || '').toUpperCase() === cleanSchool
      );
      if (existing) {
        return FallbackDb.update('notificationEndpoints', idStr(existing), docData);
      }
      return FallbackDb.create('notificationEndpoints', docData);
    }

    return NotificationEndpoint.findOneAndUpdate(
      { schoolId: cleanSchool, endpoint },
      { $set: docData },
      { new: true, upsert: true }
    )
      .setOptions({ skipTenantFilter: true })
      .lean();
  }

  if (channel === 'sns_mobile') {
    const token = String(deviceToken || '').trim();
    if (!token) throw new Error('Device push token is required.');

    const resolvedArn =
      String(platformApplicationArn || '').trim() ||
      (platform === 'ios'
        ? settings.snsPlatformApplicationArnIos || settings.snsPlatformApplicationArn
        : settings.snsPlatformApplicationArn);

    let snsEndpointArn = '';
    if (resolvedArn) {
      const reg = await registerPlatformEndpoint({
        token,
        platformApplicationArn: resolvedArn,
        customUserData: JSON.stringify({ schoolId: cleanSchool, userId: ownerId, platform }),
      });
      snsEndpointArn = reg.endpointArn;
    }

    const docData = {
      schoolId: cleanSchool,
      userId: ownerId,
      userRole: normalizeRoleName(userRole),
      channel: 'sns_mobile',
      platform: platform === 'ios' ? 'ios' : 'android',
      deviceToken: token,
      snsPlatformApplicationArn: resolvedArn,
      snsEndpointArn,
      deviceLabel: String(deviceLabel || '').trim() || `${platform} device`,
      userAgent: String(userAgent || '').slice(0, 300),
      isActive: true,
      lastUsedAt: new Date(),
      lastError: '',
    };

    if (checkFallback()) {
      const existing = (FallbackDb.find('notificationEndpoints') || []).find(
        (ep) =>
          ep.deviceToken === token && String(ep.schoolId || '').toUpperCase() === cleanSchool
      );
      if (existing) {
        return FallbackDb.update('notificationEndpoints', idStr(existing), docData);
      }
      return FallbackDb.create('notificationEndpoints', docData);
    }

    return NotificationEndpoint.findOneAndUpdate(
      { schoolId: cleanSchool, deviceToken: token },
      { $set: docData },
      { new: true, upsert: true }
    )
      .setOptions({ skipTenantFilter: true })
      .lean();
  }

  throw new Error(`Unsupported push channel '${channel}'.`);
}

export async function unregisterNotificationEndpoint({
  schoolId,
  userIds = [],
  endpoint = '',
  deviceToken = '',
}) {
  const cleanSchool = String(schoolId || tenantContext.getSchoolId() || '')
    .trim()
    .toUpperCase();
  const idSet = new Set(userIds.map(String));

  if (checkFallback()) {
    const rows = FallbackDb.find('notificationEndpoints') || [];
    let updated = 0;
    for (const row of rows) {
      if (String(row.schoolId || '').toUpperCase() !== cleanSchool) continue;
      if (idSet.size && !idSet.has(String(row.userId))) continue;
      if (
        (endpoint && row.endpoint === endpoint) ||
        (deviceToken && row.deviceToken === deviceToken) ||
        (!endpoint && !deviceToken)
      ) {
        FallbackDb.update('notificationEndpoints', idStr(row), { isActive: false });
        updated += 1;
      }
    }
    return { deactivated: updated };
  }

  const filter = {
    schoolId: cleanSchool,
    ...(idSet.size ? { userId: { $in: Array.from(idSet) } } : {}),
    ...(endpoint ? { endpoint } : {}),
    ...(deviceToken ? { deviceToken } : {}),
  };

  const res = await NotificationEndpoint.updateMany(filter, { $set: { isActive: false } }).setOptions({
    skipTenantFilter: true,
  });
  return { deactivated: res.modifiedCount || 0 };
}

function isNotificationVisibleToUser(item, userIds, normalizedRole) {
  const dismissed = new Set((item.dismissedBy || []).map(String));
  if (userIds.some((uid) => dismissed.has(uid))) return false;

  const targetIds = (item.recipientUserIds || []).map(String).filter(Boolean);
  const roleVis = (item.roleVisibility || []).map(normalizeRoleName).filter(Boolean);
  const mode = item.targetMode || (targetIds.length ? 'users' : 'roles');

  if (mode === 'broadcast') return true;

  if (targetIds.length > 0 && userIds.some((uid) => targetIds.includes(uid))) {
    return true;
  }

  if (mode === 'users') {
    return false;
  }

  // Role-targeted or legacy notification
  if (roleVis.length === 0) return true;
  if (roleVis.includes('all') || roleVis.includes(normalizedRole)) return true;

  return false;
}

export function serializeNotificationForUser(item, userIds = []) {
  const plain = item?.toObject ? item.toObject() : { ...(item || {}) };
  const idSet = new Set(userIds.map(String));
  const readBy = Array.isArray(plain.readBy) ? plain.readBy : [];
  const readReceipt = readBy.find((r) => idSet.has(String(r.userId)));

  return {
    ...plain,
    _id: plain._id || plain.id,
    id: idStr(plain),
    isRead: Boolean(readReceipt),
    readAt: readReceipt?.readAt || null,
  };
}

// Lists notifications visible to the authenticated user with unread count and pagination.
export async function listUserNotifications(req, query = {}) {
  const schoolId = String(req.schoolId || req.user?.schoolId || '')
    .trim()
    .toUpperCase();
  const userIds = resolveUserIdentityIds(req.user);
  const normalizedRole = normalizeRoleName(req.user?.role);

  const page = Math.max(1, parseInt(query.page || '1', 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit || '20', 10) || 20));
  const moduleFilter = String(query.module || 'all').trim().toLowerCase();
  const statusFilter = String(query.status || 'all').trim().toLowerCase();
  const search = String(query.search || '').trim().toLowerCase();

  let rawList = [];
  if (checkFallback()) {
    rawList = (FallbackDb.find('notifications') || []).filter(
      (n) => !schoolId || String(n.schoolId || schoolId).toUpperCase() === schoolId
    );
  } else {
    const mongoFilter = {
      ...(schoolId ? { schoolId } : {}),
      dismissedBy: { $nin: userIds },
      $or: [
        { recipientUserIds: { $in: userIds } },
        { targetMode: 'broadcast' },
        {
          targetMode: { $ne: 'users' },
          $or: [
            { roleVisibility: { $size: 0 } },
            { roleVisibility: { $exists: false } },
            { roleVisibility: normalizedRole },
            { roleVisibility: 'all' },
          ],
        },
      ],
    };
    rawList = await Notification.find(mongoFilter)
      .sort({ date: -1, createdAt: -1 })
      .limit(400)
      .lean();
  }

  const visible = rawList
    .filter((item) => isNotificationVisibleToUser(item, userIds, normalizedRole))
    .map((item) => serializeNotificationForUser(item, userIds))
    .sort((a, b) => new Date(b.date || b.createdAt) - new Date(a.date || a.createdAt));

  const unreadCount = visible.reduce((acc, item) => acc + (item.isRead ? 0 : 1), 0);

  let filtered = visible;
  if (moduleFilter && moduleFilter !== 'all') {
    filtered = filtered.filter(
      (item) =>
        String(item.module || 'general').toLowerCase() === moduleFilter ||
        String(item.type || '').toLowerCase() === moduleFilter
    );
  }
  if (statusFilter === 'unread') {
    filtered = filtered.filter((item) => !item.isRead);
  } else if (statusFilter === 'read') {
    filtered = filtered.filter((item) => item.isRead);
  }
  if (search) {
    filtered = filtered.filter(
      (item) =>
        String(item.title || '').toLowerCase().includes(search) ||
        String(item.message || '').toLowerCase().includes(search) ||
        String(item.module || '').toLowerCase().includes(search)
    );
  }

  const total = filtered.length;
  const pages = Math.max(1, Math.ceil(total / limit));
  const start = (page - 1) * limit;
  const items = filtered.slice(start, start + limit);

  return {
    notifications: items,
    unreadCount,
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

export async function getUserUnreadCount(req) {
  const result = await listUserNotifications(req, { page: 1, limit: 1 });
  return result.unreadCount;
}

export async function markNotificationRead(req, notificationId) {
  const schoolId = String(req.schoolId || req.user?.schoolId || '')
    .trim()
    .toUpperCase();
  const userIds = resolveUserIdentityIds(req.user);
  const primaryUserId = userIds[0];
  const normalizedRole = normalizeRoleName(req.user?.role);
  if (!primaryUserId) return null;

  if (checkFallback()) {
    const item = FallbackDb.findById('notifications', notificationId);
    if (!item || !isNotificationVisibleToUser(item, userIds, normalizedRole)) return null;
    const readBy = Array.isArray(item.readBy) ? [...item.readBy] : [];
    if (!readBy.some((r) => userIds.includes(String(r.userId)))) {
      readBy.push({ userId: primaryUserId, readAt: new Date().toISOString() });
      const updated = FallbackDb.update('notifications', idStr(item), { readBy });
      return serializeNotificationForUser(updated, userIds);
    }
    return serializeNotificationForUser(item, userIds);
  }

  if (!isValidObjectId(notificationId)) return null;
  const item = await Notification.findOne({ _id: notificationId, ...(schoolId ? { schoolId } : {}) });
  if (!item || !isNotificationVisibleToUser(item, userIds, normalizedRole)) return null;

  if (!item.readBy.some((r) => userIds.includes(String(r.userId)))) {
    item.readBy.push({ userId: primaryUserId, readAt: new Date() });
    await item.save();
  }
  return serializeNotificationForUser(item, userIds);
}

export async function markAllNotificationsRead(req) {
  const schoolId = String(req.schoolId || req.user?.schoolId || '')
    .trim()
    .toUpperCase();
  const userIds = resolveUserIdentityIds(req.user);
  const primaryUserId = userIds[0];
  const normalizedRole = normalizeRoleName(req.user?.role);
  if (!primaryUserId) return { updated: 0 };

  const now = new Date();
  if (checkFallback()) {
    const rows = (FallbackDb.find('notifications') || []).filter(
      (n) => !schoolId || String(n.schoolId || schoolId).toUpperCase() === schoolId
    );
    let updated = 0;
    for (const item of rows) {
      if (!isNotificationVisibleToUser(item, userIds, normalizedRole)) continue;
      const readBy = Array.isArray(item.readBy) ? [...item.readBy] : [];
      if (!readBy.some((r) => userIds.includes(String(r.userId)))) {
        readBy.push({ userId: primaryUserId, readAt: now.toISOString() });
        FallbackDb.update('notifications', idStr(item), { readBy });
        updated += 1;
      }
    }
    return { updated };
  }

  const list = await Notification.find({
    ...(schoolId ? { schoolId } : {}),
    dismissedBy: { $nin: userIds },
    'readBy.userId': { $nin: userIds },
    $or: [
      { recipientUserIds: { $in: userIds } },
      { targetMode: 'broadcast' },
      {
        targetMode: { $ne: 'users' },
        $or: [
          { roleVisibility: { $size: 0 } },
          { roleVisibility: { $exists: false } },
          { roleVisibility: normalizedRole },
          { roleVisibility: 'all' },
        ],
      },
    ],
  });

  let updated = 0;
  for (const item of list) {
    if (!isNotificationVisibleToUser(item, userIds, normalizedRole)) continue;
    item.readBy.push({ userId: primaryUserId, readAt: now });
    await item.save();
    updated += 1;
  }
  return { updated };
}

export async function dismissUserNotification(req, notificationId) {
  const schoolId = String(req.schoolId || req.user?.schoolId || '')
    .trim()
    .toUpperCase();
  const userIds = resolveUserIdentityIds(req.user);
  const primaryUserId = userIds[0];
  const normalizedRole = normalizeRoleName(req.user?.role);
  if (!primaryUserId) return false;

  if (checkFallback()) {
    const item = FallbackDb.findById('notifications', notificationId);
    if (!item || !isNotificationVisibleToUser(item, userIds, normalizedRole)) return false;
    const dismissedBy = Array.from(new Set([...(item.dismissedBy || []), ...userIds]));
    FallbackDb.update('notifications', idStr(item), { dismissedBy });
    return true;
  }

  if (!isValidObjectId(notificationId)) return false;
  const item = await Notification.findOne({ _id: notificationId, ...(schoolId ? { schoolId } : {}) });
  if (!item || !isNotificationVisibleToUser(item, userIds, normalizedRole)) return false;

  item.dismissedBy = Array.from(new Set([...(item.dismissedBy || []), ...userIds]));
  await item.save();
  return true;
}

// Checks whether a channel is enabled for a given tenant + module + optional user preference.
function isChannelAllowed(settings, moduleKey, channel, userPref = null) {
  const modCfg = settings.notificationModuleSettings?.[moduleKey];
  if (modCfg && modCfg.enabled === false) return false;
  if (modCfg && modCfg[channel] === false) return false;

  if (userPref) {
    const cleanMod = String(moduleKey || '').trim().toLowerCase();
    const aliases = new Set([
      cleanMod,
      ...(cleanMod === 'fees' ? ['feereminder'] : []),
      ...(cleanMod === 'feereminder' ? ['fees'] : []),
      ...(cleanMod === 'exams' ? ['results'] : []),
      ...(cleanMod === 'results' ? ['exams'] : []),
    ]);
    const mutedSet = new Set(
      (Array.isArray(userPref.mutedModules) ? userPref.mutedModules : []).map((m) =>
        String(m || '').trim().toLowerCase()
      )
    );
    if (Array.from(aliases).some((alias) => mutedSet.has(alias))) {
      return false;
    }
    if (userPref.channels && userPref.channels[channel] === false) return false;
    if (userPref.moduleChannels && typeof userPref.moduleChannels === 'object') {
      const normalizedChannels = new Map(
        Object.entries(userPref.moduleChannels).map(([k, v]) => [String(k).toLowerCase(), v])
      );
      if (Array.from(aliases).some((alias) => normalizedChannels.get(alias)?.[channel] === false)) {
        return false;
      }
    }
  }

  if (channel === 'inApp') return settings.enableInAppNotifications !== false;
  if (channel === 'email') return settings.enableEmailAlerts !== false;
  if (channel === 'sms') return settings.enableSmsAlerts === true;
  if (channel === 'push') return settings.enablePushNotifications !== false;
  return true;
}

// Core modular notification dispatcher.
//
// Persists an In-App notification, emits real-time SSE events, and delivers Email (AWS SES),
// Browser Web Push (VAPID), and AWS SNS (SMS & Mobile Push) asynchronously without ever throwing
// into calling business workflows.
export async function dispatchNotification({
  schoolId,
  sessionId = null,
  module = 'general',
  eventKey = '',
  type,
  priority = 'normal',
  title,
  message,
  actionUrl = '',
  entityType = '',
  entityId = '',
  actor = null,
  recipients = [],
  roleVisibility = [],
  targetMode,
  emailDetails = [],
  metadata = {},
  channelsOverride = null,
}) {
  try {
    if (!title || !message) return null;

    const moduleMeta = getModuleMeta(module);
    const settings = await getTenantNotificationSettings(schoolId);
    const cleanSchool = settings.schoolId;

    // Normalize recipient entries
    const userIdSet = new Set();
    const emailTargets = new Map(); // lowercase email -> { email, userId }
    const smsTargets = new Map(); // normalized phone -> { phone, userId }

    for (const r of recipients || []) {
      if (!r) continue;
      const rIds = [
        ...(Array.isArray(r.userIds) ? r.userIds : []),
        r.userId,
        r.profileId,
      ]
        .map(idStr)
        .filter(Boolean);

      if (!r.externalOnly) {
        rIds.forEach((uid) => userIdSet.add(uid));
      }

      const rawEmail = String(r.email || '').trim().toLowerCase();
      if (rawEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
        if (!emailTargets.has(rawEmail)) {
          emailTargets.set(rawEmail, { email: rawEmail, name: r.name, userId: rIds[0] || '' });
        }
      }

      const normPhone = normalizePhoneNumber(r.phone);
      if (normPhone && !smsTargets.has(normPhone)) {
        smsTargets.set(normPhone, { phone: normPhone, userId: rIds[0] || '' });
      }
    }

    const recipientUserIds = Array.from(userIdSet);
    const normalizedRoles = Array.from(
      new Set((roleVisibility || []).map(normalizeRoleName).filter(Boolean))
    );
    const resolvedTargetMode =
      targetMode || (recipientUserIds.length > 0 ? 'users' : normalizedRoles.length ? 'roles' : 'broadcast');

    // Load per-user preferences for targeted users
    const prefByUser = new Map();
    if (recipientUserIds.length > 0) {
      if (checkFallback()) {
        const allPrefs = FallbackDb.find('notificationPreferences') || [];
        allPrefs.forEach((p) => {
          if (
            recipientUserIds.includes(String(p.userId)) &&
            (!cleanSchool || String(p.schoolId || cleanSchool).toUpperCase() === cleanSchool)
          ) {
            prefByUser.set(String(p.userId), p);
          }
        });
      } else {
        const prefs = await NotificationPreference.find({
          schoolId: cleanSchool,
          userId: { $in: recipientUserIds },
        })
          .setOptions({ skipTenantFilter: true })
          .lean()
          .catch(() => []);
        prefs.forEach((p) => prefByUser.set(String(p.userId), p));
      }
    }

    const inAppRecipientIds = recipientUserIds.filter((uid) =>
      channelsOverride?.inApp !== undefined
        ? Boolean(channelsOverride.inApp)
        : isChannelAllowed(settings, moduleMeta.key, 'inApp', prefByUser.get(uid))
    );

    const allowInApp =
      channelsOverride?.inApp !== undefined
        ? Boolean(channelsOverride.inApp)
        : isChannelAllowed(settings, moduleMeta.key, 'inApp');

    let createdDoc = null;
    if (allowInApp && (inAppRecipientIds.length > 0 || resolvedTargetMode !== 'users')) {
      const docPayload = {
        schoolId: cleanSchool,
        ...(sessionId ? { sessionId } : {}),
        title: String(title).trim(),
        message: String(message).trim(),
        date: new Date(),
        module: moduleMeta.key,
        eventKey: String(eventKey || ''),
        type: type || moduleMeta.type || 'general',
        priority,
        targetMode: resolvedTargetMode,
        recipientUserIds: resolvedTargetMode === 'users' ? inAppRecipientIds : recipientUserIds,
        roleVisibility: normalizedRoles,
        readBy: [],
        dismissedBy: [],
        actionUrl: actionUrl || moduleMeta.defaultRoute || '/notifications',
        entityType: String(entityType || ''),
        entityId: idStr(entityId),
        actor: actor
          ? {
              userId: idStr(actor.userId || actor._id || actor.id),
              name: String(actor.name || actor.username || ''),
              role: normalizeRoleName(actor.role),
            }
          : { userId: '', name: 'System', role: 'system' },
        delivery: {
          inApp: true,
          email: { sent: 0, failed: 0 },
          sms: { sent: 0, failed: 0 },
          push: { sent: 0, failed: 0 },
        },
        metadata: metadata || {},
      };

      if (checkFallback()) {
        createdDoc = FallbackDb.create('notifications', docPayload);
      } else {
        createdDoc = await Notification.create(docPayload);
      }

      // Emit real-time SSE update
      emitSseNotification(
        cleanSchool,
        {
          userIds: docPayload.recipientUserIds,
          roles: docPayload.roleVisibility,
          broadcast: resolvedTargetMode === 'broadcast',
        },
        'notification:new',
        serializeNotificationForUser(createdDoc, [])
      );
    }

    // Async delivery across Email (AWS SES), Web Push, and AWS SNS (SMS & Mobile Push)
    const runExternalDeliveries = async () => {
      const stats = {
        email: { sent: 0, failed: 0 },
        sms: { sent: 0, failed: 0 },
        push: { sent: 0, failed: 0 },
      };

      const tasks = [];

      // 1. Email delivery (AWS SES SMTP)
      const allowEmailGlobal =
        channelsOverride?.email !== undefined
          ? Boolean(channelsOverride.email)
          : isChannelAllowed(settings, moduleMeta.key, 'email');

      const eventMuted = settings.emailConfiguration?.disabledEvents?.includes(eventKey);
      const targetModuleId = typeForEvent(eventKey);
      const moduleMuted = settings.emailConfiguration?.disabledModules?.includes(targetModuleId);
      if (allowEmailGlobal && !eventMuted && !moduleMuted && isEmailConfigured() && emailTargets.size > 0) {
        const verifiedEmails = await loadVerifiedEmailSet(cleanSchool, Array.from(emailTargets.keys()));
        for (const target of emailTargets.values()) {
          if (!verifiedEmails.has(target.email)) continue;
          const pref = target.userId ? prefByUser.get(target.userId) : null;
          if (
            channelsOverride?.email === undefined &&
            !isChannelAllowed(settings, moduleMeta.key, 'email', pref)
          ) {
            continue;
          }
          const templateTypeId = targetModuleId;
          const resolvedTemplate = activeEmailTemplate(settings.emailConfiguration, templateTypeId);
          const resolvedActor =
            actor || tenantContext.getUser() || { name: 'System Automation', role: 'system' };
          tasks.push(
            sendNotificationEmail({
              schoolId: cleanSchool,
              event: eventKey || moduleMeta.key,
              to: target.email,
              template: resolvedTemplate,
              branding: settings.emailConfiguration?.branding,
              values: { name: target.name || 'School community' },
              schoolName: settings.schoolName,
              schoolLogo: settings.schoolLogo,
              schoolMotto: settings.schoolMotto,
              title,
              message,
              module: moduleMeta.label,
              priority,
              actionUrl: actionUrl || moduleMeta.defaultRoute,
              details: emailDetails,
              tracking: {
                module: templateTypeId === 'feeReminder' || templateTypeId === 'results' ? templateTypeId : moduleMeta.key,
                source: eventKey?.endsWith('.test') ? 'test' : 'automated',
                templateType: templateTypeId,
                templatePreset: resolvedTemplate?.presetId || resolvedTemplate?.style,
                templateName: resolvedTemplate?.presetName || resolvedTemplate?.name,
                layout: resolvedTemplate?.layout || resolvedTemplate?.style,
                actor: resolvedActor,
                entityType: entityType || '',
                entityId: idStr(entityId),
                entityLabel: title,
              },
            })
              .then((res) => {
                if (res?.success) stats.email.sent += 1;
                else if (!res?.skipped) stats.email.failed += 1;
              })
              .catch(() => {
                stats.email.failed += 1;
              })
          );
        }
      }

      // 2. SMS delivery (AWS SNS SMS)
      const allowSmsGlobal =
        channelsOverride?.sms !== undefined
          ? Boolean(channelsOverride.sms)
          : isChannelAllowed(settings, moduleMeta.key, 'sms');

      if (allowSmsGlobal && smsTargets.size > 0) {
        const smsText = `[${settings.schoolName}] ${title}: ${message}`;
        for (const target of smsTargets.values()) {
          const pref = target.userId ? prefByUser.get(target.userId) : null;
          if (
            channelsOverride?.sms === undefined &&
            !isChannelAllowed(settings, moduleMeta.key, 'sms', pref)
          ) {
            continue;
          }
          tasks.push(
            sendSms({
              phoneNumber: target.phone,
              message: smsText,
              senderId: settings.snsSmsSenderId,
              smsType: settings.snsSmsType,
            })
              .then((res) => {
                if (res?.success) stats.sms.sent += 1;
                else if (!res?.skipped) stats.sms.failed += 1;
              })
              .catch(() => {
                stats.sms.failed += 1;
              })
          );
        }
      }

      // 3. Push delivery (Browser Web Push + AWS SNS Mobile Push Endpoints)
      const allowPushGlobal =
        channelsOverride?.push !== undefined
          ? Boolean(channelsOverride.push)
          : isChannelAllowed(settings, moduleMeta.key, 'push');

      if (allowPushGlobal && recipientUserIds.length > 0) {
        const pushEligibleIds = recipientUserIds.filter((uid) =>
          channelsOverride?.push !== undefined
            ? Boolean(channelsOverride.push)
            : isChannelAllowed(settings, moduleMeta.key, 'push', prefByUser.get(uid))
        );

        if (pushEligibleIds.length > 0) {
          let endpoints = [];
          if (checkFallback()) {
            endpoints = (FallbackDb.find('notificationEndpoints') || []).filter(
              (ep) =>
                ep.isActive !== false &&
                String(ep.schoolId || '').toUpperCase() === cleanSchool &&
                pushEligibleIds.includes(String(ep.userId))
            );
          } else {
            endpoints = await NotificationEndpoint.find({
              schoolId: cleanSchool,
              userId: { $in: pushEligibleIds },
              isActive: true,
            })
              .setOptions({ skipTenantFilter: true })
              .lean()
              .catch(() => []);
          }

          const pushPayload = {
            id: createdDoc ? idStr(createdDoc) : '',
            title,
            body: message,
            module: moduleMeta.key,
            priority,
            url: actionUrl || moduleMeta.defaultRoute || '/notifications',
            timestamp: new Date().toISOString(),
          };

          for (const ep of endpoints) {
            if (ep.channel === 'web_push' && settings.enableBrowserPush !== false) {
              tasks.push(
                sendWebPush(
                  { endpoint: ep.endpoint, keys: ep.keys },
                  pushPayload
                ).then(async (res) => {
                  if (res?.success) {
                    stats.push.sent += 1;
                  } else {
                    if (!res?.skipped) stats.push.failed += 1;
                    if (res?.expired) {
                      await deactivateEndpoint(ep);
                    }
                  }
                })
              );
            } else if (ep.channel === 'sns_mobile' && ep.snsEndpointArn) {
              tasks.push(
                publishToEndpoint({
                  endpointArn: ep.snsEndpointArn,
                  title,
                  message,
                  data: {
                    module: moduleMeta.key,
                    url: pushPayload.url,
                    notificationId: pushPayload.id,
                  },
                }).then(async (res) => {
                  if (res?.success) {
                    stats.push.sent += 1;
                  } else {
                    if (!res?.skipped) stats.push.failed += 1;
                    if (res?.disabled) {
                      await deactivateEndpoint(ep);
                    }
                  }
                })
              );
            }
          }
        }
      }

      if (tasks.length > 0) {
        await Promise.allSettled(tasks);
        if (createdDoc) {
          const docId = idStr(createdDoc);
          const deliveryUpdate = {
            inApp: true,
            email: stats.email,
            sms: stats.sms,
            push: stats.push,
          };
          if (checkFallback()) {
            FallbackDb.update('notifications', docId, { delivery: deliveryUpdate });
          } else {
            await Notification.updateOne(
              { _id: docId },
              { $set: { delivery: deliveryUpdate } }
            )
              .setOptions({ skipTenantFilter: true })
              .catch(() => null);
          }
        }
      }

      return stats;
    };

    // Fire asynchronously so API responses remain fast, but return a helper handle for tests if awaited
    const deliveryPromise = runExternalDeliveries().catch((err) => {
      console.error('Notification external delivery error:', err.message);
      return null;
    });

    return {
      notification: createdDoc,
      deliveryPromise,
    };
  } catch (error) {
    console.error('dispatchNotification error:', error.message);
    return null;
  }
}

async function deactivateEndpoint(ep) {
  const id = idStr(ep);
  if (!id) return;
  if (checkFallback()) {
    FallbackDb.update('notificationEndpoints', id, { isActive: false });
  } else {
    await NotificationEndpoint.updateOne(
      { _id: id },
      { $set: { isActive: false, lastError: 'Subscription expired or endpoint disabled' } }
    )
      .setOptions({ skipTenantFilter: true })
      .catch(() => null);
  }
}
