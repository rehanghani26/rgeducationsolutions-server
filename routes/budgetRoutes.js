// 2. External packages
import express from 'express';

// 5. Middleware
import { protect } from '../middleware/auth.js';
import { requireRoleAccess } from '../middleware/rbac.js';

// 8. Controllers
import {
  getBudgetBySession,
  getBudgets,
  reviseBudget,
  saveBudget
} from '../controllers/budgetController.js';

const router = express.Router();

router.use(protect);

// GET endpoints (Accessible to Admins, Principal, Accountant)
const requireBudgetRead = requireRoleAccess('budget');

router.get(
  '/',
  requireBudgetRead,
  getBudgets
);
router.get(
  '/session/:sessionId',
  requireBudgetRead,
  getBudgetBySession
);

// WRITE & REVISION endpoints (Accessible to Super Admin, School Admin, Principal)
router.post(
  '/',
  requireRoleAccess('budget', 'SAVE_BUDGET', 'super-admin', 'school-admin', 'admin', 'principal'),
  saveBudget
);
router.post(
  '/session/:sessionId/revise',
  requireRoleAccess('budget', 'REVISE_BUDGET', 'super-admin', 'school-admin', 'admin', 'principal'),
  reviseBudget
);
router.post(
  '/:sessionId/revise',
  requireRoleAccess('budget', 'REVISE_BUDGET', 'super-admin', 'school-admin', 'admin', 'principal'),
  reviseBudget
);

export default router;
