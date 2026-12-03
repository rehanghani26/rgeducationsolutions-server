// 2. External packages
import express from "express";

// 5. Middleware
import { protect } from "../middleware/auth.js";
import { requireRoleAccess } from "../middleware/rbac.js";

// 8. Controllers
import {
  getLoginHistory,
  getLogs,
  getRecordActivity,
} from "../controllers/auditLogController.js";

const router = express.Router();

router.get(
  '/',
  protect,
  requireRoleAccess('audit-logs', 'VIEW_AUDIT_LOGS', 'super-admin', 'school-admin', 'principal'),
  getLogs
);
router.get(
  '/login/:userId',
  protect,
  requireRoleAccess('audit-logs', 'VIEW_LOGIN_HISTORY', 'super-admin', 'school-admin', 'principal'),
  getLoginHistory
);
router.get('/:module/:recordId', protect, requireRoleAccess('audit-logs', 'VIEW_RECORD_ACTIVITY', 'super-admin', 'school-admin', 'principal', 'director'), getRecordActivity);

export default router;
