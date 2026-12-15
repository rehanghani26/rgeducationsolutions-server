import { checkFallback } from '../config/db.js';
import Expense from '../models/Expense.js';
import Fee from '../models/Fee.js';
import Student from '../models/Student.js';
import { FallbackDb } from '../services/dbFallback.js';
import { getPublicGatewayStatus } from '../services/cashfreeService.js';
import { normalizeRole } from '../services/roleAccessService.js';
import {
  addCustomFeeCharge,
  applyHostelMessRebate,
  applyStudentConcession,
  checkStudentNoDuesClearance,
  postInventoryIssuanceToFees,
  postLibraryFineToFees,
  removeStudentConcession,
  resolveBillingSession,
  syncAllClassOrSessionFees,
  syncStudentFees,
  toggleOptionalOptIn,
  waiveInvoiceBalance,
} from '../services/financeBillingService.js';
import {
  generateFeeInvoicePdf,
  generateFeeReceiptPdf,
} from '../services/feeReceiptPdfService.js';
import {
  clearOrBounceCheque,
  collectFeePayment,
  createEnhancedExpense,
  createMiscIncome,
  createStudentGatewayOrder,
  getFinanceDashboardSummary,
  getStudentFeeLedger,
  handleCashfreeWebhook,
  issueFeeRefund,
  listConcessionMasters,
  listSelfChildrenFeeSummaries,
  listStudentFeeDirectory,
  resolveAuthorizedStudentId,
  saveConcessionMaster,
  sendManualFeeReminders,
  verifyAndSettleStudentGatewayOrder,
  verifyReceiptByToken,
  voidFeePayment,
} from '../services/financeOperationsService.js';
import { idOf, roundMoney } from '../services/financeHelpers.js';
import { readProcurement } from '../services/procurementStore.js';
import { unavailableStudentIds } from '../services/studentEnrollmentService.js';
import { logActivity, getRecordActivity } from '../utils/activityLogger.js';
import { escapeRegex } from '../utils/commonUtil.js';
import { parsePagination, paginateResult } from '../utils/paginateQuery.js';
import {
  sendBadRequest,
  sendCreated,
  sendError,
  sendNotFound,
  sendSuccess,
} from '../utils/responseUtil.js';

const enrichFee = (fee) => {
  if (checkFallback()) {
    const stud = FallbackDb.findById('students', fee.studentId);
    return { ...fee, student: stud, studentDetails: stud };
  }
  return fee;
};

const requestOrigin = (req) => {
  const proto = req.get('x-forwarded-proto') || req.protocol || 'http';
  const host = req.get('x-forwarded-host') || req.get('host');
  return host ? `${proto}://${host}` : '';
};

export const getFees = async (req, res) => {
  try {
    const { page, limit, skip, sort, search, status } = parsePagination(req.query);
    const dashboard = await getFinanceDashboardSummary(req).catch(() => null);

    let list = [];
    let total = 0;

    if (checkFallback()) {
      list = FallbackDb.find('fees').map(enrichFee);
      if (search) {
        const term = search.toLowerCase();
        list = list.filter((f) =>
          [f.student?.name, f.studentId, f.status].filter(Boolean)
            .some((v) => String(v).toLowerCase().includes(term))
        );
      }
      if (status) list = list.filter((f) => f.status === status);
      total = list.length;
      list = list.slice(skip, skip + limit);
    } else {
      const filter = {};
      if (status) filter.status = status;
      const sortObj = {};
      const sortField = sort.startsWith('-') ? sort.slice(1) : sort;
      sortObj[sortField] = sort.startsWith('-') ? -1 : 1;

      if (search) {
        const regex = new RegExp(escapeRegex(search), 'i');
        const allFees = await Fee.find(filter).populate('studentId', 'name admissionNumber className sectionName contactNumber');
        const matched = allFees.filter((f) =>
          regex.test(f.studentId?.name || '') ||
          regex.test(String(f.studentId?._id || '')) ||
          regex.test(f.status || '')
        );
        total = matched.length;
        list = matched.slice(skip, skip + limit);
      } else {
        [list, total] = await Promise.all([
          Fee.find(filter)
            .populate('studentId', 'name admissionNumber rollNumber className sectionName contactNumber')
            .sort(sortObj)
            .skip(skip)
            .limit(limit),
          Fee.countDocuments(filter),
        ]);
      }
    }

    const summaryFields = dashboard
      ? {
          collected: dashboard.kpis.collectedThisMonth || dashboard.kpis.totalCollected,
          pending: dashboard.kpis.totalPending,
          invoicesCount: dashboard.kpis.invoicesCount,
          transactions: (dashboard.recentTransactions || []).slice(0, 6).map((t) => ({
            name: t.description || t.category,
            type: t.sourceModule,
            date: t.entryDate ? new Date(t.entryDate).toLocaleDateString('en-IN') : '',
            amount: `${t.direction === 'inflow' ? '+' : '-'}${roundMoney(t.amount)}`,
          })),
          overdue: (dashboard.overdueAccounts || []).slice(0, 6).map((o) => ({
            name: o.name,
            class: o.class,
            days: o.days,
            amount: roundMoney(o.amountDue),
          })),
        }
      : {};

    return sendSuccess(res, undefined, {
      fees: list,
      ...summaryFields,
      ...paginateResult(list, total, { page, limit }),
    });
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const getFeeById = async (req, res) => {
  try {
    const { id } = req.params;
    const store = readProcurement(req);
    const feeDoc = checkFallback()
      ? FallbackDb.findById('fees', id)
      : await Fee.findById(id).populate('studentId').catch(() => null);
    const student =
      feeDoc?.studentId
        ? feeDoc.studentId
        : await store.get('students', id).catch(() => null);

    if (!feeDoc && !student) return sendNotFound(res, 'Fee record not found');
    const resolvedStudentId = idOf(student) || idOf(feeDoc?.studentId) || id;
    if (['student', 'parent'].includes(normalizeRole(req.user?.role))) {
      await resolveAuthorizedStudentId(req, resolvedStudentId);
    }
    const ledger = await getStudentFeeLedger(req, resolvedStudentId).catch(() => null);
    return sendSuccess(res, undefined, {
      fee: feeDoc ? enrichFee(feeDoc) : null,
      ledger,
    });
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const getFeeActivity = async (req, res) => {
  try {
    const logs = await getRecordActivity('finance', req.params.id);
    return sendSuccess(res, undefined, { logs, loginHistory: [] });
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const updateFee = async (req, res) => {
  try {
    const { id } = req.params;
    const { amountPending, dueDate, status } = req.body;
    const update = {};
    if (amountPending !== undefined) update.amountPending = Number(amountPending);
    if (dueDate) update.dueDate = dueDate;
    if (status) update.status = status;

    let fee = null;
    if (checkFallback()) {
      fee = FallbackDb.update('fees', id, update);
      if (fee) fee = enrichFee(fee);
    } else {
      fee = await Fee.findByIdAndUpdate(id, update, { new: true }).populate('studentId');
    }
    if (!fee) return sendNotFound(res, 'Fee record not found');

    await logActivity({
      userId: req.user?._id || req.user?.id,
      action: 'UPDATE',
      module: 'finance',
      recordId: id,
      details: `Updated fee record for ${fee.studentId?.name || fee.student?.name || 'student'}`,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return sendSuccess(res, 'Fee record updated', { fee });
  } catch (error) {
    return sendError(res, error.message || 'Server error', error.statusCode || 500, error);
  }
};

export const collectFee = async (req, res) => {
  try {
    const { studentId, feeId } = req.body;
    let resolvedStudentId = studentId;
    if (!resolvedStudentId && feeId) {
      const feeDoc = checkFallback()
        ? FallbackDb.findById('fees', feeId)
        : await Fee.findById(feeId).lean().catch(() => null);
      resolvedStudentId = feeDoc?.studentId ? String(feeDoc.studentId) : '';
    }
    const result = await collectFeePayment(req, { ...req.body, studentId: resolvedStudentId });
    return sendSuccess(res, 'Payment recorded successfully', {
      payment: result.payment,
      receiptNumber: result.payment?.receiptNumber,
    });
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const getExpenses = async (req, res) => {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const store = readProcurement(req);
    const session = await resolveBillingSession(store, req.query?.sessionId).catch(() => null);
    let allExpenses = [];

    if (checkFallback()) {
      allExpenses = FallbackDb.find('expenses') || [];
    } else {
      allExpenses = session
        ? await Expense.find({ sessionId: idOf(session) }).sort({ date: -1 }).lean()
        : await Expense.find().sort({ date: -1 }).lean();
    }
    allExpenses.sort((a, b) => new Date(b.date || b.createdAt) - new Date(a.date || a.createdAt));
    const totalAmount = roundMoney(
      allExpenses.filter((e) => e.approvalStatus !== 'voided').reduce((s, e) => s + Number(e.amount || 0), 0)
    );
    const data = allExpenses.slice(skip, skip + limit);
    return sendSuccess(res, undefined, {
      expenses: data,
      total: totalAmount,
      ...paginateResult(data, allExpenses.length, { page, limit }),
    });
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const createExpense = async (req, res) => {
  try {
    const data = await createEnhancedExpense(req, req.body);
    await logActivity({
      userId: req.user?._id || req.user?.id,
      action: 'CREATE',
      module: 'finance',
      recordId: idOf(data.expense),
      details: `Logged expense: ${data.expense.title} (${data.expense.amount})`,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return sendCreated(res, 'Expense logged successfully', data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const exportFees = async (req, res) => {
  try {
    const dir = await listStudentFeeDirectory(req);
    const excluded = new Set((await unavailableStudentIds(req)).map(String));
    const rows = (dir.students || [])
      .filter((s) => !excluded.has(String(s.studentId)))
      .map((s) =>
        [
          s.name,
          s.admissionNumber,
          s.className,
          s.studentType,
          s.totalBilled,
          s.totalDiscount,
          s.totalFine,
          s.paidAmount,
          s.balanceDue,
          s.status,
          s.nextDueDate ? new Date(s.nextDueDate).toISOString().slice(0, 10) : '',
        ]
          .map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`)
          .join(',')
      );

    const headers = [
      'Student',
      'Admission No.',
      'Class',
      'Type',
      'Total Billed',
      'Discount',
      'Late Fine',
      'Paid',
      'Balance Due',
      'Status',
      'Next Due Date',
    ];
    const csv = [headers.join(','), ...rows].join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename=fees-ledger.csv');
    return res.send(csv);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

// ─── New Dynamic Fees & Finance Endpoints ─────────────────────────────────────
export const getDashboardSummary = async (req, res) => {
  try {
    const data = await getFinanceDashboardSummary(req);
    return sendSuccess(res, undefined, data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const getStudentFeeDirectory = async (req, res) => {
  try {
    const data = await listStudentFeeDirectory(req);
    return sendSuccess(res, undefined, data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const getMyFees = async (req, res) => {
  try {
    const children = await listSelfChildrenFeeSummaries(req);
    return sendSuccess(res, undefined, { children, gatewayStatus: getPublicGatewayStatus() });
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const getStudentLedger = async (req, res) => {
  try {
    const data = await getStudentFeeLedger(req, req.params.studentId, {
      sessionId: req.query?.sessionId,
    });
    return sendSuccess(res, undefined, data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const syncStudentLedger = async (req, res) => {
  try {
    await syncStudentFees(req, req.params.studentId, { sessionId: req.body?.sessionId });
    const data = await getStudentFeeLedger(req, req.params.studentId);
    return sendSuccess(res, 'Student fee ledger synchronized with Payment Configuration.', data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const syncBulkLedgers = async (req, res) => {
  try {
    const data = await syncAllClassOrSessionFees(req, req.body);
    return sendSuccess(res, `Synchronized fees for ${data.count} student(s).`, data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const addCustomCharge = async (req, res) => {
  try {
    const data = await addCustomFeeCharge(req, req.body);
    return sendCreated(res, `Posted custom charge to ${data.count} student ledger(s).`, data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const chargeFromLibraryFine = async (req, res) => {
  try {
    const data = await postLibraryFineToFees(req, req.params.loanId);
    return sendCreated(res, 'Library fine posted to Student Fee Ledger.', data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const chargeFromInventoryIssuance = async (req, res) => {
  try {
    const data = await postInventoryIssuanceToFees(req, req.params.issuanceId);
    return sendCreated(res, 'Store issuance posted to Student Fee Ledger.', data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const toggleStudentOptIn = async (req, res) => {
  try {
    const authorizedStudentId = await resolveAuthorizedStudentId(req, req.params.studentId);
    await toggleOptionalOptIn(req, authorizedStudentId, req.body);
    const data = await getStudentFeeLedger(req, authorizedStudentId);
    return sendSuccess(res, 'Optional fee subscription updated.', data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const postStudentConcession = async (req, res) => {
  try {
    const data = await applyStudentConcession(req, req.params.studentId, req.body);
    return sendCreated(res, 'Concession applied to student fee plan.', data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const deleteStudentConcession = async (req, res) => {
  try {
    const data = await removeStudentConcession(req, req.params.studentId, req.params.entryId);
    return sendSuccess(res, 'Concession removed from student fee plan.', data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const applyHostelRebate = async (req, res) => {
  try {
    const data = await applyHostelMessRebate(req, req.params.studentId, req.body);
    return sendSuccess(res, 'Hostel mess leave rebate applied.', data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const waiveInvoice = async (req, res) => {
  try {
    const data = await waiveInvoiceBalance(req, req.params.id, req.body);
    return sendSuccess(res, 'Invoice waiver applied.', data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const postPaymentCollection = async (req, res) => {
  try {
    const result = await collectFeePayment(req, req.body);
    return sendCreated(res, `Fee receipt ${result.payment.receiptNumber} issued.`, {
      payment: result.payment,
      duplicate: result.duplicate,
    });
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const updateCheque = async (req, res) => {
  try {
    const result = await clearOrBounceCheque(req, req.params.id, req.body);
    return sendSuccess(res, `Cheque marked as ${result.payment.clearanceStatus}.`, {
      payment: result.payment,
    });
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const voidReceipt = async (req, res) => {
  try {
    const result = await voidFeePayment(req, req.params.id, req.body);
    return sendSuccess(res, `Receipt ${result.payment.receiptNumber} voided cleanly.`, result);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const downloadReceiptPdf = async (req, res) => {
  try {
    const { buffer, payment } = await generateFeeReceiptPdf(req, req.params.id, {
      origin: requestOrigin(req),
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${payment.receiptNumber || 'receipt'}.pdf"`
    );
    return res.send(buffer);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const downloadInvoicePdf = async (req, res) => {
  try {
    const { buffer, invoice } = await generateFeeInvoicePdf(req, req.params.id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${invoice.invoiceNumber || 'challan'}.pdf"`
    );
    return res.send(buffer);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const getGatewayStatus = async (_req, res) => {
  return sendSuccess(res, undefined, { gateway: getPublicGatewayStatus() });
};

export const createGatewayOrder = async (req, res) => {
  try {
    const data = await createStudentGatewayOrder(req, req.body);
    return sendCreated(res, 'Cashfree payment session created.', data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const verifyGatewayOrder = async (req, res) => {
  try {
    const data = await verifyAndSettleStudentGatewayOrder(req, req.body?.orderId || req.params.orderId);
    return sendSuccess(
      res,
      data.verified ? 'Online payment verified and receipt issued.' : 'Payment status checked.',
      data
    );
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const cashfreeWebhookHandler = async (req, res) => {
  try {
    const data = await handleCashfreeWebhook(req);
    return res.status(200).json({ success: true, ...data });
  } catch (error) {
    const code = error.statusCode || 400;
    return res.status(code).json({ success: false, message: error.message });
  }
};

export const verifyReceiptPublic = async (req, res) => {
  try {
    const data = await verifyReceiptByToken(req.params.token);
    return sendSuccess(res, undefined, data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const getConcessions = async (req, res) => {
  try {
    const data = await listConcessionMasters(req);
    return sendSuccess(res, undefined, data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const createConcession = async (req, res) => {
  try {
    const data = await saveConcessionMaster(req, null, req.body);
    return sendCreated(res, 'Concession template created.', data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const updateConcession = async (req, res) => {
  try {
    const data = await saveConcessionMaster(req, req.params.id, req.body);
    return sendSuccess(res, 'Concession template updated.', data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const postFeeRefund = async (req, res) => {
  try {
    const data = await issueFeeRefund(req, req.body);
    return sendCreated(res, `Refund ${data.refund.refundNumber} issued.`, { refund: data.refund });
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const getMiscIncome = async (req, res) => {
  try {
    const store = readProcurement(req);
    const session = await resolveBillingSession(store, req.query?.sessionId);
    const items = await store.find('miscIncomes', { sessionId: idOf(session) });
    return sendSuccess(res, undefined, { session, miscIncomes: items });
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const postMiscIncome = async (req, res) => {
  try {
    const data = await createMiscIncome(req, req.body);
    return sendCreated(res, 'Miscellaneous income recorded.', data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const sendFeeReminders = async (req, res) => {
  try {
    const data = await sendManualFeeReminders(req, req.body);
    return sendSuccess(res, `Fee reminders sent to ${data.sentCount} student/parent recipient(s).`, data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

export const getStudentClearance = async (req, res) => {
  try {
    const authorizedStudentId = await resolveAuthorizedStudentId(req, req.params.studentId);
    const data = await checkStudentNoDuesClearance(req, authorizedStudentId);
    return sendSuccess(res, undefined, data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};
