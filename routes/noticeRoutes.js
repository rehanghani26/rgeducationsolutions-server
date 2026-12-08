import express from 'express';
import { protect } from '../middleware/auth.js';
import { requireRoleAccess } from '../middleware/rbac.js';
import {
  acknowledgeNotice,
  archiveNotice,
  createNotice,
  deleteNotice,
  getNoticeDetail,
  getNotices,
  getNoticeRoles,
  getNoticeTimeline,
  markNoticeRead,
  publishNoticeNow,
  resendNoticeNotification,
  restoreNotice,
  togglePinNotice,
  updateNotice,
} from '../controllers/noticeController.js';

const router = express.Router();

const requireNotificationsRead = requireRoleAccess('notifications');
const requireCreateNotice = requireRoleAccess(
  'notifications',
  'CREATE_NOTIFICATION',
  'super-admin',
  'school-admin',
  'principal',
  'director',
  'teacher',
  'head-teacher',
  'hod',
  'coordinator',
  'accountant'
);
const requireEditNotice = requireRoleAccess(
  'notifications',
  'EDIT_NOTICE',
  'super-admin',
  'school-admin',
  'principal',
  'director',
  'teacher',
  'head-teacher',
  'hod',
  'coordinator',
  'accountant'
);
const requireDeleteNotice = requireRoleAccess(
  'notifications',
  'DELETE_NOTICE',
  'super-admin',
  'school-admin',
  'principal',
  'director',
  'teacher',
  'head-teacher',
  'hod',
  'coordinator',
  'accountant'
);
const requirePinNotice = requireRoleAccess(
  'notifications',
  'PIN_NOTICE',
  'super-admin',
  'school-admin',
  'principal',
  'director',
  'head-teacher',
  'hod',
  'coordinator'
);

// Register schedule, analytics, and manage-all role actions so Role & Permission Governance tracks them cleanly
requireRoleAccess(
  'notifications',
  'SCHEDULE_NOTICE',
  'super-admin',
  'school-admin',
  'principal',
  'director',
  'teacher',
  'head-teacher',
  'hod',
  'coordinator',
  'accountant'
);
requireRoleAccess(
  'notifications',
  'VIEW_NOTICE_ANALYTICS',
  'super-admin',
  'school-admin',
  'principal',
  'director',
  'teacher',
  'head-teacher',
  'hod',
  'coordinator',
  'accountant'
);
requireRoleAccess(
  'notifications',
  'MANAGE_ALL_NOTICES',
  'super-admin',
  'school-admin',
  'principal',
  'director'
);

router.get('/', protect, requireNotificationsRead, getNotices);
router.get('/roles', protect, requireNotificationsRead, getNoticeRoles);
router.get('/timeline', protect, requireNotificationsRead, getNoticeTimeline);
router.get('/:id', protect, requireNotificationsRead, getNoticeDetail);

router.post('/', protect, requireCreateNotice, createNotice);
router.put('/:id', protect, requireEditNotice, updateNotice);
router.patch('/:id', protect, requireEditNotice, updateNotice);

router.patch('/:id/pin', protect, requirePinNotice, togglePinNotice);
router.patch('/:id/archive', protect, requireEditNotice, archiveNotice);
router.patch('/:id/restore', protect, requireEditNotice, restoreNotice);
router.post('/:id/publish', protect, requireCreateNotice, publishNoticeNow);
router.post('/:id/notify', protect, requireCreateNotice, resendNoticeNotification);

router.post('/:id/read', protect, requireNotificationsRead, markNoticeRead);
router.post('/:id/acknowledge', protect, requireNotificationsRead, acknowledgeNotice);

router.delete('/:id', protect, requireDeleteNotice, deleteNotice);

export default router;
