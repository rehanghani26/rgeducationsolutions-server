import mongoose from 'mongoose';
import tenantPlugin from '../utils/tenantPlugin.js';
import { createDynamicModelProxy } from '../utils/tenantContext.js';

const RoomTypeTariffSchema = new mongoose.Schema(
  {
    roomType: { type: String, required: true, trim: true, maxlength: 50 },
    monthlyRoomRent: { type: Number, default: 0, min: 0 },
    monthlyMessFee: { type: Number, default: 0, min: 0 },
    monthlyLaundryFee: { type: Number, default: 0, min: 0 },
    monthlyUtilityFee: { type: Number, default: 0, min: 0 },
    cautionDepositOverride: { type: Number, default: null, min: 0 },
    isActive: { type: Boolean, default: true },
  },
  { _id: false }
);

const RoomOverrideSchema = new mongoose.Schema(
  {
    roomId: { type: String, required: true, trim: true },
    block: { type: String, trim: true, default: '' },
    roomNumber: { type: String, trim: true, default: '' },
    roomType: { type: String, trim: true, default: 'Normal' },
    monthlyRoomRent: { type: Number, default: 0, min: 0 },
    monthlyMessFee: { type: Number, default: 0, min: 0 },
    notes: { type: String, trim: true, default: '', maxlength: 200 },
  },
  { _id: false }
);

const HostelCustomAddonSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, trim: true },
    feeHeadId: { type: mongoose.Schema.Types.ObjectId, ref: 'FeeHead', default: null },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    amount: { type: Number, default: 0, min: 0 },
    frequency: {
      type: String,
      enum: ['one_time', 'monthly', 'quarterly', 'annual'],
      default: 'monthly',
    },
    isOptional: { type: Boolean, default: true },
  },
  { _id: false }
);

const HostelFeeConfigSchema = new mongoose.Schema(
  {
    sessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AcademicSession',
      required: true,
      index: true,
    },
    sessionName: { type: String, trim: true, default: '' },
    hostelId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Hostel',
      required: true,
    },
    hostelName: { type: String, trim: true, default: '' },
    billingCycle: {
      type: String,
      enum: ['Monthly', 'Bi-Monthly', 'Quarterly', 'Bi-Annual', 'Annual'],
      default: 'Monthly',
    },
    dueDayOfMonth: { type: Number, default: 10, min: 1, max: 28 },
    prorationPolicy: {
      type: String,
      enum: ['half_month_cutoff', 'exact_days', 'full_month'],
      default: 'half_month_cutoff',
    },
    transferAdjustmentPolicy: {
      type: String,
      enum: ['immediate_prorate', 'next_cycle'],
      default: 'immediate_prorate',
    },
    cautionDeposit: { type: Number, default: 0, min: 0 },
    admissionKitFee: { type: Number, default: 0, min: 0 },
    messRebateEnabled: { type: Boolean, default: true },
    messRebateMinDays: { type: Number, default: 7, min: 1, max: 60 },
    messRebatePerDay: { type: Number, default: 0, min: 0 },
    roomTypeTariffs: { type: [RoomTypeTariffSchema], default: [] },
    roomOverrides: { type: [RoomOverrideSchema], default: [] },
    customAddons: { type: [HostelCustomAddonSchema], default: [] },
    isActive: { type: Boolean, default: true },
    notes: { type: String, trim: true, default: '', maxlength: 500 },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    updatedByName: { type: String, trim: true, default: '' },
  },
  { timestamps: true }
);

HostelFeeConfigSchema.plugin(tenantPlugin);
HostelFeeConfigSchema.index({ schoolId: 1, sessionId: 1, hostelId: 1 }, { unique: true });

const HostelFeeConfig =
  mongoose.models.HostelFeeConfig || mongoose.model('HostelFeeConfig', HostelFeeConfigSchema);
export default createDynamicModelProxy('HostelFeeConfig', HostelFeeConfig);
