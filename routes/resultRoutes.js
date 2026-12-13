// 2. External packages
import express from "express";

// 5. Middleware
import { protect } from "../middleware/auth.js";
import { requireRoleAccess } from "../middleware/rbac.js";

// 8. Controllers
import {
  bulkUpsertResults,
  deleteResult,
  getClassResults,
  getExamStats,
  getResults,
  getStudentExamResult,
  getStudentResults,
  publishResults,
  updateResult,
} from "../controllers/resultController.js";

const router = express.Router();

const ADMIN_ROLES = ["super-admin", "school-admin", "principal", "head-teacher"];
const TEACHER_ROLES = [...ADMIN_ROLES, "teacher"];

// ─── View Results ──────────────────────────────────────────────────────────────
router.get('/', protect, requireRoleAccess('results', 'VIEW_CLASS_RESULTS', ...TEACHER_ROLES), getResults);
const requireResultsRead = requireRoleAccess('results');

router.get('/student/:studentId', protect, requireResultsRead, getStudentResults);
router.get(
  '/exam/:examId/student/:studentId',
  protect, requireResultsRead,
  getStudentExamResult
);
router.get(
  '/exam/:examId/class/:className',
  protect,
  requireRoleAccess('results', 'VIEW_CLASS_RESULTS', ...TEACHER_ROLES),
  getClassResults
);
router.get(
  '/stats/:examId',
  protect,
  requireRoleAccess('results', 'VIEW_CLASS_RESULTS', ...TEACHER_ROLES),
  getExamStats
);

// ─── Enter / Edit Results ──────────────────────────────────────────────────────
router.post(
  '/bulk',
  protect,
  requireRoleAccess('results', 'ENTER_MARKS', ...TEACHER_ROLES),
  bulkUpsertResults
);
router.put('/:id', protect, requireRoleAccess('results', 'ENTER_MARKS', ...TEACHER_ROLES), updateResult);

// ─── Publish / Delete ──────────────────────────────────────────────────────────
router.put(
  '/exam/:examId/class/:className/publish',
  protect,
  requireRoleAccess('results', 'PUBLISH_RESULTS', ...ADMIN_ROLES),
  publishResults
);
router.delete('/:id', protect, requireRoleAccess('results', 'DELETE_RESULT', ...ADMIN_ROLES), deleteResult);

export default router;
