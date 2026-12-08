import academicRecordPlugin from '../utils/academicRecordPlugin.js';
import tenantPlugin from '../utils/tenantPlugin.js';
import mongoose from 'mongoose';
import { createDynamicModelProxy } from '../utils/tenantContext.js';

const NoticeReadSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, trim: true },
    userName: { type: String, default: '', trim: true },
    userRole: { type: String, default: '', trim: true },
    readAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const NoticeAckSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, trim: true },
    userName: { type: String, default: '', trim: true },
    userRole: { type: String, default: '', trim: true },
    acknowledgedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const NoticeTimelineSchema = new mongoose.Schema(
  {
    action: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
    },
    label: { type: String, required: true, trim: true },
    details: { type: String, default: '', trim: true },
    actorId: { type: String, default: '', trim: true },
    actorName: { type: String, default: 'System', trim: true },
    actorRole: { type: String, default: 'system', trim: true },
    timestamp: { type: Date, default: Date.now },
    meta: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { _id: false }
);

const noticeSchema = new mongoose.Schema(
  {
    noticeCode: {
      type: String,
      trim: true,
      index: true,
    },
    title: { type: String, required: true, trim: true },
    content: { type: String, required: true, trim: true },
    category: { type: String, default: 'General', trim: true },
    icon: { type: String, default: '📢', trim: true },
    priority: {
      type: String,
      enum: ['low', 'medium', 'high', 'urgent'],
      default: 'medium',
    },
    targetScope: {
      type: String,
      enum: ['all', 'roles'],
      default: 'all',
    },
    targetRoles: {
      type: [String],
      default: ['all'],
    },
    status: {
      type: String,
      enum: ['draft', 'scheduled', 'published', 'expired', 'archived'],
      default: 'published',
      index: true,
    },
    scheduleMode: {
      type: String,
      enum: ['immediate', 'scheduled'],
      default: 'immediate',
    },
    publishAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
    publishedAt: {
      type: Date,
      default: null,
    },
    expiresAt: {
      type: Date,
      default: null,
      index: true,
    },
    expiredAt: {
      type: Date,
      default: null,
    },
    archivedAt: {
      type: Date,
      default: null,
    },
    author: { type: String, default: 'Administration', trim: true },
    createdBy: {
      userId: { type: String, default: '', trim: true },
      name: { type: String, default: '', trim: true },
      role: { type: String, default: '', trim: true },
    },
    updatedBy: {
      userId: { type: String, default: '', trim: true },
      name: { type: String, default: '', trim: true },
      role: { type: String, default: '', trim: true },
    },
    pinned: { type: Boolean, default: false },
    requiresAcknowledgement: { type: Boolean, default: false },
    active: { type: Boolean, default: true },
    notificationConfig: {
      sendNotification: { type: Boolean, default: true },
      channels: {
        inApp: { type: Boolean, default: true },
        push: { type: Boolean, default: true },
        email: { type: Boolean, default: false },
        sms: { type: Boolean, default: false },
      },
      notificationSent: { type: Boolean, default: false },
      notificationSentAt: { type: Date, default: null },
      lastDispatch: { type: mongoose.Schema.Types.Mixed, default: null },
    },
    readBy: {
      type: [NoticeReadSchema],
      default: [],
    },
    acknowledgedBy: {
      type: [NoticeAckSchema],
      default: [],
    },
    timeline: {
      type: [NoticeTimelineSchema],
      default: [],
    },
  },
  { timestamps: true }
);

noticeSchema.index({ schoolId: 1, status: 1, pinned: -1, publishAt: -1, createdAt: -1 });
noticeSchema.index({ schoolId: 1, targetRoles: 1, status: 1 });

noticeSchema.plugin(tenantPlugin);
noticeSchema.plugin(academicRecordPlugin, { collection: 'notices' });

const Notice = mongoose.models.Notice || mongoose.model('Notice', noticeSchema);
export default createDynamicModelProxy('Notice', Notice);
