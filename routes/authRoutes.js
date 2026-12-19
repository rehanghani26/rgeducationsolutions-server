// 2. External packages
import express from "express";

// 5. Middleware
import { authenticateAccount } from "../middleware/auth.js";

// 8. Controllers
import {
  checkSchoolStatus,
  forgotPassword,
  getMe,
  getSetupStatus,
  login,
  logout,
  refresh,
  sendSetupOtp,
  signup,
  verifySetupOtp,
} from "../controllers/authController.js";

const router = express.Router();

// Route: GET /api/v1/auth/school-check
// Route: POST /api/v1/auth/school-check
// Verify school details and active/suspended status before user login
// Access: Public
router.get('/school-check', checkSchoolStatus);
router.post('/school-check', checkSchoolStatus);

// Route: POST /api/v1/auth/forgot-password
// Public student and staff password reset
// Access: Public
router.post('/forgot-password', forgotPassword);
router.post('/reset-password', forgotPassword);

// Route: GET /api/v1/auth/setup-status
// Check whether system needs initial super admin setup
// Access: Public
router.get('/setup-status', getSetupStatus);
router.get('/has-users', getSetupStatus);

// Route: POST /api/v1/auth/send-otp
// Send OTP to verify super admin email on setup
// Access: Public
router.post('/send-otp', sendSetupOtp);

// Route: POST /api/v1/auth/verify-otp
// Verify OTP and activate initial super admin
// Access: Public
router.post('/verify-otp', verifySetupOtp);

// Route: POST /api/v1/auth/login
// Authenticate user and get access token
// Access: Public
router.post('/login', login);

// Route: POST /api/v1/auth/signup
// Super Admin institution setup registration
// Access: Public
router.post('/signup', signup);

// Route: POST /api/v1/auth/logout
// Invalidate refresh token and clear cookie
// Access: Public
router.post('/logout', logout);

// Route: POST /api/v1/auth/refresh
// Rotate access and refresh tokens
// Access: Public
router.post('/refresh', refresh);

// Route: GET /api/v1/auth/me
// Get currently authenticated user profile
// Access: Private
router.get('/me', authenticateAccount, getMe);

export default router;
