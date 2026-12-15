import mongoose from 'mongoose';
import tenantPlugin from '../utils/tenantPlugin.js';
import { createDynamicModelProxy } from '../utils/tenantContext.js';

export const FEE_HEAD_CATEGORIES = [
  'academic',
  'admission',
  'exam',
  'lab_activity',
  'transport',
  'hostel',
  'library',
  'inventory',
  'certificate',
  'deposit',
  'fine',
  'custom',
];

export const FEE_ACCOUNTING_TYPES = ['revenue', 'liability_deposit', 'fine', 'pass_through'];

export const FEE_FREQUENCIES = [
  'one_time',
  'monthly',
  'bi_monthly',
  'quarterly',
  'half_yearly',
  'annual',
  'on_demand',
];

export const FEE_ASSIGNMENT_MODES = [
  'class_structure',
  'facility_linked',
  'manual',
  'rule_based',
  'opt_in',
];

export const CROSS_MODULE_SOURCES = [
  'none',
  'library',
  'inventory',
  'certificate',
  'hostel',
  'transport',
];

const FeeHeadSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100,
    },
    code: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      maxlength: 40,
    },
    category: {
      type: String,
      enum: FEE_HEAD_CATEGORIES,
      default: 'custom',
    },
    accountingType: {
      type: String,
      enum: FEE_ACCOUNTING_TYPES,
      default: 'revenue',
    },
    defaultFrequency: {
      type: String,
      enum: FEE_FREQUENCIES,
      default: 'one_time',
    },
    defaultAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    isAmountEditable: {
      type: Boolean,
      default: true,
    },
    taxRate: {
      type: Number,
      default: 0,
      min: 0,
      max: 100,
    },
    taxInclusive: {
      type: Boolean,
      default: false,
    },
    isRefundable: {
      type: Boolean,
      default: false,
    },
    isDiscountable: {
      type: Boolean,
      default: true,
    },
    allowPartialPayment: {
      type: Boolean,
      default: true,
    },
    isOptional: {
      type: Boolean,
      default: false,
    },
    assignmentMode: {
      type: String,
      enum: FEE_ASSIGNMENT_MODES,
      default: 'manual',
    },
    defaultTargetRules: {
      classNames: { type: [String], default: [] },
      studentTypes: { type: [String], default: [] },
      admissionTypes: { type: [String], default: [] },
      genders: { type: [String], default: [] },
      studentCategories: { type: [String], default: [] },
    },
    crossModuleSource: {
      type: String,
      enum: CROSS_MODULE_SOURCES,
      default: 'none',
    },
    autoPostFromSource: {
      type: Boolean,
      default: false,
    },
    allocationPriority: {
      type: Number,
      default: 50,
      min: 1,
      max: 999,
    },
    description: {
      type: String,
      trim: true,
      default: '',
      maxlength: 300,
    },
    isSystem: {
      type: Boolean,
      default: false,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  { timestamps: true }
);

FeeHeadSchema.plugin(tenantPlugin);
FeeHeadSchema.index({ schoolId: 1, code: 1 }, { unique: true });
FeeHeadSchema.index({ schoolId: 1, category: 1, isActive: 1 });

const FeeHead = mongoose.models.FeeHead || mongoose.model('FeeHead', FeeHeadSchema);
export default createDynamicModelProxy('FeeHead', FeeHead);
