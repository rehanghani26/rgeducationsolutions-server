import express from 'express';
import { protect } from '../middleware/auth.js';
import { normalizeRole, requireRoleAccess } from '../middleware/rbac.js';
import {
  addCustomCharge,
  applyHostelRebate,
  chargeFromInventoryIssuance,
  chargeFromLibraryFine,
  collectFee,
  submitFeePayment,
  reviewFeePayment,
  createConcession,
  createExpense,
  deleteStudentConcession,
  downloadInvoicePdf,
  downloadReceiptPdf,
  exportFees,
  getConcessions,
  getDashboardSummary,
  getExpenses,
  getFeeActivity,
  getFeeById,
  getFees,
  getMiscIncome,
  getMyFees,
  getStudentClearance,
  getStudentFeeDirectory,
  getStudentLedger,
  postFeeRefund,
  postMiscIncome,
  postPaymentCollection,
  postStudentConcession,
  sendFeeReminders,
  syncBulkLedgers,
  syncStudentLedger,
  toggleStudentOptIn,
  updateCheque,
  updateConcession,
  updateFee,
  voidReceipt,
  waiveInvoice,
} from '../controllers/financeController.js';
import * as paymentConfig from '../controllers/paymentConfigController.js';

const router = express.Router();

const rejectPortalRoles = (req, res, next) => {
  if (['student', 'parent'].includes(normalizeRole(req.user?.role))) {
    return res.status(403).json({
      success: false,
      message: 'This finance endpoint is restricted to authorized finance staff.',
    });
  }
  return next();
};

const protectStaff = [protect, rejectPortalRoles];

// Payment Configuration (Settings -> Payment Configuration 4-Tab Engine)
const requireConfigRead = requireRoleAccess('settings');
const requireConfigWrite = requireRoleAccess(
  'settings',
  'UPDATE_SETTINGS',
  'super-admin',
  'school-admin'
);

router.get('/config', protectStaff, requireConfigRead, paymentConfig.getWorkspace);
router.put('/config/global', protectStaff, requireConfigWrite, paymentConfig.saveGlobalPolicies);
router.put('/config/school-fees', protectStaff, requireConfigWrite, paymentConfig.saveClassStructure);
router.post('/config/school-fees/bulk', protectStaff, requireConfigWrite, paymentConfig.bulkApplyClassStructure);
router.put('/config/transport', protectStaff, requireConfigWrite, paymentConfig.saveTransportConfig);
router.post('/config/transport/simulate', protectStaff, requireConfigRead, paymentConfig.simulateTransportFare);
router.put('/config/hostel', protectStaff, requireConfigWrite, paymentConfig.saveHostelConfig);
router.post('/config/fee-heads', protectStaff, requireConfigWrite, paymentConfig.createFeeHead);
router.put('/config/fee-heads/:id', protectStaff, requireConfigWrite, paymentConfig.updateFeeHead);
router.delete('/config/fee-heads/:id', protectStaff, requireConfigWrite, paymentConfig.deleteFeeHead);
router.post('/config/clone', protectStaff, requireConfigWrite, paymentConfig.cloneFromSession);

// Fees & Finance RBAC Middleware
const requireFeesRead = requireRoleAccess('fees');
const requireCollect = requireRoleAccess(
  'fees',
  'COLLECT_FEE',
  'super-admin',
  'school-admin',
  'accountant',
  'principal'
);
const requireEditFee = requireRoleAccess(
  'fees',
  'EDIT_FEE_RECORD',
  'super-admin',
  'school-admin',
  'accountant'
);
const requireExpenseWrite = requireRoleAccess(
  'fees',
  'ADD_EXPENSE',
  'super-admin',
  'school-admin',
  'accountant'
);
// Dynamic Ledger, Dashboard & Directory
router.get('/dashboard', protectStaff, requireFeesRead, getDashboardSummary);
router.get('/directory', protectStaff, requireFeesRead, getStudentFeeDirectory);
router.get('/my-fees', protect, requireFeesRead, getMyFees);
router.get('/students/:studentId/ledger', protect, requireFeesRead, getStudentLedger);
router.post('/students/:studentId/sync', protectStaff, requireCollect, syncStudentLedger);
router.post('/students/:studentId/opt-in', protect, requireFeesRead, toggleStudentOptIn);
router.post('/students/:studentId/concessions', protectStaff, requireEditFee, postStudentConcession);
router.delete('/students/:studentId/concessions/:entryId', protectStaff, requireEditFee, deleteStudentConcession);
router.post('/students/:studentId/hostel-rebate', protectStaff, requireEditFee, applyHostelRebate);
router.post('/sync-bulk', protectStaff, requireEditFee, syncBulkLedgers);

// Custom Charges & Cross-Module Posting
router.post('/charges/custom', protectStaff, requireCollect, addCustomCharge);
router.post('/charges/from-library/:loanId', protectStaff, requireCollect, chargeFromLibraryFine);
router.post('/charges/from-inventory/:issuanceId', protectStaff, requireCollect, chargeFromInventoryIssuance);

// Invoices & Waivers & Challans
router.post('/invoices/:id/waive', protectStaff, requireEditFee, waiveInvoice);
router.get('/invoices/:id/pdf', protect, requireFeesRead, downloadInvoicePdf);

// Payments, Cheques, Voids & Official Receipt PDFs
router.post('/payments', protectStaff, requireCollect, postPaymentCollection);
router.post('/payments/:id/cheque', protectStaff, requireEditFee, updateCheque);
router.post('/payments/:id/void', protectStaff, requireEditFee, voidReceipt);
router.get('/payments/:id/receipt-pdf', protect, requireFeesRead, downloadReceiptPdf);

router.post('/payment-requests', protect, requireRoleAccess('fees', 'PAY_ONLINE_FEE', 'student'), submitFeePayment);
router.post('/payment-requests/:id/review', protectStaff, requireCollect, reviewFeePayment);

// Concessions Master, Refunds, Misc Income, Reminders, Clearance
router.get('/concessions', protectStaff, requireFeesRead, getConcessions);
router.post('/concessions', protectStaff, requireEditFee, createConcession);
router.put('/concessions/:id', protectStaff, requireEditFee, updateConcession);
router.post('/refunds', protectStaff, requireEditFee, postFeeRefund);
router.get('/misc-income', protectStaff, requireFeesRead, getMiscIncome);
router.post('/misc-income', protectStaff, requireExpenseWrite, postMiscIncome);
router.post('/reminders/send', protectStaff, requireCollect, sendFeeReminders);
router.get('/clearance/:studentId', protect, requireFeesRead, getStudentClearance);

// Backward-Compatible Legacy Routes (/finance/fees*, /finance/expenses)
router.get(
  '/fees/export/csv',
  protect,
  requireRoleAccess('fees', 'EXPORT_FINANCE', 'super-admin', 'school-admin', 'accountant', 'principal'),
  rejectPortalRoles,
  exportFees
);
router.get('/fees', protectStaff, requireFeesRead, getFees);
router.get('/fees/:id/activity', protectStaff, requireFeesRead, getFeeActivity);
router.get('/fees/:id', protect, requireFeesRead, getFeeById);
router.put('/fees/:id', protectStaff, requireEditFee, updateFee);
router.post('/fees/collect', protectStaff, requireCollect, collectFee);
router.get('/expenses', protectStaff, requireFeesRead, getExpenses);
router.post('/expenses', protectStaff, requireExpenseWrite, createExpense);

export default router;
