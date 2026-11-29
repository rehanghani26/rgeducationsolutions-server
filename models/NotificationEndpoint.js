import mongoose from 'mongoose';
import tenantPlugin from '../utils/tenantPlugin.js';
import { createDynamicModelProxy } from '../utils/tenantContext.js';

/**
 * Stores registered push delivery targets per user and school:
 * - web_push: Browser Push API VAPID subscription (endpoint + keys)
 * - sns_mobile: Native/FCM/APNs device token + AWS SNS EndpointArn
 */
const NotificationEndpointSchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    userRole: {
      type: String,
      default: '',
      trim: true,
      lowercase: true,
    },
    channel: {
      type: String,
      enum: ['web_push', 'sns_mobile'],
      required: true,
      index: true,
    },
    platform: {
      type: String,
      enum: ['web', 'android', 'ios'],
      default: 'web',
    },
    // Web Push subscription payload
    endpoint: {
      type: String,
      default: '',
      trim: true,
    },
    keys: {
      p256dh: { type: String, default: '' },
      auth: { type: String, default: '' },
    },
    // AWS SNS Mobile Push fields
    deviceToken: {
      type: String,
      default: '',
      trim: true,
    },
    snsPlatformApplicationArn: {
      type: String,
      default: '',
      trim: true,
    },
    snsEndpointArn: {
      type: String,
      default: '',
      trim: true,
    },
    deviceLabel: {
      type: String,
      default: '',
      trim: true,
    },
    userAgent: {
      type: String,
      default: '',
      trim: true,
    },
    isActive: {
      type: Boolean,
      default: true,
      index: true,
    },
    lastUsedAt: {
      type: Date,
      default: Date.now,
    },
    lastError: {
      type: String,
      default: '',
    },
  },
  { timestamps: true }
);

NotificationEndpointSchema.index({ schoolId: 1, userId: 1, isActive: 1 });
NotificationEndpointSchema.index({ schoolId: 1, endpoint: 1 }, { sparse: true });
NotificationEndpointSchema.index({ schoolId: 1, deviceToken: 1 }, { sparse: true });

NotificationEndpointSchema.plugin(tenantPlugin);

const NotificationEndpoint =
  mongoose.models.NotificationEndpoint ||
  mongoose.model('NotificationEndpoint', NotificationEndpointSchema);

export default createDynamicModelProxy('NotificationEndpoint', NotificationEndpoint);
