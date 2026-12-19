// 2. External packages
import express from 'express';

// 5. Middleware
import { authenticateAccount } from '../middleware/auth.js';
import { createRateLimitMiddleware } from '../utils/rateLimiter.js';

// 8. Controllers
import {
  checkSchoolStatus,
  getMe,
  getSetupStatus,
  legacyForgotPasswordDisabled,
  login,
  logout,
  refresh,
  requestForgotPasswordOtp,
  resendForgotPasswordOtp,
  resendLoginTwoFactorOtp,
  resetPasswordWithOtp,
  sendSetupOtp,
  signup,
  verifyForgotPasswordOtp,
  verifyLoginTwoFactorBackupCode,
  verifyLoginTwoFactorOtp,
  verifySetupOtp,
} from '../controllers/authController.js';

const router = express.Router();

const loginRateLimit = createRateLimitMiddleware({
  name: 'auth-login-ip',
  windowMs: 15 * 60 * 1000,
  max: 40,
  message: 'Too many login attempts from this network. Please wait a few minutes and try again.',
});

const otpSendRateLimit = createRateLimitMiddleware({
  name: 'auth-otp-send-ip',
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: 'Too many verification code requests. Please wait a few minutes and try again.',
});

const otpVerifyRateLimit = createRateLimitMiddleware({
  name: 'auth-otp-verify-ip',
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: 'Too many verification attempts. Please wait a few minutes and try again.',
});

const schoolCheckRateLimit = createRateLimitMiddleware({
  name: 'auth-school-check-ip',
  windowMs: 5 * 60 * 1000,
  max: 60,
  message: 'Too many school lookup requests. Please wait a moment.',
});

// Verify school details and active/suspended status before user login
router.get('/school-check', schoolCheckRateLimit, checkSchoolStatus);
router.post('/school-check', schoolCheckRateLimit, checkSchoolStatus);

// Secure Email OTP Forgot Password workflow
router.post('/forgot-password/send-otp', otpSendRateLimit, requestForgotPasswordOtp);
router.post('/forgot-password/verify-otp', otpVerifyRateLimit, verifyForgotPasswordOtp);
router.post('/forgot-password/resend-otp', otpSendRateLimit, resendForgotPasswordOtp);
router.post('/forgot-password/reset', otpVerifyRateLimit, resetPasswordWithOtp);

// Legacy unverified endpoints are permanently disabled
router.post('/forgot-password', legacyForgotPasswordDisabled);
router.post('/reset-password', legacyForgotPasswordDisabled);

// Setup status & disabled public setup endpoints
router.get('/setup-status', getSetupStatus);
router.get('/has-users', getSetupStatus);
router.post('/send-otp', sendSetupOtp);
router.post('/verify-otp', verifySetupOtp);

// Authentication & Email 2FA endpoints
router.post('/login', loginRateLimit, login);
router.post('/login/verify-otp', otpVerifyRateLimit, verifyLoginTwoFactorOtp);
router.post('/login/verify-backup-code', otpVerifyRateLimit, verifyLoginTwoFactorBackupCode);
router.post('/login/resend-otp', otpSendRateLimit, resendLoginTwoFactorOtp);
router.post('/signup', signup);
router.post('/logout', logout);
router.post('/refresh', refresh);

// Currently authenticated user profile
router.get('/me', authenticateAccount, getMe);

export default router;
