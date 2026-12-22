// 2. External packages
import express from "express";

// 5. Middleware
import { protect } from "../middleware/auth.js";
import { requireRoleAccess } from "../middleware/rbac.js";

// 8. Controllers
import {
  assignClassTeacher,
  assignTimetable,
  bulkAssignClassTeacher,
  bulkMoveStudents,
  createClassRoom,
  deleteClassRoom,
  enrollStudents,
  getClassRoomById,
  getClassRooms,
  getClassRoomsBySession,
  getClassStudents,
  getClassTeacherHistory,
  getClassTimetable,
  getStudentFullHistory,
  getStudentsByClass,
  getTeacherClassHistory,
  moveStudentSection,
  promoteClassRoom,
  removeClassTeacher,
  removeStudent,
  updateClassRoom,
} from "../controllers/classController.js";

const router = express.Router();

// Specific routes before wildcard /:id routes
const requireAcademicsRead = requireRoleAccess('academics');

router.get('/session/:sessionId', protect, requireAcademicsRead, getClassRoomsBySession);
router.get('/by-class/:className/students', protect, requireRoleAccess('academics', 'VIEW_CLASS_ROSTER', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator'), getStudentsByClass);
router.patch(
  '/bulk-assign-teacher',
  protect,
  requireRoleAccess('academics', 'ASSIGN_CLASS_TEACHER', 'super-admin', 'school-admin', 'principal', 'admin'),
  bulkAssignClassTeacher
);
router.get('/student/:studentId/history', protect, requireRoleAccess('students'), getStudentFullHistory);
router.get(
  '/teacher/:teacherId/class-history',
  protect, requireAcademicsRead,
  getTeacherClassHistory
);

// Classroom CRUD
router.get('/', protect, requireAcademicsRead, getClassRooms);
router.get('/:id', protect, requireAcademicsRead, getClassRoomById);

router.post(
  '/',
  protect,
  requireRoleAccess('academics', 'CREATE_CLASS', 'super-admin', 'school-admin', 'principal', 'admin', 'director'),
  createClassRoom
);

router.put(
  '/:id',
  protect,
  requireRoleAccess('academics', 'EDIT_CLASS', 'super-admin', 'school-admin', 'principal', 'admin'),
  updateClassRoom
);

router.delete(
  '/:id',
  protect,
  requireRoleAccess('academics', 'DELETE_CLASS', 'super-admin', 'school-admin', 'admin'),
  deleteClassRoom
);

// Class Teacher
router.patch(
  '/:id/assign-teacher',
  protect,
  requireRoleAccess('academics', 'ASSIGN_CLASS_TEACHER', 'super-admin', 'school-admin', 'principal', 'admin'),
  assignClassTeacher
);
router.patch(
  '/:id/remove-teacher',
  protect,
  requireRoleAccess('academics', 'REMOVE_CLASS_TEACHER', 'super-admin', 'school-admin', 'principal', 'admin'),
  removeClassTeacher
);
router.get('/:id/teacher-history', protect, requireAcademicsRead, getClassTeacherHistory);

// Students
router.get('/:id/students', protect, requireRoleAccess('academics', 'VIEW_CLASS_ROSTER', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator'), getClassStudents);
router.post(
  '/:id/enroll',
  protect,
  requireRoleAccess('academics', 'ENROLL_STUDENTS', 'super-admin', 'school-admin', 'principal', 'admin'),
  enrollStudents
);
router.post(
  '/:id/students/move',
  protect,
  requireRoleAccess('academics', 'ENROLL_STUDENTS', 'super-admin', 'school-admin', 'principal', 'admin'),
  bulkMoveStudents
);
router.patch(
  '/:id/students/:studentId/move',
  protect,
  requireRoleAccess('academics', 'ENROLL_STUDENTS', 'super-admin', 'school-admin', 'principal', 'admin'),
  moveStudentSection
);
router.delete(
  '/:id/students/:studentId',
  protect,
  requireRoleAccess('academics', 'REMOVE_CLASS_STUDENT', 'super-admin', 'school-admin', 'principal', 'admin'),
  removeStudent
);

// Timetable
router.get('/:id/timetable', protect, requireAcademicsRead, getClassTimetable);
router.patch(
  '/:id/assign-timetable',
  protect,
  requireRoleAccess('academics', 'ASSIGN_TIMETABLE', 'super-admin', 'school-admin', 'principal', 'admin'),
  assignTimetable
);

// Promote
router.post(
  '/:id/promote',
  protect,
  requireRoleAccess('academics', 'PROMOTE_CLASS_ROOM', 'super-admin', 'school-admin', 'principal'),
  promoteClassRoom
);

export default router;
