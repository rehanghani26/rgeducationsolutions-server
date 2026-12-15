import mongoose from 'mongoose';
import tenantPlugin from '../utils/tenantPlugin.js';
import { createDynamicModelProxy } from '../utils/tenantContext.js';

export const VEHICLE_TYPES = [
  'AC Bus',
  'Non-AC Bus',
  'Mini-Bus',
  'AC Van',
  'Non-AC Van',
  'Cab / Auto',
  'Other',
];

export const PRORATION_POLICIES = ['half_month_cutoff', 'exact_days', 'full_month'];

const TransportZoneSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true, maxlength: 100 },
    code: { type: String, trim: true, uppercase: true, default: '', maxlength: 30 },
    description: { type: String, trim: true, default: '', maxlength: 250 },
    monthlyFare: { type: Number, required: true, min: 0 },
    oneWayFare: { type: Number, default: null, min: 0 },
    postalCodes: { type: [String], default: [] },
    localities: { type: [String], default: [] },
    isActive: { type: Boolean, default: true },
  },
  { _id: false }
);

const DistanceSlabSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, trim: true },
    label: { type: String, required: true, trim: true, maxlength: 80 },
    minKm: { type: Number, required: true, min: 0 },
    maxKm: { type: Number, default: null, min: 0 },
    monthlyFare: { type: Number, required: true, min: 0 },
    oneWayFare: { type: Number, default: null, min: 0 },
    isActive: { type: Boolean, default: true },
  },
  { _id: false }
);

const VehicleTypeRuleSchema = new mongoose.Schema(
  {
    vehicleType: { type: String, enum: VEHICLE_TYPES, required: true },
    adjustmentMode: {
      type: String,
      enum: ['none', 'fixed_addon', 'percent_surcharge', 'flat_override'],
      default: 'none',
    },
    amount: { type: Number, default: 0 },
    monthlyOverrideFare: { type: Number, default: null, min: 0 },
    notes: { type: String, trim: true, default: '', maxlength: 200 },
  },
  { _id: false }
);

const VehicleOverrideSchema = new mongoose.Schema(
  {
    vehicleId: { type: String, required: true, trim: true },
    vehicleName: { type: String, trim: true, default: '' },
    plate: { type: String, trim: true, default: '' },
    adjustmentMode: {
      type: String,
      enum: ['fixed_addon', 'percent_surcharge', 'flat_override'],
      default: 'fixed_addon',
    },
    amount: { type: Number, default: 0 },
    monthlyOverrideFare: { type: Number, default: null, min: 0 },
    notes: { type: String, trim: true, default: '', maxlength: 200 },
  },
  { _id: false }
);

const StopOverrideSchema = new mongoose.Schema(
  {
    stopId: { type: String, required: true, trim: true },
    stopLabel: { type: String, trim: true, default: '' },
    zoneId: { type: String, trim: true, default: '' },
    distanceKm: { type: Number, default: null, min: 0 },
    monthlyFare: { type: Number, default: null, min: 0 },
    oneWayFare: { type: Number, default: null, min: 0 },
    isBlocked: { type: Boolean, default: false },
  },
  { _id: false }
);

const RouteFeeConfigSchema = new mongoose.Schema(
  {
    routeId: { type: String, required: true, trim: true },
    routeName: { type: String, trim: true, default: '' },
    defaultFare: { type: Number, default: null, min: 0 },
    stopOverrides: { type: [StopOverrideSchema], default: [] },
  },
  { _id: false }
);

const TransportFeeConfigSchema = new mongoose.Schema(
  {
    sessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AcademicSession',
      required: true,
      index: true,
    },
    sessionName: { type: String, trim: true, default: '' },
    billingCycle: {
      type: String,
      enum: ['Monthly', 'Bi-Monthly', 'Quarterly', 'Bi-Annual', 'Annual'],
      default: 'Monthly',
    },
    dueDayOfMonth: { type: Number, default: 10, min: 1, max: 28 },
    prorationPolicy: {
      type: String,
      enum: PRORATION_POLICIES,
      default: 'half_month_cutoff',
    },
    oneWayPercent: { type: Number, default: 60, min: 0, max: 100 },
    exemptMonths: { type: [Number], default: [] },
    cautionDeposit: { type: Number, default: 0, min: 0 },
    defaultRouteFare: { type: Number, default: 0, min: 0 },
    zones: { type: [TransportZoneSchema], default: [] },
    distanceSlabs: { type: [DistanceSlabSchema], default: [] },
    vehicleTypeRules: { type: [VehicleTypeRuleSchema], default: [] },
    vehicleOverrides: { type: [VehicleOverrideSchema], default: [] },
    routeConfigs: { type: [RouteFeeConfigSchema], default: [] },
    notes: { type: String, trim: true, default: '', maxlength: 500 },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    updatedByName: { type: String, trim: true, default: '' },
  },
  { timestamps: true }
);

TransportFeeConfigSchema.plugin(tenantPlugin);
TransportFeeConfigSchema.index({ schoolId: 1, sessionId: 1 }, { unique: true });

const TransportFeeConfig =
  mongoose.models.TransportFeeConfig || mongoose.model('TransportFeeConfig', TransportFeeConfigSchema);
export default createDynamicModelProxy('TransportFeeConfig', TransportFeeConfig);
