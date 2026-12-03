// 2. External packages
import express from "express";

// 5. Middleware
import { protect } from "../middleware/auth.js";
import { requireRoleAccess } from "../middleware/rbac.js";

// 8. Controllers
import {
  createExam,
  deleteExam,
  getExamActivity,
  getExamById,
  getExams,
  updateExam,
} from "../controllers/examController.js";

const router = express.Router();

const requireExamsRead = requireRoleAccess('exams');

router.get('/', protect, requireExamsRead, getExams);
router.get('/:id/activity', protect, requireExamsRead, getExamActivity);
router.get('/:id', protect, requireExamsRead, getExamById);
router.post(
  '/',
  protect,
  requireRoleAccess('exams', 'CREATE_EXAM', 'super-admin', 'school-admin', 'admin', 'principal', 'teacher', 'head-teacher', 'director', 'hod', 'coordinator'),
  createExam
);
router.put(
  '/:id',
  protect,
  requireRoleAccess('exams', 'EDIT_EXAM', 'super-admin', 'school-admin', 'admin', 'principal', 'teacher', 'head-teacher', 'director', 'hod', 'coordinator'),
  updateExam
);
router.delete(
  '/:id',
  protect,
  requireRoleAccess('exams', 'DELETE_EXAM', 'super-admin', 'school-admin', 'admin', 'principal'),
  deleteExam
);

export default router;
