// 2. External packages
import express from "express";
import multer from "multer";

// 5. Middleware
import { protect } from "../middleware/auth.js";
import { requireRoleAccess } from "../middleware/rbac.js";

// 7. Utilities
import { sendBadRequest } from "../utils/responseUtil.js";

// 8. Controllers
import {
  bulkDeleteStudents,
  bulkImportStudents,
  bulkPromoteStudents,
  cleanCorruptedStudents,
  createStudent,
  deactivateStudent,
  deleteStudent,
  exportStudents,
  getPromotionStatus,
  getStudentActivity,
  getStudentById,
  getStudentCredentials,
  getStudentFileById,
  getStudents,
  promoteStudents,
  resetStudentPassword,
  rollbackPromotion,
  sendStudentEmailOtp,
  updateStudent,
  updateStudentStatus,
  uploadStudentFile,
  verifyStudentEmailOtp,
} from "../controllers/studentController.js";
import {
  getStudentEmails,
  sendStudentDirectEmail,
  toggleStudentEmailService,
} from "../controllers/entityEmailController.js";

const router = express.Router();
const readStudentDirectory = requireRoleAccess("students");
const readOwnStudentProfile = requireRoleAccess("profile");
const readStudentRecord = (req, res, next) =>
  (req.user.role === "student" ? readOwnStudentProfile : readStudentDirectory)(req, res, next);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 1024 * 1024 }, // 1MB strictly
  fileFilter: (req, file, cb) => {
    const allowedMimeTypes = [
      "image/jpeg",
      "image/jpg",
      "image/png",
      "image/webp",
      "application/pdf",
    ];
    if (
      !allowedMimeTypes.includes(file.mimetype) &&
      !file.originalname.toLowerCase().endsWith(".pdf")
    ) {
      return cb(
        new Error(
          "Invalid file format. Only JPG, PNG, WEBP images and PDF documents are allowed."
        )
      );
    }
    cb(null, true);
  },
});

const handleStudentFileUpload = (req, res, next) => {
  upload.single("file")(req, res, (err) => {
    if (!err) return next();

    const message =
      err.code === "LIMIT_FILE_SIZE"
        ? "File size must not exceed 1MB"
        : err.message;

    return sendBadRequest(res, message);
  });
};


router.get(
  '/export/csv',
  protect,
  readStudentDirectory,
  exportStudents
);
router.get('/promotion-status', protect, requireRoleAccess('students', 'VIEW_PROMOTION_STATUS', 'super-admin', 'school-admin', 'principal', 'director'), getPromotionStatus);
router.get('/', protect, readStudentDirectory, getStudents);
router.get('/file/:fileId(*)', protect, requireRoleAccess('students', 'VIEW_STUDENT_FILES', 'super-admin', 'school-admin', 'principal', 'director'), getStudentFileById);
router.get(
  '/:id/credentials',
  protect,
  requireRoleAccess('students', 'VIEW_STUDENT_CREDENTIALS', 'super-admin', 'school-admin', 'principal', 'admin', 'director'),
  getStudentCredentials
);
router.get('/:id/activity', protect, readStudentDirectory, getStudentActivity);
router.get('/:id/emails', protect, readStudentDirectory, getStudentEmails);
router.post(
  '/:id/emails/send',
  protect,
  requireRoleAccess('students', 'EDIT_STUDENT', 'super-admin', 'school-admin', 'principal', 'admin', 'director'),
  sendStudentDirectEmail
);
router.patch(
  '/:id/email-service',
  protect,
  requireRoleAccess('students', 'EDIT_STUDENT', 'super-admin', 'school-admin', 'principal', 'admin', 'director'),
  toggleStudentEmailService
);
router.get('/:id', protect, readStudentRecord, getStudentById);
router.post(
  '/promote',
  protect,
  requireRoleAccess('students', 'PROMOTE_STUDENTS', 'super-admin', 'school-admin', 'principal', 'admin'),
  promoteStudents
);
router.post(
  '/rollback-promotion',
  protect,
  requireRoleAccess('students', 'ROLLBACK_PROMOTION', 'super-admin', 'school-admin', 'principal', 'admin'),
  rollbackPromotion
);
router.post(
  '/bulk-import',
  protect,
  requireRoleAccess('students', 'BULK_IMPORT_STUDENTS', 'super-admin', 'school-admin', 'principal', 'admin', 'director'),
  bulkImportStudents
);
router.post(
  '/bulk-delete',
  protect,
  requireRoleAccess('students', 'BULK_DELETE_STUDENTS', 'super-admin', 'school-admin', 'admin', 'director'),
  bulkDeleteStudents
);
router.post(
  '/clean-corrupted',
  protect,
  requireRoleAccess('students', 'CLEAN_CORRUPTED_STUDENTS', 'super-admin', 'school-admin', 'admin', 'director'),
  cleanCorruptedStudents
);
router.post(
  '/bulk-promote',
  protect,
  requireRoleAccess('students', 'BULK_PROMOTE_STUDENTS', 'super-admin', 'school-admin', 'principal', 'admin', 'director'),
  bulkPromoteStudents
);
router.post(
  '/upload-file',
  protect,
  requireRoleAccess('students', 'UPLOAD_STUDENT_FILE', 'super-admin', 'school-admin', 'principal', 'admin', 'director'),
  handleStudentFileUpload,
  uploadStudentFile
);
router.post('/send-email-otp', protect, requireRoleAccess('students', 'VERIFY_STUDENT_EMAIL', 'super-admin', 'school-admin', 'principal', 'director'), sendStudentEmailOtp);
router.post('/verify-email-otp', protect, requireRoleAccess('students', 'VERIFY_STUDENT_EMAIL', 'super-admin', 'school-admin', 'principal', 'director'), verifyStudentEmailOtp);
router.post(
  '/',
  protect,
  requireRoleAccess('students', 'ADD_STUDENT', 'super-admin', 'school-admin', 'principal', 'admin', 'director'),
  createStudent
);
router.put(
  '/:id',
  protect,
  requireRoleAccess('students', 'EDIT_STUDENT', 'super-admin', 'school-admin', 'principal', 'admin', 'director'),
  updateStudent
);
router.patch(
  '/:id/status',
  protect,
  requireRoleAccess('students', 'EDIT_STUDENT', 'super-admin', 'school-admin', 'principal', 'admin', 'director'),
  updateStudentStatus
);
router.patch(
  '/:id/deactivate',
  protect,
  requireRoleAccess('students', 'DEACTIVATE_STUDENT', 'super-admin', 'school-admin', 'principal', 'admin', 'director'),
  deactivateStudent
);
router.patch(
  '/:id/reset-password',
  protect,
  requireRoleAccess('students', 'RESET_STUDENT_PASSWORD', 'super-admin', 'school-admin', 'principal', 'admin', 'director'),
  resetStudentPassword
);
router.delete(
  '/:id',
  protect,
  requireRoleAccess('students', 'DELETE_STUDENT', 'super-admin', 'school-admin', 'admin', 'director'),
  deleteStudent
);

export default router;
