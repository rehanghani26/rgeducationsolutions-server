// 2. External packages
import express from 'express';

// 5. Middleware
import { protect } from '../middleware/auth.js';
import { requireRoleAccess } from '../middleware/rbac.js';

// 8. Controllers
import {
  createHomework,
  deleteHomework,
  getHomework,
  getHomeworkActivity,
  getHomeworkById,
  gradeSubmission,
  submitHomework,
  updateHomework,
} from '../controllers/homeworkController.js';

const router = express.Router();

// ─── Read (all authenticated users) ─────────────────────────────────────────
const requireHomeworkRead = requireRoleAccess('homework');

router.get('/', protect, requireHomeworkRead, getHomework);
router.get('/:id/activity', protect, requireHomeworkRead, getHomeworkActivity);
router.get('/:id', protect, requireHomeworkRead, getHomeworkById);

// ─── Write (admin + teaching roles) ─────────────────────────────────────────
router.post(
  '/',
  protect,
  requireRoleAccess('homework', 'ASSIGN_HOMEWORK', 'super-admin', 'school-admin', 'principal', 'teacher', 'head-teacher', 'hod', 'coordinator'),
  createHomework
);
router.put(
  '/:id',
  protect,
  requireRoleAccess('homework', 'EDIT_HOMEWORK', 'super-admin', 'school-admin', 'principal', 'teacher', 'head-teacher', 'hod', 'coordinator'),
  updateHomework
);
router.delete(
  '/:id',
  protect,
  requireRoleAccess('homework', 'DELETE_HOMEWORK', 'super-admin', 'school-admin', 'principal'),
  deleteHomework
);

// ─── Student submit ──────────────────────────────────────────────────────────
router.post('/:id/submit', protect, requireRoleAccess('homework', 'SUBMIT_HOMEWORK', 'student'), submitHomework);

// ─── Teacher/admin grade submission ─────────────────────────────────────────
router.put(
  '/:id/grade/:submId',
  protect,
  requireRoleAccess('homework', 'EVALUATE_HOMEWORK', 'super-admin', 'school-admin', 'principal', 'teacher', 'head-teacher', 'hod', 'coordinator'),
  gradeSubmission
);

export default router;
