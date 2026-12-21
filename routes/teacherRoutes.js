import { uploadTeacherAttachment } from '../services/teacherProfileService.js';
import { allowsRoleAccess } from '../services/roleAccessService.js';
import { loadRoleAccess } from '../middleware/rbac.js';
import { sendProcurementError } from '../utils/procurementValues.js';
import { sendCreated, sendForbidden } from '../utils/responseUtil.js';
// 2. External packages
import express from "express";
import multer from "multer";

// 5. Middleware
import { protect } from "../middleware/auth.js";
import { requireRoleAccess } from "../middleware/rbac.js";
import { sendBadRequest } from "../utils/responseUtil.js";

// 8. Controllers
import {
  getAllLeaves,
  getMyLeaves,
  requestLeave,
  reviewLeave,
} from "../controllers/leaveController.js";
import {
  bulkDeleteTeachers,
  bulkImportTeachers,
  createTeacher,
  deactivateTeacher,
  deleteTeacher,
  exportTeachers,
  getTeacherActivity,
  getTeacherById,
  getTeacherCredentials,
  getTeacherFile,
  getTeachers,
  resetTeacherPassword,
  updateTeacher,
} from "../controllers/teacherController.js";
import {
  sendTeacherEmailOtp,
  verifyTeacherEmailOtp,
} from "../controllers/emailVerificationController.js";
import {
  getTeacherEmails,
  sendTeacherDirectEmail,
  toggleTeacherEmailService,
} from "../controllers/entityEmailController.js";

const router = express.Router();
requireRoleAccess("leave", "APPROVE_LEAVE", "super-admin", "school-admin", "principal", "director", "teacher", "head-teacher", "hod", "coordinator");
requireRoleAccess("leave", "REJECT_LEAVE", "super-admin", "school-admin", "principal", "director", "teacher", "head-teacher", "hod", "coordinator");

const uploadProfileFiles = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 1024 * 1024, files: 2, fields: 1, fieldSize: 64 * 1024 },
}).fields([{ name: 'photo', maxCount: 1 }, { name: 'aadhaar', maxCount: 1 }]);

const uploadTeacherFile = multer({ storage: multer.memoryStorage(), limits: { fileSize: 1024 * 1024 } }).single('file');
router.post('/upload-file', protect, loadRoleAccess, (req, res, next) => {
  if (req.roleAccess?.platformDisabledModules?.includes('teachers') ||
    !['ADD_TEACHER', 'EDIT_TEACHER'].some((action) => allowsRoleAccess(req.roleAccess, 'teachers', action))) {
    return sendForbidden(res, 'Your role cannot upload teacher files');
  }
  return uploadTeacherFile(req, res, (error) => error ? sendBadRequest(res, 'Each teacher file must be 1 MB or smaller.') : next());
}, async (req, res) => {
  try {
    if (!req.file || !['photo', 'aadhaar'].includes(req.body.kind)) return sendBadRequest(res, 'Choose a teacher file.');
    const file = await uploadTeacherAttachment(req, req.body.kind, req.file);
    return sendCreated(res, 'File uploaded successfully', file);
  } catch (error) {
    return sendProcurementError(res, error);
  }
});

function readTeacherProfile(req, res, next) {
  if (!req.is('multipart/form-data')) return next();
  uploadProfileFiles(req, res, (error) => {
    if (error) {
      return sendBadRequest(res, error.code === 'LIMIT_FILE_SIZE' ? 'Each teacher file must be 1 MB or smaller.' : 'Could not read the teacher files.');
    }
    try {
      req.body = JSON.parse(req.body.profile || '');
    } catch {
      return sendBadRequest(res, 'Provide the teacher profile with the files.');
    }
    return next();
  });
}

// Route: GET /api/v1/teachers/export/csv
// Export teachers list as CSV
// Access: Private (Admin / Principal)
const requireTeachersRead = requireRoleAccess('teachers');

router.get(
  '/export/csv',
  protect,
  requireTeachersRead,
  exportTeachers
);

// Route: POST /api/v1/teachers/bulk-import
// Bulk import faculty staff records
// Access: Private (Admin / Principal)
router.post(
  '/bulk-import',
  protect,
  requireRoleAccess('teachers', 'BULK_IMPORT_TEACHERS', 'super-admin', 'school-admin', 'principal'),
  bulkImportTeachers
);

// Route: GET /api/v1/teachers
// Get paginated teachers with filters
// Access: Private
router.get('/', protect, requireTeachersRead, getTeachers);

// Leaves management (Registered above /:id parameter matching route to prevent route clashing)
router.get(
  '/leaves/all',
  protect,
  requireRoleAccess('leave', 'VIEW_ALL_LEAVES', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator'),
  getAllLeaves
);
const requireLeaveRead = requireRoleAccess('leave');

router.get(
  '/leaves/my',
  protect,
  requireLeaveRead,
  getMyLeaves
);
router.post(
  '/leaves/request',
  protect,
  requireRoleAccess('leave', 'APPLY_LEAVE', 'teacher', 'head-teacher', 'hod', 'coordinator'),
  requestLeave
);
router.patch(
  '/:teacherId/leaves/:leaveId',
  protect,
  requireLeaveRead,
  reviewLeave
);

router.get(
  '/:id/credentials',
  protect,
  requireRoleAccess('teachers', 'VIEW_TEACHER_CREDENTIALS', 'super-admin'),
  getTeacherCredentials
);

router.post(
  '/send-email-otp',
  protect,
  requireRoleAccess('teachers', 'EDIT_TEACHER', 'super-admin', 'school-admin', 'principal'),
  sendTeacherEmailOtp
);
router.post(
  '/verify-email-otp',
  protect,
  requireRoleAccess('teachers', 'EDIT_TEACHER', 'super-admin', 'school-admin', 'principal'),
  verifyTeacherEmailOtp
);
router.get('/:id/activity', protect, requireTeachersRead, getTeacherActivity);
router.get('/:id/emails', protect, requireTeachersRead, getTeacherEmails);
router.post(
  '/:id/emails/send',
  protect,
  requireRoleAccess('teachers', 'EDIT_TEACHER', 'super-admin', 'school-admin', 'principal'),
  sendTeacherDirectEmail
);
router.patch(
  '/:id/email-service',
  protect,
  requireRoleAccess('teachers', 'EDIT_TEACHER', 'super-admin', 'school-admin', 'principal'),
  toggleTeacherEmailService
);
const readTeacherPrivateFile = requireRoleAccess('teachers', 'VIEW_TEACHER_FILES', 'super-admin', 'school-admin', 'principal', 'director');
router.get('/:id/files/:kind', protect, (req, res, next) => (req.params.kind === 'photo' ? requireTeachersRead : readTeacherPrivateFile)(req, res, next), getTeacherFile);
router.get('/:id', protect, requireTeachersRead, getTeacherById);
router.post(
  '/bulk-delete',
  protect,
  requireRoleAccess('teachers', 'BULK_DELETE_TEACHERS', 'super-admin', 'school-admin'),
  bulkDeleteTeachers
);
router.post(
  '/',
  protect,
  requireRoleAccess('teachers', 'ADD_TEACHER', 'super-admin', 'school-admin', 'principal'),
  readTeacherProfile,
  createTeacher
);
router.put(
  '/:id',
  protect,
  requireRoleAccess('teachers', 'EDIT_TEACHER', 'super-admin', 'school-admin', 'principal'),
  readTeacherProfile,
  updateTeacher
);
router.patch(
  '/:id/deactivate',
  protect,
  requireRoleAccess('teachers', 'DEACTIVATE_TEACHER', 'super-admin', 'school-admin', 'principal'),
  deactivateTeacher
);
router.patch(
  '/:id/reset-password',
  protect,
  requireRoleAccess('teachers', 'RESET_TEACHER_PASSWORD', 'super-admin', 'school-admin', 'principal'),
  resetTeacherPassword
);
router.delete(
  '/:id',
  protect,
  requireRoleAccess('teachers', 'DELETE_TEACHER', 'super-admin', 'school-admin'),
  deleteTeacher
);

export default router;
