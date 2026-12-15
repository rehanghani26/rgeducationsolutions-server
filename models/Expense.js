import academicRecordPlugin from '../utils/academicRecordPlugin.js';
import mongoose from 'mongoose';
import { createDynamicModelProxy } from '../utils/tenantContext.js';

const ExpenseSchema = new mongoose.Schema(
  {
    expenseNumber: { type: String, trim: true, uppercase: true, default: '' },
    title: { type: String, required: true, trim: true },
    amount: { type: Number, required: true, min: 0 },
    category: {
      type: String,
      required: true,
      enum: [
        'Utilities',
        'Payroll',
        'Maintenance',
        'Academic Supplies',
        'Transport',
        'Food Services',
        'Operations',
        'Events',
        'Repairs',
        'Others',
      ],
      default: 'Others',
    },
    date: { type: Date, required: true, default: Date.now },
    refInvoice: { type: String, trim: true, default: '' },
    paymentMethod: {
      type: String,
      enum: ['Cash', 'UPI', 'Bank Transfer', 'Cheque', 'Card', 'Online'],
      default: 'Bank Transfer',
    },
    paidTo: { type: String, trim: true, default: '' },
    vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', default: null },
    budgetBucket: {
      type: String,
      enum: ['none', 'salary', 'schoolRequirements', 'operationalBuffer'],
      default: 'none',
    },
    approvalStatus: {
      type: String,
      enum: ['approved', 'pending', 'rejected', 'voided'],
      default: 'approved',
    },
    notes: { type: String, trim: true, default: '', maxlength: 400 },
    recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    recordedByName: { type: String, trim: true, default: '' },
  },
  { timestamps: true }
);

ExpenseSchema.plugin(academicRecordPlugin, { collection: 'expenses' });

const Expense = mongoose.models.Expense || mongoose.model('Expense', ExpenseSchema);
export default createDynamicModelProxy('Expense', Expense);
