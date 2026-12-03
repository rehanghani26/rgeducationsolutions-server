// 2. External packages
import express from "express";

// 5. Middleware
import { protect } from "../middleware/auth.js";
import { requireRoleAccess } from "../middleware/rbac.js";

// 8. Controllers
import {
  collectFee,
  createExpense,
  exportFees,
  getExpenses,
  getFeeActivity,
  getFeeById,
  getFees,
  updateFee,
} from "../controllers/financeController.js";

const router = express.Router();

router.get(
  '/fees/export/csv',
  protect,
  requireRoleAccess('fees', 'EXPORT_FINANCE', 'super-admin', 'school-admin', 'accountant', 'principal'),
  exportFees
);
const requireFeesRead = requireRoleAccess('fees');

router.get('/fees', protect, requireFeesRead, getFees);
router.get('/fees/:id/activity', protect, requireFeesRead, getFeeActivity);
router.get('/fees/:id', protect, requireFeesRead, getFeeById);
router.put(
  '/fees/:id',
  protect,
  requireRoleAccess('fees', 'EDIT_FEE_RECORD', 'super-admin', 'school-admin', 'accountant'),
  updateFee
);
router.post(
  '/fees/collect',
  protect,
  requireRoleAccess('fees', 'COLLECT_FEE', 'super-admin', 'school-admin', 'accountant'),
  collectFee
);
router.get('/expenses', protect, requireFeesRead, getExpenses);
router.post(
  '/expenses',
  protect,
  requireRoleAccess('fees', 'ADD_EXPENSE', 'super-admin', 'school-admin', 'accountant'),
  createExpense
);

export default router;
