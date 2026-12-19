import { addressLocationSchema } from './addressSchema.js';
import mongoose from "mongoose";

const SchoolSchema = new mongoose.Schema(
  {
    _id: {
      type: String, // Accepts custom central schoolId e.g. "SCH001", "SCH002"
      required: true,
    },
    schoolId: {
      type: String,
      required: true,
      unique: true,
      index: true,
      uppercase: true,
      trim: true,
      immutable: true,
    },
    schoolName: {
      type: String,
      required: [true, "School name is required"],
      trim: true,
    },
    schoolCode: {
      type: String,
      unique: true,
      required: [true, "School code is required"],
      trim: true,
      uppercase: true,
      index: true,
    },
    // Optional collectionName kept for backward compatibility if referenced
    collectionName: {
      type: String,
      trim: true,
      lowercase: true,
      index: true,
    },
    contactEmail: {
      type: String,
      required: [true, "Official contact email is required"],
      trim: true,
      lowercase: true,
    },
    schoolPhone: {
      type: String,
      trim: true,
      default: "",
    },
    alternatePhone: {
      type: String,
      trim: true,
      default: "",
    },
    address: {
      label: { type: String, trim: true },
      location: { type: addressLocationSchema, default: null },
      addressLine1: { type: String, default: "" },
      addressLine2: { type: String, default: "" },
      city: { type: String, default: "" },
      state: { type: String, default: "" },
      country: { type: String, default: "India" },
      postalCode: { type: String, default: "" },
    },
    affiliationNumber: {
      type: String,
      default: "",
    },
    board: {
      type: String,
      default: "CBSE",
    },
    schoolLogo: {
      type: String,
      default: "",
    },
    schoolMotto: {
      type: String,
      default: "",
    },
    status: {
      type: String,
      enum: ["active", "suspended", "provisioning", "ACTIVE", "SUSPENDED"],
      default: "active",
    },
    disabledModules: { type: [String], default: [] },
    accessRevision: { type: Number, default: 0 },
    emailPolicy: {
      type: new mongoose.Schema({
        enabled: Boolean, dailyLimit: Number, monthlyLimit: Number, overallLimit: Number, revision: Number,
        updatedAt: Date, updatedBy: String, reason: String,
      }, { _id: false }), select: false,
    },
    emailMeter: {
      type: new mongoose.Schema({
        day: String, month: String, daily: Number, monthly: Number, overall: Number,
      }, { _id: false }), select: false,
    },
    holdReason: { type: String, default: "" },
    aiSettings: {
      provider: { type: String, enum: ["auto", "groq", "nvidia", "gemini"], default: "auto" },
      dailyRequestLimit: { type: Number, default: null, min: 0 },
      dailyTokenLimit: { type: Number, default: null, min: 0 },
    },
    locationSettings: {
      enabled: { type: Boolean, default: true },
      dailyRequestLimit: { type: Number, default: null, min: 0 },
    },
    accountBilling: {
      enabled: { type: Boolean, default: false },
      userAmount: { type: Number, default: 0 },
      studentAmount: { type: Number, default: 0 },
      termDays: { type: Number, default: 30 },
      reminderDays: { type: Number, default: 7 },
      revision: { type: Number, default: 0 },
      updatedBy: String,
      updatedAt: Date,
    },
    subscriptionPlan: {
      type: String,
      enum: ["trial", "standard", "enterprise"],
      default: "standard",
    },
    primaryAdmin: {
      name: { type: String, default: "" },
      email: { type: String, default: "" },
      phone: { type: String, default: "" },
      userId: { type: String, default: "" },
    },
    metadata: {
      type: Map,
      of: String,
      default: {},
    },
  },
  {
    collection: 'schools',
    timestamps: true,
    _id: false, // Allows custom _id to be passed as string
  }
);

// Pre-save hook: ensure _id and schoolId are in sync
SchoolSchema.pre("validate", function (next) {
  if (!this._id && this.schoolId) {
    this._id = this.schoolId;
  } else if (this._id && !this.schoolId) {
    this.schoolId = this._id;
  }
  next();
});

// Immutability Guard: Reject any update attempting to alter schoolId
SchoolSchema.pre("findOneAndUpdate", function (next) {
  const update = this.getUpdate();
  if (
    update &&
    (update.schoolId !== undefined ||
      (update.$set && update.$set.schoolId !== undefined))
  ) {
    return next(
      new Error(
        "ValidationError: schoolId is permanent and CANNOT be changed after creation."
      )
    );
  }
  next();
});

export default mongoose.model("School", SchoolSchema);
