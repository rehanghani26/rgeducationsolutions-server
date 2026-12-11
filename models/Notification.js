import academicRecordPlugin from '../utils/academicRecordPlugin.js';
import tenantPlugin from '../utils/tenantPlugin.js';
import mongoose from 'mongoose';
import { createDynamicModelProxy } from '../utils/tenantContext.js';

const ReadReceiptSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, trim: true },
    readAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const NotificationSchema = new mongoose.Schema(
  {
    title: {
      type: String,
      required: true,
      trim: true,
    },
    message: {
      type: String,
      required: true,
      trim: true,
    },
    date: {
      type: Date,
      default: Date.now,
    },
    module: {
      type: String,
      default: 'general',
      trim: true,
      lowercase: true,
      index: true,
    },
    eventKey: {
      type: String,
      default: '',
      trim: true,
      index: true,
    },
    type: {
      type: String,
      enum: [
        'academic',
        'attendance',
        'leave',
        'inventory',
        'finance',
        'hr',
        'notice',
        'library',
        'security',
        'general',
        'system',
      ],
      default: 'general',
    },
    priority: {
      type: String,
      enum: ['low', 'normal', 'high', 'urgent'],
      default: 'normal',
    },
    targetMode: {
      type: String,
      enum: ['users', 'roles', 'broadcast'],
      default: 'roles',
    },
    recipientUserIds: {
      type: [String],
      default: [],
      index: true,
    },
    roleVisibility: {
      type: [String],
      default: [],
    },
    readBy: {
      type: [ReadReceiptSchema],
      default: [],
    },
    dismissedBy: {
      type: [String],
      default: [],
    },
    actionUrl: {
      type: String,
      default: '',
      trim: true,
    },
    entityType: {
      type: String,
      default: '',
      trim: true,
    },
    entityId: {
      type: String,
      default: '',
      trim: true,
    },
    actor: {
      userId: { type: String, default: '' },
      name: { type: String, default: '' },
      role: { type: String, default: '' },
    },
    delivery: {
      inApp: { type: Boolean, default: true },
      email: {
        sent: { type: Number, default: 0 },
        failed: { type: Number, default: 0 },
      },
      sms: {
        sent: { type: Number, default: 0 },
        failed: { type: Number, default: 0 },
      },
      push: {
        sent: { type: Number, default: 0 },
        failed: { type: Number, default: 0 },
      },
    },
    dedupeKey: {
      type: String,
      default: undefined,
      index: true,
      sparse: true,
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
  },
  {
    timestamps: true,
  }
);

NotificationSchema.index({ schoolId: 1, date: -1 });
NotificationSchema.index({ schoolId: 1, recipientUserIds: 1, date: -1 });
NotificationSchema.index({ schoolId: 1, module: 1, date: -1 });

NotificationSchema.plugin(tenantPlugin);
NotificationSchema.plugin(academicRecordPlugin, { collection: 'notifications' });

const Notification =
  mongoose.models.Notification || mongoose.model('Notification', NotificationSchema);
export default createDynamicModelProxy('Notification', Notification);
