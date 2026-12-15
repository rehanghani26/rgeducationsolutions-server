import mongoose from 'mongoose';
import tenantPlugin from '../utils/tenantPlugin.js';
import { createDynamicModelProxy } from '../utils/tenantContext.js';

const FeeGatewayOrderSchema = new mongoose.Schema(
  {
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
    orderId: { type: String, required: true, trim: true },
    cfOrderId: { type: String, trim: true, default: '' },
    paymentSessionId: { type: String, trim: true, default: '' },
    provider: { type: String, default: 'cashfree', trim: true },
    mode: { type: String, enum: ['sandbox', 'production'], default: 'sandbox' },
    amount: { type: Number, required: true, min: 1 },
    currency: { type: String, default: 'INR', trim: true, uppercase: true },
    selectedInvoiceIds: { type: [String], default: [] },
    selectedItemKeys: { type: [String], default: [] },
    applyWallet: { type: Boolean, default: false },
    customerName: { type: String, trim: true, default: '' },
    customerPhone: { type: String, trim: true, default: '' },
    customerEmail: { type: String, trim: true, default: '' },
    status: {
      type: String,
      enum: ['CREATED', 'ACTIVE', 'PAID', 'FAILED', 'EXPIRED', 'CANCELLED', 'REFUNDED'],
      default: 'CREATED',
      index: true,
    },
    cfPaymentId: { type: String, trim: true, default: '' },
    paymentMethod: { type: String, trim: true, default: '' },
    feePaymentId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeePayment', default: null },
    receiptNumber: { type: String, trim: true, default: '' },
    settledAt: { type: Date, default: null },
    failureReason: { type: String, trim: true, default: '' },
    rawStatusPayload: { type: mongoose.Schema.Types.Mixed, default: null },
    initiatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    initiatedByRole: { type: String, trim: true, default: '' },
    initiatedByName: { type: String, trim: true, default: '' },
  },
  { timestamps: true }
);

FeeGatewayOrderSchema.plugin(tenantPlugin);
FeeGatewayOrderSchema.index({ orderId: 1 }, { unique: true });

const FeeGatewayOrder =
  mongoose.models.FeeGatewayOrder || mongoose.model('FeeGatewayOrder', FeeGatewayOrderSchema);
export default createDynamicModelProxy('FeeGatewayOrder', FeeGatewayOrder);
