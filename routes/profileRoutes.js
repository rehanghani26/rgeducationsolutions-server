import { requireRoleAccess } from "../middleware/rbac.js";
import { postedAddress } from '../utils/address.js';
// 1. Node.js built-in modules

// 2. External packages
import express from "express";
import multer from "multer";

// 3. Configuration
import { checkFallback } from "../config/db.js";
import {
  uploadManagedFile,
  storedFileValue,
  getStoredFileId,
  validateManagedReference,
  resolveFileUrl,
} from "../config/s3.js";

// 4. Models
import Student from "../models/Student.js";
import User from "../models/User.js";

// 5. Middleware
import { protect } from "../middleware/auth.js";

// 6. Services
import { FallbackDb } from "../services/dbFallback.js";
import {
  cancelPasswordRequest,
  changeOwnPassword,
  executeDirectPasswordReset,
  listPasswordRequests,
  reviewPasswordRequest,
  searchResettableAccounts,
  submitPasswordRequest,
} from "../services/passwordSecurityService.js";
import {
  sendProfileEmailOtp,
  verifyProfileEmailOtp,
} from "../controllers/emailVerificationController.js";
import {
  confirmSuperAdminEmailChange,
  disableTwoFactorAuth,
  enableTwoFactorAuth,
  getTwoFactorStatus,
  regenerateTwoFactorBackupCodes,
  sendSuperAdminEmailChangeOtp,
  sendTwoFactorSettingsOtp,
  updateSchoolTwoFactorPolicy,
} from "../controllers/twoFactorController.js";
import {
  createChallengeRecord,
  deleteChallengeById,
  isDeliverableAccountEmail,
  maskEmailAddress,
  OTP_EXPIRY_SECONDS,
  signAuthChallengeToken,
} from "../services/authOtpService.js";
import { sendAuthOtpEmail } from "../services/emailService.js";
import tenantContext from "../utils/tenantContext.js";

// 7. Utilities
import { logActivity } from "../utils/activityLogger.js";
import { isValidObjectId } from "../utils/commonUtil.js";
import {
  sendBadRequest,
  sendCreated,
  sendError,
  sendForbidden,
  sendNotFound,
  sendSuccess,
} from "../utils/responseUtil.js";

// File: profileRoutes.js
// User profile management, avatar uploads, password modifications, and admin password change requests.

const router = express.Router();

const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 }, // 2MB limit
  fileFilter: (req, file, cb) => {
    const allowed = ["image/jpeg", "image/jpg", "image/png", "image/webp"];
    if (!allowed.includes(file.mimetype)) {
      return cb(
        new Error(
          "Invalid image format. Only JPG, PNG, and WEBP images are allowed."
        )
      );
    }
    cb(null, true);
  },
});

// All profile routes require authentication
router.use(protect);

// Handler to get profile details for current user or by userId.
const getProfileHandler = async (req, res) => {
  try {
    let targetId = req.params.id;
    const currentUserId = req.user?.id || req.user?._id;

    if (!targetId || targetId === "me" || targetId === "undefined") {
      targetId = currentUserId;
    }

    const canReadStaff = req.roleAccess?.buttons.some((id) => id === '*' || id === 'VIEW_STAFF_ACCOUNTS');
    if (String(targetId) !== String(currentUserId) && !canReadStaff) {
      return sendForbidden(res, 'Your role cannot view another account profile');
    }

    let user = String(targetId) === String(currentUserId) && req.user?.role === 'student' ? req.user : null;

    if (checkFallback()) {
      user ||= FallbackDb.findById("users", targetId);
      if (!user && req.user && String(currentUserId) === String(targetId)) {
        user = req.user;
      }
      if (!user) {
        user = FallbackDb.findOne("users", { username: req.user?.username });
      }
      if (!user) {
        return sendNotFound(res, "Profile not found");
      }
      const { password, refreshToken, tempPassword, permissions, ...safeUser } = user;
      const photo = storedFileValue(safeUser.avatar || safeUser.photo || safeUser.imagesRef?.img, safeUser.imagesRef?.id);
      safeUser.avatar = safeUser.photo = photo;
      if (photo) safeUser.imagesRef = { ...safeUser.imagesRef, id: getStoredFileId(photo) || safeUser.imagesRef?.id || "", img: photo };
      return sendSuccess(res, undefined, null, 200, { profile: safeUser });
    }

    // MongoDB lookup
    if (!user && isValidObjectId(targetId)) {
      user = await User.findById(targetId).select(
        "-password -refreshToken -tempPassword"
      );
    }

    if (!user) {
      user = await User.findOne({
        $or: [{ username: targetId }, { email: targetId }],
      }).select("-password -refreshToken -tempPassword");
    }

    if (!user) {
      user = FallbackDb.findById("users", targetId);
    }

    if (!user && req.user) {
      user = req.user;
    }

    if (!user) {
      return sendNotFound(res, "Profile not found");
    }

    const userData = user.toObject ? user.toObject() : user;
    const { password, refreshToken, tempPassword, permissions, ...safeUser } = userData;
    safeUser.avatar =
      safeUser.avatar || safeUser.photo || safeUser.imagesRef?.img || "";
    safeUser.photo =
      safeUser.photo || safeUser.avatar || safeUser.imagesRef?.img || "";
    safeUser.imagesRef = {
      ...safeUser.imagesRef,
      id: safeUser.imagesRef?.id || "",
      img: safeUser.imagesRef?.img || safeUser.avatar || safeUser.photo || "",
    };

    if (safeUser.role === "student" && !safeUser.avatar && !safeUser.photo) {
      try {
        let studentRecord = null;
        if (checkFallback()) {
          studentRecord =
            FallbackDb.findOne("students", { email: safeUser.email }) ||
            FallbackDb.findOne("students", {
              admissionNumber: safeUser.admissionNumber,
            });
        } else {
          studentRecord = await Student.findOne({
            $or: [
              { user: user._id },
              { email: safeUser.email },
              { admissionNumber: safeUser.admissionNumber },
            ],
          });
        }
        if (studentRecord) {
          const sPhoto =
            studentRecord.photo || studentRecord.imagesRef?.img || "";
          if (sPhoto) {
            safeUser.avatar = sPhoto;
            safeUser.photo = sPhoto;
            safeUser.imagesRef = studentRecord.imagesRef || {
              id: "",
              img: sPhoto,
            };
          }
        }
      } catch (e) {
        console.warn("Student profile photo lookup error:", e);
      }
    }

    if (getStoredFileId(safeUser.imagesRef?.id)) {
      safeUser.avatar = safeUser.photo = safeUser.imagesRef.img = safeUser.imagesRef.id;
    }
    if (safeUser.avatar) {
      try {
        safeUser.avatar = await resolveFileUrl(safeUser.avatar, 3600);
      } catch (_e) {}
    }
    if (safeUser.photo) {
      try {
        safeUser.photo = await resolveFileUrl(safeUser.photo, 3600);
      } catch (_e) {}
    }
    if (safeUser.imagesRef?.img) {
      try {
        safeUser.imagesRef.img = await resolveFileUrl(
          safeUser.imagesRef.img,
          3600
        );
      } catch (_e) {}
    }

    return sendSuccess(res, undefined, null, 200, { profile: safeUser });
  } catch (error) {
    console.error("GET /profile error:", error);
    return sendError(res, "Server error", 500);
  }
};

const requireProfileRead = requireRoleAccess('profile');

const handleServiceError = (res, error, fallbackMessage) => {
  if (error?.statusCode) {
    return sendError(res, error.message, error.statusCode);
  }
  console.error("Profile route error:", error);
  return sendError(res, fallbackMessage, 500);
};

router.get('/me', requireProfileRead, getProfileHandler);

// Get password change requests (User sees own; Authorized Reviewers see scoped school requests)
// Route: GET /api/v1/profile/password-change-requests
// Access: Private
router.get('/password-change-requests', requireProfileRead, async (req, res) => {
  try {
    const { status, role, actionType, search } = req.query;
    const data = await listPasswordRequests({
      req,
      filters: { status, role, actionType, search },
    });
    return sendSuccess(res, undefined, null, 200, data);
  } catch (error) {
    return handleServiceError(res, error, "Server error");
  }
});

// Search resettable accounts (Students + Staff) scoped by actor role hierarchy
// Route: GET /api/v1/profile/resettable-accounts
// Access: Private (Authorized direct reset roles)
router.get(
  '/resettable-accounts',
  requireRoleAccess('profile', 'DIRECT_PASSWORD_RESET', 'super-admin', 'school-admin', 'principal', 'director'),
  async (req, res) => {
    try {
      const { search = "", accountType = "all", role = "all", limit = 15 } = req.query;
      const accounts = await searchResettableAccounts({
        req,
        search,
        accountType,
        role,
        limit,
      });
      return sendSuccess(res, undefined, null, 200, { accounts });
    } catch (error) {
      return handleServiceError(res, error, "Server error");
    }
  }
);

// Two-Factor Authentication (Email OTP), backup codes & Super Admin email change routes
router.get('/two-factor/status', requireProfileRead, getTwoFactorStatus);
router.post('/two-factor/send-otp', requireProfileRead, sendTwoFactorSettingsOtp);
router.post('/two-factor/enable', requireProfileRead, enableTwoFactorAuth);
router.post('/two-factor/disable', requireProfileRead, disableTwoFactorAuth);
router.post('/two-factor/backup-codes', requireProfileRead, regenerateTwoFactorBackupCodes);
router.post('/two-factor/email/send-otp', requireProfileRead, sendSuperAdminEmailChangeOtp);
router.post('/two-factor/email/verify', requireProfileRead, confirmSuperAdminEmailChange);
router.put(
  '/two-factor/school-policy',
  requireRoleAccess('settings', 'UPDATE_SETTINGS', 'super-admin', 'school-admin'),
  updateSchoolTwoFactorPolicy
);

router.get('/:id', requireProfileRead, getProfileHandler);

router.patch('/address', requireRoleAccess('profile', 'EDIT_PROFILE_ADDRESS'), async (req, res) => {
  try {
    const changes = postedAddress(req.body || {});
    if (!Object.hasOwn(changes, 'address')) return sendBadRequest(res, 'Enter a residential address.');
    const userId = req.user._id || req.user.id;
    const student = req.user.role === 'student';
    const model = student ? Student : User;
    const user = checkFallback()
      ? FallbackDb.update(student ? "students" : "users", userId, changes)
      : await model.findOneAndUpdate({ _id: userId, schoolId: req.user.schoolId }, { $set: changes }, { runValidators: true });
    if (!user) return sendNotFound(res, "Profile not found");
    return sendSuccess(res, "Address updated", null, 200, changes);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : "Could not update the residential address", error.statusCode || 500);
  }
});

// Upload profile photo file (multipart form data)
// Route: POST /api/v1/profile/upload-avatar
// Access: Private (any authenticated user)
router.post(
  ['/upload-avatar', '/upload'], requireRoleAccess('profile', 'UPDATE_PROFILE_AVATAR'),
  (req, res, next) => {
    avatarUpload.single("file")(req, res, (err) => {
      if (err) {
        const msg =
          err.code === "LIMIT_FILE_SIZE"
            ? "Photo size must not exceed 2MB"
            : err.message;
        return sendBadRequest(res, msg);
      }
      next();
    });
  },
  async (req, res) => {
    try {
      if (!req.file) {
        return sendBadRequest(res, "No image file uploaded");
      }

      const folder = req.user.role === "student" ? "school-erp/students/photos" : "school-erp/avatars";
      const file = await uploadManagedFile(req, folder, req.file);
      const imagesRef = { id: file.id, originalName: file.originalName };
      return sendSuccess(res, "Profile photo uploaded successfully", null, 200, {
        ...file, imagesRef, ref: imagesRef,
      });
    } catch (error) {
      console.error("POST /profile/upload-avatar error:", error);
      return sendError(
        res,
        error.message || "Server error uploading avatar",
        error.statusCode || 500
      );
    }
  }
);

// Update own profile picture (avatar URL)
// Route: PATCH /api/v1/profile/avatar
// Access: Private (any authenticated user)
router.patch('/avatar', requireRoleAccess('profile', 'UPDATE_PROFILE_AVATAR'), async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const { avatarUrl, imagesRef } = req.body;

    const targetImg = storedFileValue(avatarUrl ?? imagesRef?.img, imagesRef?.id);
    const isStudent = req.user.role === "student";
    validateManagedReference(req, targetImg, isStudent ? "school-erp/students/photos" : "school-erp/avatars", [req.user.avatar, req.user.photo, req.user.imagesRef?.id, req.user.imagesRef?.img]);
    const targetId = getStoredFileId(targetImg) || imagesRef?.id || '';
    const storedImg = targetImg;
    const finalImagesRef = { id: targetId, originalName: imagesRef?.originalName || '', img: storedImg };
    const responseRef = finalImagesRef;

    const changes = { photo: storedImg, imagesRef: finalImagesRef, ...(isStudent ? {} : { avatar: storedImg }) };
    if (checkFallback()) {
      FallbackDb.update(isStudent ? "students" : "users", userId, changes);
    } else {
      const model = isStudent ? Student : User;
      await model.findByIdAndUpdate(userId, { $set: changes }, { new: true });
    }

    await logActivity({
      userId,
      action: "UPDATE",
      module: "profile",
      details: "User updated their profile picture",
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    return sendSuccess(
      res,
      "Profile picture updated successfully",
      null,
      200,
      {
        avatarUrl: targetImg,
        imagesRef: responseRef,
      }
    );
  } catch (error) {
    console.error("PATCH /profile/avatar error:", error);
    return sendError(res, error.statusCode ? error.message : "Server error", error.statusCode || 500);
  }
});


// Change own password (requires current password verification)
// Route: PATCH /api/v1/profile/change-password
// Access: Private
router.patch(
  '/change-password',
  requireRoleAccess(
    'profile',
    'CHANGE_OWN_PASSWORD',
    'super-admin',
    'school-admin',
    'principal',
    'director',
    'teacher',
    'head-teacher',
    'hod',
    'coordinator',
    'accountant',
    'librarian',
    'peon'
  ),
  async (req, res) => {
    try {
      const { currentPassword, newPassword } = req.body || {};
      await changeOwnPassword({ req, currentPassword, newPassword });
      return sendSuccess(res, "Password changed successfully!");
    } catch (error) {
      return handleServiceError(res, error, "Server error");
    }
  }
);

// Reset password via Email OTP (sends a real verification OTP to the authenticated user's email)
// Route: POST /api/v1/profile/reset-password-request
// Access: Private (any authenticated user)
router.post(
  '/reset-password-request',
  requireRoleAccess(
    'profile',
    'REQUEST_PASSWORD_RESET',
    'super-admin',
    'school-admin',
    'principal',
    'director',
    'teacher',
    'head-teacher',
    'hod',
    'coordinator',
    'accountant',
    'librarian',
    'peon',
    'student'
  ),
  async (req, res) => {
    try {
      const userId = String(req.user.id || req.user._id || '');
      const schoolId = String(req.schoolId || req.user?.schoolId || '').trim().toUpperCase();
      const userEmail = req.user.email;
      const targetModel = req.user.role === 'student' ? 'Student' : 'User';

      if (!isDeliverableAccountEmail(userEmail)) {
        return sendBadRequest(
          res,
          'No valid email address is registered on your account. Please update your email or contact an administrator.'
        );
      }

      const challenge = await createChallengeRecord({
        purpose: 'forgot_password',
        schoolId,
        userId,
        targetModel,
        email: userEmail,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'] || '',
      });

      try {
        await tenantContext.run({ schoolId, schoolAccess: req.schoolAccess }, () =>
          sendAuthOtpEmail({
            to: userEmail,
            name: req.user?.name || req.user?.username || 'User',
            otp: challenge.otp,
            schoolId,
            purpose: 'forgot_password',
            actor: req.user,
            expiryMinutes: Math.round(OTP_EXPIRY_SECONDS / 60),
          })
        );
      } catch (mailError) {
        await deleteChallengeById(challenge.challengeId);
        return sendError(
          res,
          mailError?.statusCode === 429
            ? mailError.message
            : 'Unable to send password reset OTP email right now.',
          mailError?.statusCode || 503
        );
      }

      const challengeToken = signAuthChallengeToken(
        {
          tokenType: 'forgot_password_otp',
          challengeId: challenge.challengeId,
        },
        OTP_EXPIRY_SECONDS
      );

      await logActivity({
        schoolId,
        userId,
        action: "RESET_PASSWORD_REQUEST",
        module: "profile",
        details: `User ${maskEmailAddress(userEmail)} requested password reset OTP via email`,
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"],
      });

      return sendSuccess(
        res,
        `A 6-digit password reset OTP has been sent to ${maskEmailAddress(userEmail)}.`,
        null,
        200,
        {
          challengeToken,
          maskedEmail: maskEmailAddress(userEmail),
          expiresInSeconds: challenge.expiresInSeconds,
          resendAfterSeconds: challenge.resendAfterSeconds,
        }
      );
    } catch (error) {
      console.error("POST /profile/reset-password-request error:", error);
      return sendError(res, "Failed to send password reset OTP", 500);
    }
  }
);

// Submit a password change request (Student or Staff to authorized Admin)
// Route: POST /api/v1/profile/password-change-request
// Access: Private
router.post(
  '/password-change-request',
  requireRoleAccess(
    'profile',
    'REQUEST_PASSWORD_RESET',
    'school-admin',
    'principal',
    'director',
    'teacher',
    'head-teacher',
    'hod',
    'coordinator',
    'accountant',
    'librarian',
    'peon',
    'student'
  ),
  async (req, res) => {
    try {
      const { newPassword, notes } = req.body || {};
      const createdRequest = await submitPasswordRequest({ req, newPassword, notes });
      return sendCreated(
        res,
        "Password change request submitted successfully for administrative review!",
        null,
        { request: createdRequest }
      );
    } catch (error) {
      return handleServiceError(res, error, "Server error");
    }
  }
);

// Review a password change request (Accept/Reject by authorized Admin)
// Route: PATCH /api/v1/profile/password-change-requests/:id/review
// Access: Private (Authorized Review Roles)
router.patch(
  '/password-change-requests/:id/review',
  requireRoleAccess('profile', 'REVIEW_PASSWORD_REQUESTS', 'super-admin', 'school-admin', 'principal', 'director'),
  async (req, res) => {
    try {
      const { id } = req.params;
      const { action, adminNotes } = req.body || {};
      const updated = await reviewPasswordRequest({
        req,
        requestId: id,
        action,
        adminNotes,
      });
      return sendSuccess(
        res,
        action === "approve"
          ? "Password change request approved and password updated successfully!"
          : "Password change request rejected.",
        null,
        200,
        { request: updated }
      );
    } catch (error) {
      return handleServiceError(res, error, "Server error");
    }
  }
);

// Cancel own pending password change request
// Route: PATCH /api/v1/profile/password-change-requests/:id/cancel
// Access: Private (Requester only)
router.patch('/password-change-requests/:id/cancel', requireProfileRead, async (req, res) => {
  try {
    const { id } = req.params;
    const updated = await cancelPasswordRequest({ req, requestId: id });
    return sendSuccess(
      res,
      "Password change request cancelled successfully.",
      null,
      200,
      { request: updated }
    );
  } catch (error) {
    return handleServiceError(res, error, "Server error");
  }
});

// Direct Password Reset by Authorized Admin (Instantly updates password & records history)
// Route: POST /api/v1/profile/direct-password-reset
// Access: Private (Authorized Direct Reset Roles)
router.post(
  '/direct-password-reset',
  requireRoleAccess('profile', 'DIRECT_PASSWORD_RESET', 'super-admin', 'school-admin', 'principal', 'director'),
  async (req, res) => {
    try {
      const { targetUserId, targetModel, newPassword, adminNotes, forcePasswordChange } = req.body || {};
      const result = await executeDirectPasswordReset({
        req,
        targetUserId,
        targetModel,
        newPassword,
        adminNotes,
        forcePasswordChange,
      });
      return sendSuccess(
        res,
        `Password for ${result.targetName} has been updated successfully!`,
        null,
        200,
        { request: result.request }
      );
    } catch (error) {
      return handleServiceError(res, error, "Server error");
    }
  }
);

router.post('/send-email-otp', requireProfileRead, sendProfileEmailOtp);
router.post('/verify-email-otp', requireProfileRead, verifyProfileEmailOtp);

export default router;
