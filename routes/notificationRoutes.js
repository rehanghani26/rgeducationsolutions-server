import express from 'express';
import { protect } from '../middleware/auth.js';
import { requireRoleAccess } from '../middleware/rbac.js';
import {
  deleteNotification,
  getModulesCatalog,
  getNotifications,
  getPreferences,
  getPushConfig,
  getUnreadCount,
  markAllAsRead,
  markAsRead,
  sendTestNotification,
  streamNotifications,
  subscribePush,
  unsubscribePush,
  updatePreferences,
} from '../controllers/notificationController.js';

const router = express.Router();
const requireNotificationsRead = requireRoleAccess('notifications');

router.get('/', protect, requireNotificationsRead, getNotifications);
router.get('/unread-count', protect, requireNotificationsRead, getUnreadCount);
router.get('/stream', protect, requireNotificationsRead, streamNotifications);
router.get('/modules', protect, requireNotificationsRead, getModulesCatalog);

router.get('/preferences', protect, requireNotificationsRead, getPreferences);
router.put(
  '/preferences',
  protect,
  requireRoleAccess('notifications', 'UPDATE_PREFERENCES'),
  updatePreferences
);

router.get('/push/config', protect, requireNotificationsRead, getPushConfig);
router.post(
  '/push/subscribe',
  protect,
  requireRoleAccess('notifications', 'SUBSCRIBE_PUSH'),
  subscribePush
);
router.post(
  '/push/unsubscribe',
  protect,
  requireRoleAccess('notifications', 'UNSUBSCRIBE_PUSH'),
  unsubscribePush
);

router.post(
  '/test',
  protect,
  requireRoleAccess(
    'notifications',
    'SEND_TEST_NOTIFICATION',
    'super-admin',
    'school-admin',
    'principal',
    'director',
    'teacher'
  ),
  sendTestNotification
);

router.patch(
  '/read-all',
  protect,
  requireRoleAccess('notifications', 'MARK_ALL_AS_READ'),
  markAllAsRead
);
router.patch('/:id/read', protect, requireRoleAccess('notifications', 'MARK_AS_READ'), markAsRead);
router.delete(
  '/:id',
  protect,
  requireRoleAccess('notifications', 'DELETE_NOTIFICATION'),
  deleteNotification
);

export default router;
