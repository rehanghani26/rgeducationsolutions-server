import mongoose from 'mongoose';
import { createDynamicModelProxy } from "../utils/tenantContext.js";
import tenantPlugin from "../utils/tenantPlugin.js";

const passwordChangeRequestSchema = new mongoose.Schema(
  {
    schoolId: {
      type: String,
      required: [true, "schoolId is required for tenant isolation"],
      index: true,
      uppercase: true,
      trim: true,
    },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    targetModel: {
      type: String,
      enum: ['User', 'Student'],
      default: 'User',
    },
    userName: { type: String, required: true },
    userEmail: { type: String, default: '' },
    userRole: { type: String, default: 'student' },
    admissionNumber: { type: String, default: '' },
    employeeId: { type: String, default: '' },
    designation: { type: String, default: '' },
    department: { type: String, default: '' },
    className: { type: String, default: '' },
    sectionName: { type: String, default: '' },
    requestedPassword: { type: String, required: true },
    notes: { type: String, default: '' },
    actionType: {
      type: String,
      enum: ['request', 'direct_admin_reset'],
      default: 'request',
    },
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected', 'cancelled'],
      default: 'pending',
    },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    reviewedByName: { type: String, default: '' },
    reviewedAt: { type: Date },
    adminNotes: { type: String, default: '' },
    cancelledBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    cancelledByName: { type: String, default: '' },
    cancelledAt: { type: Date },
    historyLog: [
      {
        action: { type: String, required: true },
        performedBy: { type: String, default: '' },
        performedById: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        timestamp: { type: Date, default: Date.now },
        notes: { type: String, default: '' },
      },
    ],
  },
  { timestamps: true }
);

passwordChangeRequestSchema.index({ schoolId: 1, status: 1, createdAt: -1 });
passwordChangeRequestSchema.index({ schoolId: 1, userId: 1, createdAt: -1 });
passwordChangeRequestSchema.plugin(tenantPlugin);

const PasswordChangeRequest =
  mongoose.models.PasswordChangeRequest ||
  mongoose.model('PasswordChangeRequest', passwordChangeRequestSchema);

export default createDynamicModelProxy('PasswordChangeRequest', PasswordChangeRequest);
