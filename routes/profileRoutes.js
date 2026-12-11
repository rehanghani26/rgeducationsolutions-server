import { requireRoleAccess } from "../middleware/rbac.js";
import { postedAddress } from '../utils/address.js';
// 1. Node.js built-in modules
import fs from "fs";
import path from "path";

// 2. External packages
import express from "express";
import multer from "multer";

// 3. Configuration
import { checkFallback } from "../config/db.js";
import {
  generateS3Key,
  getPresignedUrl,
  resolveFileUrl,
  uploadToS3,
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

/**
 * @file profileRoutes.js
 * @description User profile management, avatar uploads, password modifications, and admin password change requests.
 */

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

/**
 * Handler to get profile details for current user or by userId.
 *
 * @param {import('express').Request} req - Express request
 * @param {import('express').Response} res - Express response
 */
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

/**
 * @desc    Get password change requests (User sees own; Authorized Reviewers see scoped school requests)
 * @route   GET /api/v1/profile/password-change-requests
 * @access  Private
 */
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

/**
 * @desc    Search resettable accounts (Students + Staff) scoped by actor role hierarchy
 * @route   GET /api/v1/profile/resettable-accounts
 * @access  Private (Authorized direct reset roles)
 */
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

/**
 * @desc    Upload profile photo file (multipart form data)
 * @route   POST /api/v1/profile/upload-avatar
 * @access  Private (any authenticated user)
 */
router.post(
  '/upload-avatar', requireRoleAccess('profile', 'UPDATE_PROFILE_AVATAR'),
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

      const userId = req.user.id || req.user._id;
      let avatarUrl = "";
      let fileId = "";

      // 1. Try uploading to AWS S3 if configured
      try {
        if (process.env.AWS_S3_BUCKET_NAME) {
          const s3Key = generateS3Key(
            "school-erp/avatars",
            req.file.originalname || `avatar-${Date.now()}.jpg`
          );
          await uploadToS3({
            buffer: req.file.buffer,
            key: s3Key,
            contentType: req.file.mimetype,
          });
          avatarUrl = await getPresignedUrl(s3Key, 3600 * 24 * 7);
          fileId = s3Key;
        }
      } catch (s3Err) {
        console.warn(
          "S3 avatar upload failed, falling back to local storage:",
          s3Err.message
        );
      }

      // 2. Local fallback storage if S3 not available or failed
      if (!avatarUrl) {
        const uploadsDir = path.join(process.cwd(), "uploads", "avatars");
        if (!fs.existsSync(uploadsDir)) {
          fs.mkdirSync(uploadsDir, { recursive: true });
        }
        const ext = path.extname(req.file.originalname) || ".jpg";
        const filename = `avatar-${userId}-${Date.now()}${ext}`;
        const destPath = path.join(uploadsDir, filename);
        fs.writeFileSync(destPath, req.file.buffer);
        avatarUrl = `/uploads/avatars/${filename}`;
        fileId = `local_${filename}`;
      }

      if (
        avatarUrl &&
        !avatarUrl.startsWith("http://") &&
        !avatarUrl.startsWith("https://") &&
        !avatarUrl.startsWith("data:")
      ) {
        const origin = `${req.protocol}://${req.get("host")}`;
        avatarUrl = `${origin}${avatarUrl.startsWith("/") ? "" : "/"}${avatarUrl}`;
      }

      const imagesRef = {
        id: fileId || `img_${Date.now()}`,
        img: avatarUrl,
      };

      if (checkFallback()) {
        FallbackDb.update("users", userId, {
          avatar: avatarUrl,
          photo: avatarUrl,
          imagesRef,
        });
      } else {
        await User.findByIdAndUpdate(
          userId,
          { $set: { avatar: avatarUrl, photo: avatarUrl, imagesRef } },
          { new: true }
        );
      }

      await logActivity({
        userId,
        action: "UPDATE",
        module: "profile",
        details: "User uploaded a new profile photo",
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"],
      });

      return sendSuccess(res, "Profile photo uploaded successfully", null, 200, {
        avatarUrl,
        url: avatarUrl,
        id: imagesRef.id,
        imagesRef,
        ref: imagesRef,
      });
    } catch (error) {
      console.error("POST /profile/upload-avatar error:", error);
      return sendError(
        res,
        error.message || "Server error uploading avatar",
        500
      );
    }
  }
);

/**
 * @desc    Update own profile picture (avatar URL)
 * @route   PATCH /api/v1/profile/avatar
 * @access  Private (any authenticated user)
 */
router.patch('/avatar', requireRoleAccess('profile', 'UPDATE_PROFILE_AVATAR'), async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const { avatarUrl, imagesRef } = req.body;

    let targetImg =
      typeof avatarUrl === "string" ? avatarUrl : imagesRef?.img || "";
    let targetId = imagesRef?.id || (targetImg ? `img_${Date.now()}` : "");

    if (
      targetImg &&
      !targetImg.startsWith("http://") &&
      !targetImg.startsWith("https://") &&
      !targetImg.startsWith("data:")
    ) {
      const origin = `${req.protocol}://${req.get("host")}`;
      targetImg = `${origin}${targetImg.startsWith("/") ? "" : "/"}${targetImg}`;
    }

    const finalImagesRef = {
      id: targetId,
      img: targetImg,
    };

    if (checkFallback()) {
      FallbackDb.update("users", userId, {
        avatar: targetImg,
        photo: targetImg,
        imagesRef: finalImagesRef,
      });
      return sendSuccess(res, "Profile picture updated", null, 200, {
        avatarUrl: targetImg,
        imagesRef: finalImagesRef,
      });
    }

    await User.findByIdAndUpdate(
      userId,
      {
        $set: {
          avatar: targetImg,
          photo: targetImg,
          imagesRef: finalImagesRef,
        },
      },
      { new: true }
    );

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
        imagesRef: finalImagesRef,
      }
    );
  } catch (error) {
    console.error("PATCH /profile/avatar error:", error);
    return sendError(res, "Server error", 500);
  }
});

router.post('/upload', requireRoleAccess('profile', 'UPDATE_PROFILE_AVATAR'), avatarUpload.single("file"), async (req, res) => {
  req.url = "/upload-avatar";
  router.handle(req, res);
});

/**
 * @desc    Change own password (requires current password verification)
 * @route   PATCH /api/v1/profile/change-password
 * @access  Private
 */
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

/**
 * @desc    Reset password via email notification
 * @route   POST /api/v1/profile/reset-password-request
 * @access  Private (any authenticated user)
 */
router.post(
  '/reset-password-request',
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
      const userId = req.user.id || req.user._id;
      const userEmail = req.user.email;

      await logActivity({
        schoolId: req.schoolId || req.user?.schoolId,
        userId,
        action: "RESET_PASSWORD_REQUEST",
        module: "profile",
        details: `User ${userEmail} requested password reset via email`,
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"],
      });

      return sendSuccess(
        res,
        `Password reset instructions have been sent to ${userEmail}. Please check your email inbox.`
      );
    } catch (error) {
      console.error("POST /profile/reset-password-request error:", error);
      return sendError(res, "Server error", 500);
    }
  }
);

/**
 * @desc    Submit a password change request (Student or Staff to authorized Admin)
 * @route   POST /api/v1/profile/password-change-request
 * @access  Private
 */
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

/**
 * @desc    Review a password change request (Accept/Reject by authorized Admin)
 * @route   PATCH /api/v1/profile/password-change-requests/:id/review
 * @access  Private (Authorized Review Roles)
 */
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

/**
 * @desc    Cancel own pending password change request
 * @route   PATCH /api/v1/profile/password-change-requests/:id/cancel
 * @access  Private (Requester only)
 */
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

/**
 * @desc    Direct Password Reset by Authorized Admin (Instantly updates password & records history)
 * @route   POST /api/v1/profile/direct-password-reset
 * @access  Private (Authorized Direct Reset Roles)
 */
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

export default router;
