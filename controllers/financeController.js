import { writeProcurement } from '../services/procurementStore.js';
import { findScopedEnrollment, unavailableStudentIds } from '../services/studentEnrollmentService.js';
import { academicError, getAcademicScope } from '../utils/academicScope.js';
// 3. Configuration
import { checkFallback } from '../config/db.js';

// 4. Models
import Fee from '../models/Fee.js';
import Expense from '../models/Expense.js';
import Student from '../models/Student.js';

// 6. Services
import { FallbackDb } from '../services/dbFallback.js';

// 7. Utilities
import { parsePagination, paginateResult } from '../utils/paginateQuery.js';
import { logActivity, getRecordActivity } from '../utils/activityLogger.js';
import { escapeRegex } from '../utils/commonUtil.js';
import {
  sendSuccess,
  sendCreated,
  sendBadRequest,
  sendNotFound,
  sendError
} from '../utils/responseUtil.js';

/**
 * Enriches fallback fee records with student profile details.
 *
 * @param {Object} fee - Fee record.
 * @returns {Object} Fee record with populated student details.
 */
const enrichFee = (fee) => {
  if (checkFallback()) {
    const stud = FallbackDb.findById('students', fee.studentId);
    return { ...fee, student: stud, studentDetails: stud };
  }
  return fee;
};

/**
 * Retrieves paginated fee records with student population and search filtering.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const getFees = async (req, res) => {
  try {
    const { page, limit, skip, sort, search, status } = parsePagination(req.query);

    if (checkFallback()) {
      let list = FallbackDb.find('fees').map(enrichFee);
      if (search) {
        const term = search.toLowerCase();
        list = list.filter((f) =>
          [f.student?.name, f.studentId, f.status].filter(Boolean)
            .some((v) => String(v).toLowerCase().includes(term))
        );
      }
      if (status) list = list.filter((f) => f.status === status);
      const total = list.length;
      const data = list.slice(skip, skip + limit);
      return sendSuccess(res, undefined, {
        fees: data,
        ...paginateResult(data, total, { page, limit })
      });
    }

    const filter = {};
    if (status) filter.status = status;

    const sortObj = {};
    const sortField = sort.startsWith('-') ? sort.slice(1) : sort;
    sortObj[sortField] = sort.startsWith('-') ? -1 : 1;

    let fees = await Fee.find(filter)
      .populate('studentId', 'name admissionNumber rollNumber classId sectionId contactNumber')
      .sort(sortObj)
      .skip(skip)
      .limit(limit);

    if (search) {
      const regex = new RegExp(escapeRegex(search), 'i');
      const allFees = await Fee.find(filter).populate('studentId', 'name admissionNumber');
      const matched = allFees.filter((f) =>
        regex.test(f.studentId?.name || '') ||
        regex.test(String(f.studentId?._id || '')) ||
        regex.test(f.status || '')
      );
      const total = matched.length;
      fees = matched.slice(skip, skip + limit);
      return sendSuccess(res, undefined, {
        fees,
        ...paginateResult(fees, total, { page, limit })
      });
    }

    const total = await Fee.countDocuments(filter);
    return sendSuccess(res, undefined, {
      fees,
      ...paginateResult(fees, total, { page, limit })
    });
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

/**
 * Retrieves a single fee record by ID.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const getFeeById = async (req, res) => {
  try {
    const { id } = req.params;
    let fee = null;

    if (checkFallback()) {
      fee = FallbackDb.findById('fees', id);
      if (fee) fee = enrichFee(fee);
    } else {
      fee = await Fee.findById(id).populate('studentId');
    }

    if (!fee) return sendNotFound(res, 'Fee record not found');
    return sendSuccess(res, undefined, { fee });
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

/**
 * Retrieves activity logs for a specific fee record.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const getFeeActivity = async (req, res) => {
  try {
    const { id } = req.params;
    const logs = await getRecordActivity('finance', id);
    return sendSuccess(res, undefined, { logs, loginHistory: [] });
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

/**
 * Updates fee details (amount pending, due date, status).
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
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
    return sendError(res, error.message || 'Server error', 500, error);
  }
};

/**
 * Records a student fee collection / transaction.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const collectFee = async (req, res) => {
  try {
    const { studentId, feeId, amount, method, reference } = req.body;
    const paidAmount = Number(amount);

    if (isNaN(paidAmount) || paidAmount <= 0) {
      return sendBadRequest(res, 'Please provide a valid payment amount');
    }

    let targetStudentId = studentId;
    let targetFeeId = feeId;

    if (req.user.role === 'student') {
      let resolvedStudentId = '';
      if (checkFallback()) {
        const student = FallbackDb.findOne('students', { user: req.user.id }) || FallbackDb.findById('students', req.user.profileId);
        if (student) resolvedStudentId = student.id;
      } else {
        let student = await Student.findOne({ user: req.user._id });
        if (!student && req.user.profileId) {
          student = await Student.findById(req.user.profileId);
        }
        if (student) resolvedStudentId = student._id.toString();
      }

      if (!resolvedStudentId) {
        return sendNotFound(res, 'Student profile not found for logged in user');
      }
      targetStudentId = resolvedStudentId;
      targetFeeId = undefined; // Force student lookup by studentId rather than arbitrary feeId
    }

    if (!targetStudentId && !targetFeeId) {
      return sendBadRequest(res, 'Student ID or Fee ID is required');
    }


    const scope = getAcademicScope();
    const enrollment = scope && targetStudentId && !targetFeeId ? await findScopedEnrollment(req, targetStudentId) : null;
    if (scope && targetStudentId && !targetFeeId && !enrollment) {
      throw academicError('The student has no enrollment in the selected academic session.', 409);
    }
    const placement = enrollment ? { classId: enrollment.classId, className: enrollment.className } : {};
    let feeRecord = null;

    if (scope) {
      const payment = {
        amount: paidAmount, method: method || 'Online',
        reference: reference || 'REF-' + Math.random().toString(36).slice(2, 11).toUpperCase(),
        date: new Date(),
      };
      if (!['Cash', 'Cheque', 'Online', 'Bank Transfer'].includes(payment.method)) {
        return sendBadRequest(res, 'Choose a valid payment method.');
      }
      feeRecord = await writeProcurement(req, ['academicSessions', 'fees'], async (store) => {
        await store.lockAcademicSettings();
        const active = await store.get('academicSessions', scope.sessionId);
        if (!active?.isCurrent) throw academicError('The academic session changed. Reload the fee ledger.', 409);
        const current = targetFeeId ? await store.get('fees', targetFeeId)
          : await store.one('fees', { sessionId: scope.sessionId, studentId: targetStudentId });
        if (targetFeeId && (!current || String(current.sessionId) !== scope.sessionId)) {
          throw academicError('Fee ledger not found in this academic session.', 404);
        }
        const amountPending = Math.max(0, (current?.amountPending ?? 20000) - paidAmount);
        const changes = {
          amountPaid: (current?.amountPaid || 0) + paidAmount,
          amountPending,
          status: amountPending === 0 ? 'paid' : 'partial',
          transactions: [...(current?.transactions || []), payment],
        };
        if (current) return store.update('fees', current._id || current.id, changes);
        return store.create('fees', {
          ...changes, ...placement, studentId: targetStudentId, sessionId: scope.sessionId,
          dueDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        });
      });
      if (checkFallback()) feeRecord = enrichFee(feeRecord);
      else feeRecord = await Fee.findById(feeRecord._id).populate('studentId');
    } else if (checkFallback()) {
      feeRecord = targetFeeId
        ? FallbackDb.findById('fees', targetFeeId)
        : FallbackDb.findOne('fees', { studentId: targetStudentId });

      if (!feeRecord && targetFeeId) return sendNotFound(res, 'Fee ledger not found in the selected session.');
      if (!feeRecord) {
        feeRecord = FallbackDb.create('fees', {
          studentId: targetStudentId,
          ...placement,
          amountPaid: 0,
          amountPending: 20000,
          status: 'unpaid',
          dueDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
          transactions: [],
        });
      }

      const newPaid = feeRecord.amountPaid + paidAmount;
      const newPending = Math.max(0, feeRecord.amountPending - paidAmount);
      const newStatus = newPending === 0 ? 'paid' : 'partial';

      const tx = {
        date: new Date().toISOString(),
        amount: paidAmount,
        method: method || 'Online',
        reference: reference || `REF-${Math.random().toString(36).substring(3, 9).toUpperCase()}`,
      };

      feeRecord = FallbackDb.update('fees', feeRecord.id, {
        amountPaid: newPaid,
        amountPending: newPending,
        status: newStatus,
        transactions: [...(feeRecord.transactions || []), tx],
      });
      feeRecord = enrichFee(feeRecord);
    } else {
      feeRecord = targetFeeId
        ? await Fee.findById(targetFeeId)
        : await Fee.findOne({ studentId: targetStudentId });

      if (!feeRecord && targetFeeId) return sendNotFound(res, 'Fee ledger not found in the selected session.');
      if (!feeRecord) {
        const studentObj = await Student.findById(targetStudentId);
        if (!studentObj) return sendNotFound(res, 'Student record not found');

        feeRecord = new Fee({
          studentId: targetStudentId,
          ...placement,
          amountPaid: 0,
          amountPending: 20000,
          dueDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        });
      }

      feeRecord.amountPaid += paidAmount;
      feeRecord.amountPending = Math.max(0, feeRecord.amountPending - paidAmount);
      feeRecord.status = feeRecord.amountPending === 0 ? 'paid' : 'partial';

      feeRecord.transactions.push({
        amount: paidAmount,
        method: method || 'Online',
        reference: reference || `REF-${Math.random().toString(36).substring(3, 9).toUpperCase()}`,
      });

      await feeRecord.save();
      feeRecord = await Fee.findById(feeRecord._id).populate('studentId');
    }

    const recordId = feeRecord.id || feeRecord._id;
    await logActivity({
      userId: req.user?._id || req.user?.id,
      action: 'CREATE',
      module: 'finance',
      recordId,
      details: `Collected ₹${paidAmount} fee payment`,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      metadata: { amount: paidAmount, method: method || 'Online', reference },
    });

    return sendSuccess(res, 'Payment recorded successfully', { fee: feeRecord });
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

/**
 * Retrieves paginated organizational expenses.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const getExpenses = async (req, res) => {
  try {
    const { page, limit, skip } = parsePagination(req.query);

    if (checkFallback()) {
      const list = FallbackDb.find('expenses') || [];
      list.sort((a, b) => new Date(b.date) - new Date(a.date));
      const total = list.length;
      const data = list.slice(skip, skip + limit);
      return sendSuccess(res, undefined, {
        expenses: data,
        ...paginateResult(data, total, { page, limit })
      });
    }

    const [expenses, total] = await Promise.all([
      Expense.find().sort({ date: -1 }).skip(skip).limit(limit),
      Expense.countDocuments(),
    ]);

    return sendSuccess(res, undefined, {
      expenses,
      ...paginateResult(expenses, total, { page, limit })
    });
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

/**
 * Creates and logs a new operational expense.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const createExpense = async (req, res) => {
  try {
    const data = req.body;
    let newRecord = null;

    if (checkFallback()) {
      newRecord = FallbackDb.create('expenses', {
        title: data.title,
        amount: Number(data.amount) || 0,
        category: data.category,
        date: data.date || new Date().toISOString(),
        refInvoice: data.refInvoice || '',
      });
    } else {
      const expense = new Expense(data);
      newRecord = await expense.save();
    }

    await logActivity({
      userId: req.user?._id || req.user?.id,
      action: 'CREATE',
      module: 'finance',
      recordId: newRecord.id || newRecord._id,
      details: `Logged expense: ${data.title} (₹${data.amount})`,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    return sendCreated(res, 'Expense logged successfully', { expense: newRecord });
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};

/**
 * Exports all fee records as CSV.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const exportFees = async (req, res) => {
  try {
    const excluded = await unavailableStudentIds(req);
    let fees = [];
    if (checkFallback()) {
      fees = FallbackDb.find('fees').filter((fee) => !excluded.includes(String(fee.studentId))).map(enrichFee);
    } else {
      fees = await Fee.find({ studentId: { $nin: excluded } }).populate('studentId', 'name admissionNumber');
    }

    const headers = ['Student', 'Admission No.', 'Paid', 'Pending', 'Status', 'Due Date'];
    const rows = fees.map((f) => [
      f.studentId?.name || f.student?.name,
      f.studentId?.admissionNumber || f.student?.admissionNumber,
      f.amountPaid, f.amountPending, f.status, f.dueDate,
    ].map((v) => `"${String(v || '').replace(/"/g, '""')}"`).join(','));

    const csv = [headers.join(','), ...rows].join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename=fees.csv');
    return res.send(csv);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Server error', error.statusCode || 500, error);
  }
};
