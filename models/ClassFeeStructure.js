import mongoose from 'mongoose';
import { CLASS_ENUM } from '../constants/index.js';
import tenantPlugin from '../utils/tenantPlugin.js';
import { createDynamicModelProxy } from '../utils/tenantContext.js';

export const BILLING_CYCLES = ['Monthly', 'Bi-Monthly', 'Quarterly', 'Bi-Annual', 'Annual'];

const ClassFeeItemSchema = new mongoose.Schema(
  {
    feeHeadId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'FeeHead',
    },
    feeHeadCode: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
    },
    feeHeadName: {
      type: String,
      required: true,
      trim: true,
    },
    category: {
      type: String,
      default: 'academic',
      trim: true,
    },
    amount: {
      type: Number,
      required: true,
      min: 0,
    },
    frequency: {
      type: String,
      enum: ['one_time', 'monthly', 'bi_monthly', 'quarterly', 'half_yearly', 'annual', 'custom'],
      default: 'quarterly',
    },
    applicableMonths: {
      type: [Number],
      default: [],
    },
    dueDayOfMonth: {
      type: Number,
      default: 10,
      min: 1,
      max: 28,
    },
    customDueDates: {
      type: [String],
      default: [],
    },
    admissionScope: {
      type: String,
      enum: ['all', 'new_only', 'existing_only'],
      default: 'all',
    },
    scholarScope: {
      type: String,
      enum: ['all', 'day_scholar_only', 'hosteller_only'],
      default: 'all',
    },
    streamOrCategory: {
      type: String,
      trim: true,
      default: '',
    },
    isMandatory: {
      type: Boolean,
      default: true,
    },
    isRefundable: {
      type: Boolean,
      default: false,
    },
    taxRate: {
      type: Number,
      default: 0,
      min: 0,
      max: 100,
    },
    notes: {
      type: String,
      trim: true,
      default: '',
      maxlength: 250,
    },
  },
  { _id: true }
);

const ClassFeeStructureSchema = new mongoose.Schema(
  {
    sessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AcademicSession',
      required: true,
      index: true,
    },
    sessionName: {
      type: String,
      trim: true,
      default: '',
    },
    className: {
      type: String,
      enum: CLASS_ENUM,
      required: true,
      trim: true,
    },
    displayName: {
      type: String,
      trim: true,
      default: '',
      maxlength: 120,
    },
    billingCycle: {
      type: String,
      enum: BILLING_CYCLES,
      default: 'Quarterly',
    },
    dueDayOfMonth: {
      type: Number,
      default: 10,
      min: 1,
      max: 28,
    },
    graceDays: {
      type: Number,
      default: 7,
      min: 0,
      max: 90,
    },
    lateFineOverride: {
      enabled: { type: Boolean, default: false },
      policy: {
        type: String,
        enum: ['None', 'Flat Fee', 'Percentage', 'Per Day', 'Slab Based'],
        default: 'Flat Fee',
      },
      amount: { type: Number, default: 0, min: 0 },
      maxCapAmount: { type: Number, default: 1000, min: 0 },
    },
    items: {
      type: [ClassFeeItemSchema],
      default: [],
    },
    annualizedTotal: {
      type: Number,
      default: 0,
      min: 0,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    notes: {
      type: String,
      trim: true,
      default: '',
      maxlength: 500,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    updatedByName: {
      type: String,
      trim: true,
      default: '',
    },
  },
  { timestamps: true }
);

ClassFeeStructureSchema.plugin(tenantPlugin);
ClassFeeStructureSchema.index({ schoolId: 1, sessionId: 1, className: 1 }, { unique: true });

const ClassFeeStructure =
  mongoose.models.ClassFeeStructure || mongoose.model('ClassFeeStructure', ClassFeeStructureSchema);
export default createDynamicModelProxy('ClassFeeStructure', ClassFeeStructure);
