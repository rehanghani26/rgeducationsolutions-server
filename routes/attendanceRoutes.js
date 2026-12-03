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

/**
 * @route   GET /api/v1/attendance/my-attendance
 * @desc    Get logged in user's attendance records
 * @access  Private
 */
router.get('/my-attendance', protect, requireRoleAccess('attendance'), getMyAttendance);

/**
 * @route   GET /api/v1/attendance/student
 * @desc    Get student's own attendance
 * @access  Private
 */
router.get('/student', protect, requireRoleAccess('attendance', 'VIEW_ATTENDANCE_REGISTER', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator', 'accountant'), getStudentAttendance);

/**
 * @route   GET /api/v1/attendance/student/:studentId
 * @desc    Get attendance for a specific student
 * @access  Private
 */
router.get('/student/:studentId', protect, requireRoleAccess('attendance', 'VIEW_ATTENDANCE_REGISTER', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator', 'accountant'), getStudentAttendance);

/**
 * @route   GET /api/v1/attendance/status
 * @desc    Check daily attendance availability and class-section completion overview
 * @access  Private
 */
router.get('/status', protect, requireRoleAccess('attendance', 'VIEW_ATTENDANCE_REGISTER', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator', 'accountant'), getAttendanceStatusOverview);

/**
 * @route   GET /api/v1/attendance/stats
 * @desc    Get institution-wide attendance statistics
 * @access  Private
 */
router.get('/stats', protect, requireRoleAccess('attendance', 'VIEW_ATTENDANCE_REGISTER', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator', 'accountant'), getAttendanceStats);

/**
 * @route   GET /api/v1/attendance
 * @desc    Get attendance logs
 * @access  Private
 */
router.get('/', protect, requireRoleAccess('attendance', 'VIEW_ATTENDANCE_REGISTER', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator', 'accountant'), getAttendanceRecords);

/**
 * @route   GET /api/v1/attendance/:id
 * @desc    Get single attendance record by ID
 * @access  Private
 */
router.get('/:id', protect, requireRoleAccess('attendance', 'VIEW_ATTENDANCE_REGISTER', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator', 'accountant'), getAttendanceById);

/**
 * @route   POST /api/v1/attendance
 * @desc    Submit daily attendance roster (disallows duplicates for same day/class/section)
 * @access  Private (Admin / Teacher)
 */
router.post(
  '/',
  protect,
  requireRoleAccess('attendance', 'MARK_ATTENDANCE', 'super-admin', 'school-admin', 'principal', 'teacher', 'head-teacher'),
  createAttendance
);

/**
 * @route   PUT /api/v1/attendance/:id
 * @desc    Update an existing daily attendance record
 * @access  Private (Admin / Teacher)
 */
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
