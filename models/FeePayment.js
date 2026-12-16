import mongoose from 'mongoose';
import tenantPlugin from '../utils/tenantPlugin.js';
import { createDynamicModelProxy } from '../utils/tenantContext.js';

export const PAYMENT_TENDER_METHODS = [
  'Cash',
  'Cheque',
  'UPI',
  'Bank Transfer',
  'Card',
  // Retained for receipts issued before manual-only fee collection.
  'Online',
  'Cashfree',
  'Wallet Credit',
];

const TenderSchema = new mongoose.Schema(
  {
    method: { type: String, enum: PAYMENT_TENDER_METHODS, required: true },
    amount: { type: Number, required: true, min: 0 },
    reference: { type: String, trim: true, default: '' },
    bankName: { type: String, trim: true, default: '' },
    chequeNumber: { type: String, trim: true, default: '' },
    chequeDate: { type: Date, default: null },
    upiId: { type: String, trim: true, default: '' },
    gatewayOrderId: { type: String, trim: true, default: '' },
    gatewayPaymentId: { type: String, trim: true, default: '' },
  },
  { _id: false }
);

const AllocationSchema = new mongoose.Schema(
  {
    invoiceId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeeInvoice', required: true },
    invoiceNumber: { type: String, trim: true, default: '' },
    itemId: { type: String, required: true, trim: true },
    itemKey: { type: String, trim: true, default: '' },
    feeHeadId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeeHead', default: null },
    feeHeadCode: { type: String, uppercase: true, trim: true, default: '' },
    feeHeadName: { type: String, trim: true, default: '' },
    category: { type: String, trim: true, default: '' },
    accountingType: { type: String, default: 'revenue' },
    sourceModule: { type: String, default: 'class_structure' },
    sourceRefId: { type: String, trim: true, default: '' },
    amountApplied: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const FeePaymentSchema = new mongoose.Schema(
  {
    receiptNumber: { type: String, required: true, trim: true, uppercase: true },
    sessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AcademicSession',
      required: true,
      index: true,
    },
    sessionName: { type: String, trim: true, default: '' },
    studentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Student',
      required: true,
      index: true,
    },
    studentName: { type: String, trim: true, default: '' },
    admissionNumber: { type: String, trim: true, uppercase: true, default: '' },
    className: { type: String, trim: true, default: '' },
    sectionName: { type: String, trim: true, default: '' },
    idempotencyKey: { type: String, trim: true, default: null },
    paymentDate: { type: Date, default: Date.now },
    tenders: { type: [TenderSchema], default: [] },
    totalAmount: { type: Number, required: true, min: 0 },
    clearanceStatus: {
      type: String,
      enum: ['cleared', 'pending_clearance', 'bounced', 'voided'],
      default: 'cleared',
      index: true,
    },
    clearedAt: { type: Date, default: null },
    bouncedAt: { type: Date, default: null },
    bounceReason: { type: String, trim: true, default: '' },
    bouncePenaltyInvoiceId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeeInvoice', default: null },
    allocations: { type: [AllocationSchema], default: [] },
    walletCredited: { type: Number, default: 0, min: 0 },
    walletUsed: { type: Number, default: 0, min: 0 },
    gatewayProvider: { type: String, trim: true, default: '' },
    gatewayMode: { type: String, trim: true, default: '' },
    gatewayOrderId: { type: String, trim: true, default: '' },
    gatewayPaymentId: { type: String, trim: true, default: '' },
    collectedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    collectedByName: { type: String, trim: true, default: '' },
    voidedAt: { type: Date, default: null },
    voidReason: { type: String, trim: true, default: '' },
    voidedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    verificationToken: { type: String, required: true, trim: true },
    notes: { type: String, trim: true, default: '', maxlength: 400 },
  },
  { timestamps: true }
);

FeePaymentSchema.plugin(tenantPlugin);
FeePaymentSchema.index({ schoolId: 1, receiptNumber: 1 }, { unique: true });
FeePaymentSchema.index(
  { schoolId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } }
);
FeePaymentSchema.index({ verificationToken: 1 });

const FeePayment = mongoose.models.FeePayment || mongoose.model('FeePayment', FeePaymentSchema);
export default createDynamicModelProxy('FeePayment', FeePayment);
