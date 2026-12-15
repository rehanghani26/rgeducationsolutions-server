import mongoose from 'mongoose';
import tenantPlugin from '../utils/tenantPlugin.js';
import { createDynamicModelProxy } from '../utils/tenantContext.js';

const MiscIncomeSchema = new mongoose.Schema(
  {
    incomeNumber: { type: String, required: true, trim: true, uppercase: true },
    sessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AcademicSession',
      required: true,
      index: true,
    },
    title: { type: String, required: true, trim: true, maxlength: 140 },
    category: {
      type: String,
      enum: ['Grant', 'Donation', 'Facility Rent', 'Scrap Sale', 'Canteen Lease', 'Interest', 'Other'],
      default: 'Other',
    },
    amount: { type: Number, required: true, min: 0 },
    receivedDate: { type: Date, default: Date.now },
    paymentMethod: { type: String, trim: true, default: 'Bank Transfer' },
    receivedFrom: { type: String, trim: true, default: '' },
    reference: { type: String, trim: true, default: '' },
    notes: { type: String, trim: true, default: '', maxlength: 350 },
    recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    recordedByName: { type: String, trim: true, default: '' },
  },
  { timestamps: true }
);

MiscIncomeSchema.plugin(tenantPlugin);
MiscIncomeSchema.index({ schoolId: 1, incomeNumber: 1 }, { unique: true });

const MiscIncome = mongoose.models.MiscIncome || mongoose.model('MiscIncome', MiscIncomeSchema);
export default createDynamicModelProxy('MiscIncome', MiscIncome);
