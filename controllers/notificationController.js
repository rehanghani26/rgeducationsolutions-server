import { checkFallback } from '../config/db.js';
import NotificationEndpoint from '../models/NotificationEndpoint.js';
import { FallbackDb } from '../services/dbFallback.js';
import {
  dispatchNotification,
  dismissUserNotification,
  getNotificationChannelConfig,
  getUserNotificationPreference,
  getUserUnreadCount,
  listUserNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  registerNotificationEndpoint,
  resolveUserIdentityIds,
  saveUserNotificationPreference,
  unregisterNotificationEndpoint,
} from '../services/notificationService.js';
import { getRegisteredModules } from '../services/notifications/moduleEvents.js';
import { getSchool } from '../services/procurementStore.js';
import { emitSseNotification, registerSseClient } from '../services/sseHub.js';
import {
  sendBadRequest,
  sendError,
  sendNotFound,
  sendSuccess,
} from '../utils/responseUtil.js';

/**
 * GET /api/v1/notifications
 */
export const getNotifications = async (req, res) => {
  try {
    const result = await listUserNotifications(req, req.query);
    return sendSuccess(res, undefined, result, 200, result);
  } catch (err) {
    return sendError(res, 'Unable to load notifications.', 500, err);
  }
};

/**
 * GET /api/v1/notifications/unread-count
 */
export const getUnreadCount = async (req, res) => {
  try {
    const unreadCount = await getUserUnreadCount(req);
    return sendSuccess(res, undefined, { unreadCount });
  } catch (err) {
    return sendError(res, 'Unable to fetch unread notification count.', 500, err);
  }
};

/**
 * GET /api/v1/notifications/stream
 * Authenticated SSE stream for live notification delivery.
 */
export const streamNotifications = async (req, res) => {
  const schoolId = getSchool(req) || req.user?.schoolId || 'GLOBAL';
  const userIds = resolveUserIdentityIds(req.user);
  registerSseClient(req, res, {
    schoolId,
    userId: userIds[0] || String(req.user?._id || req.user?.id || ''),
    userIds,
    role: req.user?.role,
  });
};

/**
 * PATCH /api/v1/notifications/:id/read
 */
export const markAsRead = async (req, res) => {
  try {
    const updated = await markNotificationRead(req, req.params.id);
    if (!updated) {
      return sendNotFound(res, 'Notification not found.');
    }
    const unreadCount = await getUserUnreadCount(req);
    const schoolId = getSchool(req) || req.user?.schoolId;
    emitSseNotification(
      schoolId,
      { userIds: resolveUserIdentityIds(req.user) },
      'notification:read',
      { id: updated.id, unreadCount }
    );
    return sendSuccess(res, 'Notification marked as read.', {
      notification: updated,
      unreadCount,
    });
  } catch (err) {
    return sendError(res, 'Unable to mark notification as read.', 500, err);
  }
};

/**
 * PATCH /api/v1/notifications/read-all
 */
export const markAllAsRead = async (req, res) => {
  try {
    const result = await markAllNotificationsRead(req);
    const schoolId = getSchool(req) || req.user?.schoolId;
    emitSseNotification(
      schoolId,
      { userIds: resolveUserIdentityIds(req.user) },
      'notification:read_all',
      { unreadCount: 0 }
    );
    return sendSuccess(res, 'All notifications marked as read.', {
      ...result,
      unreadCount: 0,
    });
  } catch (err) {
    return sendError(res, 'Unable to mark notifications as read.', 500, err);
  }
};

/**
 * DELETE /api/v1/notifications/:id
 */
export const deleteNotification = async (req, res) => {
  try {
    const removed = await dismissUserNotification(req, req.params.id);
    if (!removed) {
      return sendNotFound(res, 'Notification not found.');
    }
    const unreadCount = await getUserUnreadCount(req);
    return sendSuccess(res, 'Notification dismissed.', { unreadCount });
  } catch (err) {
    return sendError(res, 'Unable to dismiss notification.', 500, err);
  }
};

/**
 * GET /api/v1/notifications/push/config
 */
export const getPushConfig = async (req, res) => {
  try {
    const schoolId = getSchool(req) || req.user?.schoolId;
    const config = await getNotificationChannelConfig(schoolId);
    const userIds = resolveUserIdentityIds(req.user);

    let activeDeviceCount = 0;
    let hasWebPush = false;
    let hasSnsMobile = false;

    if (checkFallback()) {
      const eps = (FallbackDb.find('notificationEndpoints') || []).filter(
        (ep) =>
          ep.isActive !== false &&
          String(ep.schoolId || '').toUpperCase() === String(schoolId || '').toUpperCase() &&
          userIds.includes(String(ep.userId))
      );
      activeDeviceCount = eps.length;
      hasWebPush = eps.some((ep) => ep.channel === 'web_push');
      hasSnsMobile = eps.some((ep) => ep.channel === 'sns_mobile');
    } else if (userIds.length) {
      const eps = await NotificationEndpoint.find({
        schoolId: String(schoolId || '').toUpperCase(),
        userId: { $in: userIds },
        isActive: true,
      })
        .setOptions({ skipTenantFilter: true })
        .select('channel')
        .lean()
        .catch(() => []);
      activeDeviceCount = eps.length;
      hasWebPush = eps.some((ep) => ep.channel === 'web_push');
      hasSnsMobile = eps.some((ep) => ep.channel === 'sns_mobile');
    }

    return sendSuccess(res, undefined, {
      ...config,
      userSubscription: {
        activeDeviceCount,
        hasWebPush,
        hasSnsMobile,
      },
      modules: getRegisteredModules(),
    });
  } catch (err) {
    return sendError(res, 'Unable to load notification channel configuration.', 500, err);
  }
};

/**
 * POST /api/v1/notifications/push/subscribe
 */
export const subscribePush = async (req, res) => {
  try {
    const schoolId = getSchool(req) || req.user?.schoolId;
    const userIds = resolveUserIdentityIds(req.user);
    const {
      channel = 'web_push',
      platform = 'web',
      subscription,
      deviceToken,
      platformApplicationArn,
      deviceLabel,
    } = req.body || {};

    const saved = await registerNotificationEndpoint({
      schoolId,
      userIds,
      primaryUserId: userIds[0],
      userRole: req.user?.role,
      channel,
      platform,
      subscription,
      deviceToken,
      platformApplicationArn,
      deviceLabel,
      userAgent: req.headers['user-agent'] || '',
    });

    return sendSuccess(res, 'Push notification endpoint registered.', {
      endpoint: {
        id: saved?._id || saved?.id,
        channel: saved?.channel,
        platform: saved?.platform,
        hasSnsEndpointArn: Boolean(saved?.snsEndpointArn),
        isActive: saved?.isActive,
      },
    });
  } catch (err) {
    return sendBadRequest(res, err.message || 'Unable to register push subscription.');
  }
};

/**
 * POST /api/v1/notifications/push/unsubscribe
 */
export const unsubscribePush = async (req, res) => {
  try {
    const schoolId = getSchool(req) || req.user?.schoolId;
    const userIds = resolveUserIdentityIds(req.user);
    const { endpoint = '', deviceToken = '' } = req.body || {};

    const result = await unregisterNotificationEndpoint({
      schoolId,
      userIds,
      endpoint,
      deviceToken,
    });
    return sendSuccess(res, 'Push subscription removed.', result);
  } catch (err) {
    return sendError(res, 'Unable to unsubscribe push endpoint.', 500, err);
  }
};

/**
 * GET /api/v1/notifications/preferences
 */
export const getPreferences = async (req, res) => {
  try {
    const schoolId = getSchool(req) || req.user?.schoolId;
    const userIds = resolveUserIdentityIds(req.user);
    const preference = await getUserNotificationPreference(schoolId, userIds[0]);
    return sendSuccess(res, undefined, {
      preference,
      modules: getRegisteredModules(),
    });
  } catch (err) {
    return sendError(res, 'Unable to load notification preferences.', 500, err);
  }
};

/**
 * PUT /api/v1/notifications/preferences
 */
export const updatePreferences = async (req, res) => {
  try {
    const schoolId = getSchool(req) || req.user?.schoolId;
    const userIds = resolveUserIdentityIds(req.user);
    const preference = await saveUserNotificationPreference(schoolId, userIds[0], req.body || {});
    return sendSuccess(res, 'Notification preferences updated.', { preference });
  } catch (err) {
    return sendError(res, 'Unable to update notification preferences.', 500, err);
  }
};

/**
 * GET /api/v1/notifications/modules
 */
export const getModulesCatalog = async (_req, res) => {
  return sendSuccess(res, undefined, { modules: getRegisteredModules() });
};

/**
 * POST /api/v1/notifications/test
 * Dispatches a test notification to the current user (and optional test email/phone) across selected channels.
 */
export const sendTestNotification = async (req, res) => {
  try {
    const schoolId = getSchool(req) || req.user?.schoolId;
    const userIds = resolveUserIdentityIds(req.user);
    const {
      channels = ['inApp', 'push', 'email'],
      testEmail = '',
      testPhone = '',
      module = 'attendance',
    } = req.body || {};

    const channelSet = new Set(Array.isArray(channels) ? channels : []);
    const targetEmail = String(testEmail || req.user?.email || '').trim();
    const targetPhone = String(testPhone || req.user?.phone || req.user?.contactNumber || '').trim();

    if (channelSet.has('sms') && !targetPhone) {
      return sendBadRequest(res, 'Enter a test mobile number to verify AWS SNS SMS delivery.');
    }

    const result = await dispatchNotification({
      schoolId,
      module,
      eventKey: `${module}.test`,
      priority: 'normal',
      title: 'Test Notification — RG EduCore',
      message: `Notification pipeline test triggered by ${req.user?.name || req.user?.username || 'User'} at ${new Date().toLocaleTimeString()}.`,
      actionUrl: '/notifications',
      entityType: 'NotificationTest',
      entityId: userIds[0] || '',
      actor: req.user,
      recipients: [
        {
          userId: userIds[0],
          userIds,
          role: req.user?.role,
          name: req.user?.name || req.user?.username || 'User',
          email: channelSet.has('email') ? targetEmail : '',
          phone: channelSet.has('sms') ? targetPhone : '',
        },
      ],
      channelsOverride: {
        inApp: channelSet.has('inApp'),
        email: channelSet.has('email'),
        sms: channelSet.has('sms'),
        push: channelSet.has('push'),
      },
      emailDetails: [
        { label: 'Triggered By', value: req.user?.name || req.user?.username || 'User' },
        { label: 'Module', value: module },
        { label: 'Channels Tested', value: Array.from(channelSet).join(', ') || 'inApp' },
      ],
    });

    const delivery = result?.deliveryPromise ? await result.deliveryPromise : null;
    return sendSuccess(res, 'Test notification dispatched.', {
      notification: result?.notification || null,
      delivery,
    });
  } catch (err) {
    return sendError(res, err.message || 'Unable to send test notification.', 500, err);
  }
};
