import mongoose from 'mongoose';
import tenantPlugin from '../utils/tenantPlugin.js';
import { createDynamicModelProxy } from '../utils/tenantContext.js';

const AppliedConcessionSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, trim: true },
    concessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeeConcessionMaster', default: null },
    name: { type: String, required: true, trim: true, maxlength: 100 },
    code: { type: String, trim: true, uppercase: true, default: '' },
    type: { type: String, enum: ['percentage', 'fixed'], default: 'percentage' },
    value: { type: Number, required: true, min: 0 },
    maxAnnualCap: { type: Number, default: null, min: 0 },
    applicableCategories: { type: [String], default: [] },
    applicableFeeHeadCodes: { type: [String], default: [] },
    excludeDeposit: { type: Boolean, default: true },
    autoRule: { type: String, default: 'none' },
    status: { type: String, enum: ['approved', 'pending', 'rejected'], default: 'approved' },
    reason: { type: String, trim: true, default: '', maxlength: 250 },
    appliedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    appliedByName: { type: String, trim: true, default: '' },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    appliedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const OptionalOptInSchema = new mongoose.Schema(
  {
    feeHeadId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeeHead' },
    feeHeadCode: { type: String, required: true, uppercase: true, trim: true },
    feeHeadName: { type: String, required: true, trim: true },
    amount: { type: Number, required: true, min: 0 },
    optedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const StudentFeePlanSchema = new mongoose.Schema(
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
    className: { type: String, trim: true, default: '' },
    sectionName: { type: String, trim: true, default: '' },
    admissionType: { type: String, trim: true, default: 'New Admission' },
    studentType: { type: String, trim: true, default: 'Day Scholar' },
    classStructureId: { type: mongoose.Schema.Types.ObjectId, ref: 'ClassFeeStructure', default: null },
    concessions: { type: [AppliedConcessionSchema], default: [] },
    optionalOptIns: { type: [OptionalOptInSchema], default: [] },
    creditBalance: { type: Number, default: 0, min: 0 },
    depositHeld: { type: Number, default: 0, min: 0 },
    depositRefunded: { type: Number, default: 0, min: 0 },
    fineFrozenUntil: { type: Date, default: null },
    fineFreezeReason: { type: String, trim: true, default: '' },
    lastSyncedAt: { type: Date, default: Date.now },
    notes: { type: String, trim: true, default: '', maxlength: 500 },
  },
  { timestamps: true }
);

StudentFeePlanSchema.plugin(tenantPlugin);
StudentFeePlanSchema.index({ schoolId: 1, sessionId: 1, studentId: 1 }, { unique: true });

const StudentFeePlan =
  mongoose.models.StudentFeePlan || mongoose.model('StudentFeePlan', StudentFeePlanSchema);
export default createDynamicModelProxy('StudentFeePlan', StudentFeePlan);
