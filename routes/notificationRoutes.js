import express from 'express';
import { protect } from '../middleware/auth.js';
import { authorize } from '../middleware/rbac.js';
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

router.get('/', protect, getNotifications);
router.get('/unread-count', protect, getUnreadCount);
router.get('/stream', protect, streamNotifications);
router.get('/modules', protect, getModulesCatalog);

router.get('/preferences', protect, getPreferences);
router.put('/preferences', protect, updatePreferences);

router.get('/push/config', protect, getPushConfig);
router.post('/push/subscribe', protect, subscribePush);
router.post('/push/unsubscribe', protect, unsubscribePush);

router.post(
  '/test',
  protect,
  authorize('super-admin', 'school-admin', 'principal', 'director', 'teacher'),
  sendTestNotification
);

router.patch('/read-all', protect, markAllAsRead);
router.patch('/:id/read', protect, markAsRead);
router.delete('/:id', protect, deleteNotification);

export default router;
