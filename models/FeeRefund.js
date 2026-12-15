import mongoose from 'mongoose';
import tenantPlugin from '../utils/tenantPlugin.js';
import { createDynamicModelProxy } from '../utils/tenantContext.js';

const FeeRefundSchema = new mongoose.Schema(
  {
    refundNumber: { type: String, required: true, trim: true, uppercase: true },
    sessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AcademicSession',
      required: true,
      index: true,
    },
    studentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Student',
      required: true,
      index: true,
    },
    studentName: { type: String, trim: true, default: '' },
    admissionNumber: { type: String, trim: true, uppercase: true, default: '' },
    refundType: {
      type: String,
      enum: ['caution_deposit', 'excess_credit', 'pro_rata_service', 'duplicate_payment', 'other'],
      default: 'caution_deposit',
    },
    sourcePaymentId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeePayment', default: null },
    grossAmount: { type: Number, required: true, min: 0 },
    deductionAmount: { type: Number, default: 0, min: 0 },
    deductionReason: { type: String, trim: true, default: '' },
    netRefundAmount: { type: Number, required: true, min: 0 },
    method: {
      type: String,
      enum: ['Cash', 'Cheque', 'Bank Transfer', 'UPI', 'Gateway Refund'],
      default: 'Bank Transfer',
    },
    reference: { type: String, trim: true, default: '' },
    status: {
      type: String,
      enum: ['pending_approval', 'approved', 'paid', 'rejected'],
      default: 'paid',
    },
    requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    requestedByName: { type: String, trim: true, default: '' },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    approvedByName: { type: String, trim: true, default: '' },
    paidAt: { type: Date, default: null },
    remarks: { type: String, trim: true, default: '', maxlength: 400 },
  },
  { timestamps: true }
);

FeeRefundSchema.plugin(tenantPlugin);
FeeRefundSchema.index({ schoolId: 1, refundNumber: 1 }, { unique: true });

const FeeRefund = mongoose.models.FeeRefund || mongoose.model('FeeRefund', FeeRefundSchema);
export default createDynamicModelProxy('FeeRefund', FeeRefund);
