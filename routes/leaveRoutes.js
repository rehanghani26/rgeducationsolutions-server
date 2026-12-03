// 2. External packages
import express from "express";

// 5. Middleware
import { protect } from "../middleware/auth.js";
import { requireRoleAccess } from "../middleware/rbac.js";

// 8. Controllers
import {
  cancelLeave,
  getActiveLeavesOnDate,
  getAllLeaves,
  getApplicantLeaveProfile,
  getMyLeaves,
  requestLeave,
  reviewLeave,
} from "../controllers/leaveController.js";

const router = express.Router();
requireRoleAccess("leave", "APPROVE_LEAVE", "super-admin", "school-admin", "principal", "director", "teacher", "head-teacher", "hod", "coordinator");
requireRoleAccess("leave", "REJECT_LEAVE", "super-admin", "school-admin", "principal", "director", "teacher", "head-teacher", "hod", "coordinator");

// ─── Public within Authenticated Session ───
const requireLeaveRead = requireRoleAccess('leave');

router.get('/my', protect, requireLeaveRead, getMyLeaves);
router.post('/request', protect, requireRoleAccess('leave', 'APPLY_LEAVE'), requestLeave);
router.get('/applicant/:id', protect, requireLeaveRead, getApplicantLeaveProfile);
router.delete('/:id', protect, requireRoleAccess('leave', 'CANCEL_LEAVE'), cancelLeave);

// ─── Roster Active Leaves for Attendance Taking ───
router.get('/active-on-date', protect, requireRoleAccess('attendance', 'VIEW_ATTENDANCE_REGISTER', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator', 'accountant'), getActiveLeavesOnDate);

// ─── Administrative & Review Endpoints ───
router.get(
  '/all',
  protect,
  requireRoleAccess('leave', 'VIEW_ALL_LEAVES', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator'),
  getAllLeaves
);

router.patch(
  '/:id/review',
  protect,
  requireLeaveRead,
  reviewLeave
);

export default router;
