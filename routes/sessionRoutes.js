// 2. External packages
import express from "express";

// 5. Middleware
import { protect } from "../middleware/auth.js";
import { requireRoleAccess } from "../middleware/rbac.js";

// 8. Controllers
import {
  activateAcademicSession,
  createAcademicSession,
  deleteAcademicSession,
  ensureUpcomingAcademicSession,
  getAcademicSessions,
  getActiveSession,
  getSessionClasses,
  getRolloverPreview,
  getSchedule,
  saveSchedule,
  upgradeSchoolSession,
  updateAcademicSession,
} from "../controllers/sessionController.js";

const router = express.Router();


router.get('/', protect, getAcademicSessions);
router.get('/active', protect, getActiveSession);
router.get('/rollover-settings', protect, requireRoleAccess('sessions', 'VIEW_ROLLOVER_SCHEDULE', 'super-admin', 'school-admin', 'principal', 'admin'), getSchedule);
router.put('/rollover-settings', protect, requireRoleAccess('sessions', 'SAVE_SCHEDULE', 'super-admin', 'school-admin', 'principal', 'admin'), saveSchedule);
router.get('/:id/classes', protect, requireRoleAccess('academics'), getSessionClasses);
router.get('/:id/rollover/preview', protect, requireRoleAccess('sessions', 'PREVIEW_SESSION_ROLLOVER', 'super-admin', 'school-admin', 'principal', 'admin'), getRolloverPreview);
router.post('/:id/rollover', protect, requireRoleAccess('sessions', 'UPGRADE_SCHOOL_SESSION', 'super-admin', 'school-admin', 'principal', 'admin'), upgradeSchoolSession);
router.post('/upcoming', protect, requireRoleAccess('sessions', 'ENSURE_UPCOMING_ACADEMIC_SESSION', 'super-admin', 'school-admin', 'principal', 'admin'), ensureUpcomingAcademicSession);
router.post(
  '/',
  protect,
  requireRoleAccess('sessions', 'CREATE_ACADEMIC_SESSION', 'super-admin', 'school-admin', 'principal', 'admin'),
  createAcademicSession
);
router.patch(
  '/:id/activate',
  protect,
  requireRoleAccess('sessions', 'ACTIVATE_ACADEMIC_SESSION', 'super-admin', 'school-admin', 'principal', 'admin'),
  activateAcademicSession
);
router.put(
  '/:id',
  protect,
  requireRoleAccess('sessions', 'UPDATE_ACADEMIC_SESSION', 'super-admin', 'school-admin', 'principal', 'admin'),
  updateAcademicSession
);
router.delete(
  '/:id',
  protect,
  requireRoleAccess('sessions', 'DELETE_ACADEMIC_SESSION', 'super-admin', 'school-admin', 'principal', 'admin'),
  deleteAcademicSession
);

export default router;
