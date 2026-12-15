import mongoose from 'mongoose';
import tenantPlugin from '../utils/tenantPlugin.js';
import { createDynamicModelProxy } from '../utils/tenantContext.js';

const FinanceLedgerEntrySchema = new mongoose.Schema(
  {
    entryNumber: { type: String, required: true, trim: true, uppercase: true },
    sessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AcademicSession',
      required: true,
      index: true,
    },
    entryDate: { type: Date, default: Date.now, index: true },
    direction: { type: String, enum: ['inflow', 'outflow'], required: true },
    sourceModule: {
      type: String,
      enum: ['fees', 'misc_income', 'expense', 'payroll', 'vendor_payment', 'fee_refund'],
      required: true,
    },
    sourceId: { type: String, required: true, trim: true },
    category: { type: String, trim: true, default: 'General' },
    accountingType: {
      type: String,
      enum: ['revenue', 'expense', 'liability_deposit', 'deposit_refund', 'pass_through', 'fine'],
      default: 'revenue',
    },
    amount: { type: Number, required: true, min: 0 },
    paymentMethod: { type: String, trim: true, default: 'Cash' },
    reference: { type: String, trim: true, default: '' },
    studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Student', default: null },
    description: { type: String, trim: true, default: '', maxlength: 350 },
    isReversal: { type: Boolean, default: false },
    reversedEntryId: { type: mongoose.Schema.Types.ObjectId, ref: 'FinanceLedgerEntry', default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    createdByName: { type: String, trim: true, default: '' },
  },
  { timestamps: true }
);

FinanceLedgerEntrySchema.plugin(tenantPlugin);
FinanceLedgerEntrySchema.index({ schoolId: 1, entryNumber: 1 }, { unique: true });

const FinanceLedgerEntry =
  mongoose.models.FinanceLedgerEntry ||
  mongoose.model('FinanceLedgerEntry', FinanceLedgerEntrySchema);
export default createDynamicModelProxy('FinanceLedgerEntry', FinanceLedgerEntry);
