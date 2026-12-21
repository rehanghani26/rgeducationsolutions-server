import mongoose from 'mongoose';
import tenantPlugin from '../utils/tenantPlugin.js';

const BirthdayWishSchema = new mongoose.Schema(
  {
    schoolId: {
      type: String,
      required: [true, 'schoolId is required for birthday wish isolation'],
      index: true,
      uppercase: true,
      trim: true,
    },
    personKey: {
      type: String,
      required: true,
      trim: true,
    },
    personType: {
      type: String,
      enum: ['student', 'teacher', 'user'],
      required: true,
    },
    personId: {
      type: String,
      required: true,
      trim: true,
    },
    personName: {
      type: String,
      default: '',
      trim: true,
    },
    email: {
      type: String,
      default: '',
      lowercase: true,
      trim: true,
    },
    dayKey: {
      type: String,
      required: true,
      trim: true,
    },
    wishYear: {
      type: Number,
      required: true,
    },
    inAppSent: {
      type: Boolean,
      default: false,
    },
    emailStatus: {
      type: String,
      enum: [
        'pending',
        'sent',
        'failed',
        'blocked',
        'skipped_unverified',
        'skipped_no_email',
        'skipped_disabled',
      ],
      default: 'pending',
    },
    attemptCount: {
      type: Number,
      default: 0,
    },
    sentAt: {
      type: Date,
      default: null,
    },
    lastAttemptAt: {
      type: Date,
      default: null,
    },
    lastError: {
      type: String,
      default: '',
      trim: true,
    },
    triggerSource: {
      type: String,
      enum: ['scheduler', 'manual'],
      default: 'scheduler',
    },
    notificationId: {
      type: String,
      default: '',
      trim: true,
    },
  },
  {
    timestamps: true,
  }
);

BirthdayWishSchema.index({ schoolId: 1, personKey: 1, dayKey: 1 }, { unique: true });
BirthdayWishSchema.index({ schoolId: 1, dayKey: -1 });

BirthdayWishSchema.plugin(tenantPlugin);

export default mongoose.model('BirthdayWish', BirthdayWishSchema);
