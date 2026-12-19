// 2. External packages
import express from "express";

// 5. Middleware
import { protect } from "../middleware/auth.js";
import { requireRoleAccess } from "../middleware/rbac.js";

// 8. Controllers
import {
  createAttendance,
  getAttendanceById,
  getAttendanceRecords,
  getAttendanceStats,
  getAttendanceStatusOverview,
  getMyAttendance,
  getStudentAttendance,
  updateAttendance,
} from "../controllers/attendanceController.js";

const router = express.Router();

// Route: GET /api/v1/attendance/my-attendance
// Get logged in user's attendance records
// Access: Private
router.get('/my-attendance', protect, requireRoleAccess('attendance'), getMyAttendance);

// Route: GET /api/v1/attendance/student
// Get student's own attendance
// Access: Private
router.get('/student', protect, requireRoleAccess('attendance', 'VIEW_ATTENDANCE_REGISTER', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator', 'accountant'), getStudentAttendance);

// Route: GET /api/v1/attendance/student/:studentId
// Get attendance for a specific student
// Access: Private
router.get('/student/:studentId', protect, requireRoleAccess('attendance', 'VIEW_ATTENDANCE_REGISTER', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator', 'accountant'), getStudentAttendance);

// Route: GET /api/v1/attendance/status
// Check daily attendance availability and class-section completion overview
// Access: Private
router.get('/status', protect, requireRoleAccess('attendance', 'VIEW_ATTENDANCE_REGISTER', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator', 'accountant'), getAttendanceStatusOverview);

// Route: GET /api/v1/attendance/stats
// Get institution-wide attendance statistics
// Access: Private
router.get('/stats', protect, requireRoleAccess('attendance', 'VIEW_ATTENDANCE_REGISTER', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator', 'accountant'), getAttendanceStats);

// Route: GET /api/v1/attendance
// Get attendance logs
// Access: Private
router.get('/', protect, requireRoleAccess('attendance', 'VIEW_ATTENDANCE_REGISTER', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator', 'accountant'), getAttendanceRecords);

// Route: GET /api/v1/attendance/:id
// Get single attendance record by ID
// Access: Private
router.get('/:id', protect, requireRoleAccess('attendance', 'VIEW_ATTENDANCE_REGISTER', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator', 'accountant'), getAttendanceById);

// Route: POST /api/v1/attendance
// Submit daily attendance roster (disallows duplicates for same day/class/section)
// Access: Private (Admin / Teacher)
router.post(
  '/',
  protect,
  requireRoleAccess('attendance', 'MARK_ATTENDANCE', 'super-admin', 'school-admin', 'principal', 'teacher', 'head-teacher'),
  createAttendance
);

// Route: PUT /api/v1/attendance/:id
// Update an existing daily attendance record
// Access: Private (Admin / Teacher)
router.put(
  '/:id',
  protect,
  requireRoleAccess('attendance', 'EDIT_ATTENDANCE', 'super-admin', 'school-admin', 'principal', 'teacher', 'head-teacher'),
  updateAttendance
);

router.patch(
  '/:id',
  protect,
  requireRoleAccess('attendance', 'EDIT_ATTENDANCE', 'super-admin', 'school-admin', 'principal', 'teacher', 'head-teacher'),
  updateAttendance
);

export default router;
