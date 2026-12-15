import mongoose from 'mongoose';
import tenantPlugin from '../utils/tenantPlugin.js';
import { createDynamicModelProxy } from '../utils/tenantContext.js';

export const CONCESSION_TYPES = ['percentage', 'fixed'];
export const CONCESSION_AUTO_RULES = [
  'none',
  'sibling_2nd',
  'sibling_3rd_plus',
  'staff_ward',
  'early_bird',
  'rte_ews',
];

const FeeConcessionMasterSchema = new mongoose.Schema(
  {
    sessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AcademicSession',
      required: true,
      index: true,
    },
    name: { type: String, required: true, trim: true, maxlength: 100 },
    code: { type: String, required: true, uppercase: true, trim: true, maxlength: 40 },
    type: { type: String, enum: CONCESSION_TYPES, default: 'percentage' },
    value: { type: Number, required: true, min: 0 },
    maxAnnualCap: { type: Number, default: null, min: 0 },
    applicableCategories: { type: [String], default: [] },
    applicableFeeHeadCodes: { type: [String], default: [] },
    excludeDeposit: { type: Boolean, default: true },
    autoRule: { type: String, enum: CONCESSION_AUTO_RULES, default: 'none' },
    earlyBirdCutoffDate: { type: Date, default: null },
    requiresApproval: { type: Boolean, default: false },
    description: { type: String, trim: true, default: '', maxlength: 300 },
    isActive: { type: Boolean, default: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

FeeConcessionMasterSchema.plugin(tenantPlugin);
FeeConcessionMasterSchema.index({ schoolId: 1, sessionId: 1, code: 1 }, { unique: true });

const FeeConcessionMaster =
  mongoose.models.FeeConcessionMaster ||
  mongoose.model('FeeConcessionMaster', FeeConcessionMasterSchema);
export default createDynamicModelProxy('FeeConcessionMaster', FeeConcessionMaster);
