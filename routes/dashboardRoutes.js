// 2. External packages
import express from "express";

// 5. Middleware
import { protect } from "../middleware/auth.js";
import { requireRoleAccess } from "../middleware/rbac.js";

// 8. Controllers
import {
  getCampusOverview,
  getCharts,
  getStats,
  getStudentOverview,
  getStudentsAnalytics,
} from "../controllers/dashboardController.js";

const router = express.Router();


router.get('/student-overview', protect, requireRoleAccess('dashboard', 'VIEW_STUDENT_DASHBOARD', 'student'), getStudentOverview);
router.get('/campus-overview', protect, requireRoleAccess('dashboard', 'VIEW_CAMPUS_DASHBOARD', 'super-admin', 'school-admin', 'principal', 'director'), getCampusOverview);
router.get('/stats', protect, requireRoleAccess('dashboard', 'VIEW_CAMPUS_DASHBOARD', 'super-admin', 'school-admin', 'principal', 'director'), getStats);
router.get('/charts', protect, requireRoleAccess('dashboard', 'VIEW_CAMPUS_DASHBOARD', 'super-admin', 'school-admin', 'principal', 'director'), getCharts);
router.get('/students-analytics', protect, requireRoleAccess('dashboard', 'VIEW_CAMPUS_DASHBOARD', 'super-admin', 'school-admin', 'principal', 'director'), getStudentsAnalytics);

export default router;
