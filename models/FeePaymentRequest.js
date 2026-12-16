import mongoose from 'mongoose';
import tenantPlugin from '../utils/tenantPlugin.js';

const schema = new mongoose.Schema(
  {
    studentId: { type: mongoose.Schema.Types.ObjectId, required: true, ref: 'Student' },
    sessionId: { type: mongoose.Schema.Types.ObjectId, required: true, ref: 'AcademicSession' },
    studentName: String,
    admissionNumber: String,
    amount: { type: Number, required: true, min: 0.01 },
    method: { type: String, enum: ['UPI', 'Bank Transfer', 'Cash'], required: true },
    reference: String,
    selectedInvoiceIds: [String],
    status: { type: String, enum: ['pending', 'approved', 'rejected'], required: true },
    requestKey: { type: String, required: true },
    reviewedBy: String,
    reviewedByName: String,
    reviewedAt: Date,
    reason: String,
    receiptNumber: String,
  },
  { timestamps: true }
);

schema.plugin(tenantPlugin);
schema.index({ schoolId: 1, studentId: 1, requestKey: 1 }, { unique: true });
schema.index(
  { schoolId: 1, sessionId: 1, studentId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: 'pending' },
  }
);

export default mongoose.models.FeePaymentRequest || mongoose.model('FeePaymentRequest', schema);
