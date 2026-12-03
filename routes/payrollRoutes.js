// 2. External packages
import express from 'express';

// 5. Middleware
import { protect } from '../middleware/auth.js';
import { requireRoleAccess } from '../middleware/rbac.js';

// 8. Controllers
import {
  assignSalaryStructure,
  disburseBatch,
  disburseSalary,
  getDisbursements,
  getPayrollStaff,
  getPayrollSummary,
  getStaffPayrollDetails
} from '../controllers/payrollController.js';

const router = express.Router();

router.use(protect);

const ALL_STAFF_ROLES = [
  'super-admin',
  'school-admin',
  'admin',
  'principal',
  'director',
  'accountant',
  'teacher',
  'head-teacher',
  'hod',
  'coordinator',
  'librarian',
  'peon',
  'staff',
  'support'
];

const MANAGEMENT_ROLES = [
  'super-admin',
  'school-admin',
  'admin',
  'principal',
  'director',
  'accountant'
];

// Staff Directory (excluding Admin) & Summary
const requirePayrollRead = requireRoleAccess('payroll');

router.get('/staff', requirePayrollRead, getPayrollStaff);

// Individual Staff Comprehensive Details
router.get(
  '/staff/:id/details',
  requirePayrollRead,
  getStaffPayrollDetails
);

router.get('/summary', requirePayrollRead, getPayrollSummary);

router.get(
  '/disbursements',
  requirePayrollRead,
  getDisbursements
);

// Assign Salary Structure (Management and Accountant only)
router.post(
  '/salary-structure',
  requireRoleAccess('payroll', 'ASSIGN_SALARY_STRUCTURE', ...MANAGEMENT_ROLES),
  assignSalaryStructure
);

// Disburse Single Salary
router.post('/disburse', requireRoleAccess('payroll', 'DISBURSE_SALARY', ...MANAGEMENT_ROLES), disburseSalary);

// Batch Disburse Salaries
router.post(
  '/disburse-batch',
  requireRoleAccess('payroll', 'DISBURSE_BATCH', ...MANAGEMENT_ROLES),
  disburseBatch
);

export default router;
