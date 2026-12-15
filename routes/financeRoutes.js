import express from 'express';
import { protect } from '../middleware/auth.js';
import { normalizeRole, requireRoleAccess } from '../middleware/rbac.js';
import {
  addCustomCharge,
  applyHostelRebate,
  chargeFromInventoryIssuance,
  chargeFromLibraryFine,
  collectFee,
  createConcession,
  createExpense,
  createGatewayOrder,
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
  getGatewayStatus,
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
  verifyGatewayOrder,
  voidReceipt,
  waiveInvoice,
} from '../controllers/financeController.js';
import * as paymentConfig from '../controllers/paymentConfigController.js';

const router = express.Router();

// Payment Configuration (Settings -> Payment Configuration 4-Tab Engine)
const requireConfigRead = requireRoleAccess('settings');
const requireConfigWrite = requireRoleAccess(
  'settings',
  'UPDATE_SETTINGS',
  'super-admin',
  'school-admin'
);

router.get('/config', protect, requireConfigRead, paymentConfig.getWorkspace);
router.put('/config/global', protect, requireConfigWrite, paymentConfig.saveGlobalPolicies);
router.put('/config/school-fees', protect, requireConfigWrite, paymentConfig.saveClassStructure);
router.post('/config/school-fees/bulk', protect, requireConfigWrite, paymentConfig.bulkApplyClassStructure);
router.put('/config/transport', protect, requireConfigWrite, paymentConfig.saveTransportConfig);
router.post('/config/transport/simulate', protect, requireConfigRead, paymentConfig.simulateTransportFare);
router.put('/config/hostel', protect, requireConfigWrite, paymentConfig.saveHostelConfig);
router.post('/config/fee-heads', protect, requireConfigWrite, paymentConfig.createFeeHead);
router.put('/config/fee-heads/:id', protect, requireConfigWrite, paymentConfig.updateFeeHead);
router.delete('/config/fee-heads/:id', protect, requireConfigWrite, paymentConfig.deleteFeeHead);
router.post('/config/clone', protect, requireConfigWrite, paymentConfig.cloneFromSession);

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
const rejectPortalRoles = (req, res, next) => {
  if (['student', 'parent'].includes(normalizeRole(req.user?.role))) {
    return res.status(403).json({
      success: false,
      message: 'This finance endpoint is restricted to authorized finance staff.',
    });
  }
  return next();
};

// Dynamic Ledger, Dashboard & Directory
router.get('/dashboard', protect, requireFeesRead, rejectPortalRoles, getDashboardSummary);
router.get('/directory', protect, requireFeesRead, rejectPortalRoles, getStudentFeeDirectory);
router.get('/my-fees', protect, requireFeesRead, getMyFees);
router.get('/students/:studentId/ledger', protect, requireFeesRead, getStudentLedger);
router.post('/students/:studentId/sync', protect, requireCollect, syncStudentLedger);
router.post('/students/:studentId/opt-in', protect, requireFeesRead, toggleStudentOptIn);
router.post('/students/:studentId/concessions', protect, requireEditFee, postStudentConcession);
router.delete('/students/:studentId/concessions/:entryId', protect, requireEditFee, deleteStudentConcession);
router.post('/students/:studentId/hostel-rebate', protect, requireEditFee, applyHostelRebate);
router.post('/sync-bulk', protect, requireEditFee, syncBulkLedgers);

// Custom Charges & Cross-Module Posting
router.post('/charges/custom', protect, requireCollect, addCustomCharge);
router.post('/charges/from-library/:loanId', protect, requireCollect, chargeFromLibraryFine);
router.post('/charges/from-inventory/:issuanceId', protect, requireCollect, chargeFromInventoryIssuance);

// Invoices & Waivers & Challans
router.post('/invoices/:id/waive', protect, requireEditFee, waiveInvoice);
router.get('/invoices/:id/pdf', protect, requireFeesRead, downloadInvoicePdf);

// Payments, Cheques, Voids & Official Receipt PDFs
router.post('/payments', protect, requireCollect, postPaymentCollection);
router.post('/payments/:id/cheque', protect, requireEditFee, updateCheque);
router.post('/payments/:id/void', protect, requireEditFee, voidReceipt);
router.get('/payments/:id/receipt-pdf', protect, requireFeesRead, downloadReceiptPdf);

// Cashfree Payment Gateway (supports Admin/Accountant + Student/Parent self-pay; ownership enforced in service!)
router.get('/gateway/status', protect, requireFeesRead, getGatewayStatus);
router.post('/gateway/cashfree/create-order', protect, requireFeesRead, createGatewayOrder);
router.post('/gateway/cashfree/verify', protect, requireFeesRead, verifyGatewayOrder);

// Concessions Master, Refunds, Misc Income, Reminders, Clearance
router.get('/concessions', protect, requireFeesRead, rejectPortalRoles, getConcessions);
router.post('/concessions', protect, requireEditFee, createConcession);
router.put('/concessions/:id', protect, requireEditFee, updateConcession);
router.post('/refunds', protect, requireEditFee, postFeeRefund);
router.get('/misc-income', protect, requireFeesRead, rejectPortalRoles, getMiscIncome);
router.post('/misc-income', protect, requireExpenseWrite, postMiscIncome);
router.post('/reminders/send', protect, requireCollect, rejectPortalRoles, sendFeeReminders);
router.get('/clearance/:studentId', protect, requireFeesRead, getStudentClearance);

// Backward-Compatible Legacy Routes (/finance/fees*, /finance/expenses)
router.get(
  '/fees/export/csv',
  protect,
  requireRoleAccess('fees', 'EXPORT_FINANCE', 'super-admin', 'school-admin', 'accountant', 'principal'),
  rejectPortalRoles,
  exportFees
);
router.get('/fees', protect, requireFeesRead, rejectPortalRoles, getFees);
router.get('/fees/:id/activity', protect, requireFeesRead, rejectPortalRoles, getFeeActivity);
router.get('/fees/:id', protect, requireFeesRead, getFeeById);
router.put('/fees/:id', protect, requireEditFee, updateFee);
router.post('/fees/collect', protect, requireCollect, collectFee);
router.get('/expenses', protect, requireFeesRead, rejectPortalRoles, getExpenses);
router.post('/expenses', protect, requireExpenseWrite, createExpense);

export default router;
