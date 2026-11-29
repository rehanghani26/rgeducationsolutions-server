import mongoose from 'mongoose';
import tenantPlugin from '../utils/tenantPlugin.js';
import { createDynamicModelProxy } from '../utils/tenantContext.js';

/**
 * Per-user notification channel & module opt-in/out preferences.
 */
const NotificationPreferenceSchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: true,
      trim: true,
    },
    channels: {
      inApp: { type: Boolean, default: true },
      email: { type: Boolean, default: true },
      sms: { type: Boolean, default: true },
      push: { type: Boolean, default: true },
    },
    mutedModules: {
      type: [String],
      default: [],
    },
    moduleChannels: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
  },
  { timestamps: true }
);

NotificationPreferenceSchema.index({ schoolId: 1, userId: 1 }, { unique: true });

NotificationPreferenceSchema.plugin(tenantPlugin);

const NotificationPreference =
  mongoose.models.NotificationPreference ||
  mongoose.model('NotificationPreference', NotificationPreferenceSchema);

export default createDynamicModelProxy('NotificationPreference', NotificationPreference);
