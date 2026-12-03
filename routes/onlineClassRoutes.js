// 2. External packages
import express from "express";

// 5. Middleware
import { protect } from "../middleware/auth.js";
import { requireRoleAccess } from "../middleware/rbac.js";

// 8. Controllers
import {
  createOnlineClass,
  deleteOnlineClass,
  getOnlineClassActivity,
  getOnlineClassById,
  getOnlineClasses,
  joinOnlineClass,
  updateOnlineClass,
} from "../controllers/onlineClassController.js";

const router = express.Router();

// ─── Read (all authenticated users) ─────────────────────────────────────────
const requireOnlineClassesRead = requireRoleAccess('online-classes');

router.get('/', protect, requireOnlineClassesRead, getOnlineClasses);
router.get('/:id/activity', protect, requireOnlineClassesRead, getOnlineClassActivity);
router.get('/:id', protect, requireOnlineClassesRead, getOnlineClassById);

// ─── Write (admin + teaching roles) ─────────────────────────────────────────
router.post(
  '/',
  protect,
  requireRoleAccess('online-classes', 'SCHEDULE_ONLINE_CLASS', 'super-admin', 'school-admin', 'principal', 'teacher', 'head-teacher', 'hod', 'coordinator'),
  createOnlineClass
);
router.put(
  '/:id',
  protect,
  requireRoleAccess('online-classes', 'EDIT_ONLINE_CLASS', 'super-admin', 'school-admin', 'principal', 'teacher', 'head-teacher', 'hod', 'coordinator'),
  updateOnlineClass
);
router.delete(
  '/:id',
  protect,
  requireRoleAccess('online-classes', 'DELETE_ONLINE_CLASS', 'super-admin', 'school-admin', 'principal'),
  deleteOnlineClass
);

// ─── Student join action ─────────────────────────────────────────────────────
router.post('/:id/join', protect, requireRoleAccess('online-classes', 'JOIN_ONLINE_CLASS', 'student'), joinOnlineClass);

export default router;
