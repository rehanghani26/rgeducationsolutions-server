import mongoose from 'mongoose';

const AuthChallengeSchema = new mongoose.Schema(
  {
    challengeId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    purpose: {
      type: String,
      required: true,
      enum: ['forgot_password', 'login_2fa', 'toggle_2fa', 'change_email'],
      index: true,
    },
    action: {
      type: String,
      enum: ['', 'enable', 'disable', 'change_email'],
      default: '',
    },
    schoolId: {
      type: String,
      uppercase: true,
      trim: true,
      default: '',
      index: true,
    },
    userId: {
      type: String,
      trim: true,
      default: '',
      index: true,
    },
    targetModel: {
      type: String,
      enum: ['User', 'Student', ''],
      default: '',
    },
    email: {
      type: String,
      lowercase: true,
      trim: true,
      default: '',
    },
    otpHash: {
      type: String,
      default: '',
    },
    resetTokenHash: {
      type: String,
      default: '',
    },
    stage: {
      type: String,
      enum: ['otp_pending', 'otp_verified', 'consumed'],
      default: 'otp_pending',
      index: true,
    },
    attempts: {
      type: Number,
      default: 0,
    },
    maxAttempts: {
      type: Number,
      default: 5,
    },
    resendCount: {
      type: Number,
      default: 0,
    },
    lastSentAt: {
      type: Date,
      default: Date.now,
    },
    expiresAt: {
      type: Date,
      required: true,
      index: { expireAfterSeconds: 0 },
    },
    ipAddress: {
      type: String,
      default: '',
    },
    userAgent: {
      type: String,
      default: '',
    },
  },
  {
    timestamps: true,
  }
);

AuthChallengeSchema.index({ purpose: 1, schoolId: 1, userId: 1, stage: 1 });

const AuthChallenge =
  mongoose.models.AuthChallenge || mongoose.model('AuthChallenge', AuthChallengeSchema);

export default AuthChallenge;
