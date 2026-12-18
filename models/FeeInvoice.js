import mongoose from 'mongoose';
import tenantPlugin from '../utils/tenantPlugin.js';
import { createDynamicModelProxy } from '../utils/tenantContext.js';

export const INVOICE_TYPES = [
  'regular',
  'school',
  'hostel',
  'transport',
  'custom',
  'arrears',
  'supplementary',
  'cheque_bounce_penalty',
];

export const INVOICE_STATUSES = [
  'unpaid',
  'partial',
  'pending_clearance',
  'paid',
  'overdue',
  'voided',
];

const FeeInvoiceItemSchema = new mongoose.Schema(
  {
    itemKey: { type: String, required: true, trim: true },
    feeHeadId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeeHead', default: null },
    feeHeadCode: { type: String, required: true, uppercase: true, trim: true },
    feeHeadName: { type: String, required: true, trim: true },
    category: { type: String, default: 'academic', trim: true },
    accountingType: {
      type: String,
      enum: ['revenue', 'liability_deposit', 'fine', 'pass_through'],
      default: 'revenue',
    },
    sourceModule: {
      type: String,
      enum: [
        'class_structure',
        'hostel',
        'transport',
        'library',
        'inventory',
        'certificate',
        'custom',
        'arrears',
        'cheque_bounce',
        'opt_in',
      ],
      default: 'class_structure',
    },
    sourceRefId: { type: String, trim: true, default: '' },
    description: { type: String, trim: true, default: '', maxlength: 250 },
    baseAmount: { type: Number, required: true, min: 0 },
    discountAmount: { type: Number, default: 0, min: 0 },
    taxAmount: { type: Number, default: 0, min: 0 },
    taxRate: { type: Number, default: 0, min: 0, max: 100 },
    fineAmount: { type: Number, default: 0, min: 0 },
    netAmount: { type: Number, required: true, min: 0 },
    paidAmount: { type: Number, default: 0, min: 0 },
    waivedAmount: { type: Number, default: 0, min: 0 },
    balanceDue: { type: Number, required: true, min: 0 },
    isRefundable: { type: Boolean, default: false },
    isDiscountable: { type: Boolean, default: true },
    allowPartialPayment: { type: Boolean, default: true },
    isOptional: { type: Boolean, default: false },
    allocationPriority: { type: Number, default: 50 },
    isManualEdit: { type: Boolean, default: false },
    isVoided: { type: Boolean, default: false },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { _id: true }
);

const FeeInvoiceSchema = new mongoose.Schema(
  {
    invoiceNumber: { type: String, required: true, trim: true, uppercase: true },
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
    planId: { type: mongoose.Schema.Types.ObjectId, ref: 'StudentFeePlan', default: null },
    invoiceType: { type: String, enum: INVOICE_TYPES, default: 'regular' },
    billingPeriodKey: { type: String, required: true, trim: true },
    title: { type: String, required: true, trim: true, maxlength: 140 },
    issueDate: { type: Date, default: Date.now },
    dueDate: { type: Date, required: true },
    graceDays: { type: Number, default: 7, min: 0, max: 90 },
    items: { type: [FeeInvoiceItemSchema], default: [] },
    subtotal: { type: Number, default: 0, min: 0 },
    totalDiscount: { type: Number, default: 0, min: 0 },
    totalTax: { type: Number, default: 0, min: 0 },
    totalFine: { type: Number, default: 0, min: 0 },
    grandTotal: { type: Number, default: 0, min: 0 },
    paidAmount: { type: Number, default: 0, min: 0 },
    waivedAmount: { type: Number, default: 0, min: 0 },
    pendingClearanceAmount: { type: Number, default: 0, min: 0 },
    balanceDue: { type: Number, default: 0, min: 0 },
    status: { type: String, enum: INVOICE_STATUSES, default: 'unpaid', index: true },
    sourceSessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'AcademicSession', default: null },
    sourceInvoiceId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeeInvoice', default: null },
    fineLastAssessedAt: { type: Date, default: null },
    // Record the day a fee reminder was sent or reserved by the scheduler.
    lastReminderDay: { type: String, default: '' },
    voidReason: { type: String, trim: true, default: '' },
    voidedAt: { type: Date, default: null },
    notes: { type: String, trim: true, default: '', maxlength: 500 },
  },
  { timestamps: true }
);

FeeInvoiceSchema.plugin(tenantPlugin);
FeeInvoiceSchema.index({ schoolId: 1, sessionId: 1, invoiceNumber: 1 }, { unique: true });
FeeInvoiceSchema.index({ schoolId: 1, sessionId: 1, studentId: 1, billingPeriodKey: 1, invoiceType: 1 });

const FeeInvoice = mongoose.models.FeeInvoice || mongoose.model('FeeInvoice', FeeInvoiceSchema);
export default createDynamicModelProxy('FeeInvoice', FeeInvoice);
