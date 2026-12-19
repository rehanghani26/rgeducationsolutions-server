import { uploadManagedFile } from '../config/s3.js';
import { allowsRoleAccess } from '../services/roleAccessService.js';
import { loadRoleAccess } from '../middleware/rbac.js';
// 2. External packages
import express from "express";
import multer from "multer";

// 5. Middleware
import { protect } from "../middleware/auth.js";
import { requireRoleAccess } from "../middleware/rbac.js";
import { getClassMaster, getSchoolClassRange, setSchoolClassRange, updateClassOrder } from "../controllers/sessionController.js";
import {
  createTransportAssignment, createTransportRoute, getAcademicReports, getTransportAssignments,
} from "../controllers/sessionOperationsController.js";
import * as hostel from "../controllers/hostelController.js";
import * as library from "../controllers/libraryController.js";
import * as transport from "../controllers/transportController.js";
import noticeRoutes from "./noticeRoutes.js";
import { getSchedulerSettings, updateSchedulerSettings } from '../controllers/schedulerSettingsController.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import {
  readEmailSettings, updateEmailSettings, toggleEmailAccess, previewEmailSettings, testEmailSettings,
  listMailRecipients, reviewSchoolMail, sendSchoolMailBatch, readSchoolEmailMonitoring,
} from "../controllers/emailConfigurationController.js";

// 7. Utilities
import { sendBadRequest } from "../utils/responseUtil.js";

// 8. Controllers
import {
  createClass,
  createSubject,
  getClasses,
  getNotifications,
  getSections,
  getSettings,
  getSchoolProfile,
  getSubjects,
  getTransport,
  updateSettings,
  uploadProfileImage,
} from "../controllers/erpController.js";
import {
  getApplicantLeaveProfile as getApplicantLeaves,
  getAllLeaves,
  getMyLeaves,
  requestLeave,
  reviewLeave,
} from "../controllers/leaveController.js";

const router = express.Router();
requireRoleAccess("leave", "APPROVE_LEAVE", "super-admin", "school-admin", "principal", "director", "teacher", "head-teacher", "hod", "coordinator");
requireRoleAccess("leave", "REJECT_LEAVE", "super-admin", "school-admin", "principal", "director", "teacher", "head-teacher", "hod", "coordinator");

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype.startsWith("image/")) {
      return cb(new Error("Please upload a valid image file"));
    }
    cb(null, true);
  },
});

// Academic Routes
const requireAcademicsRead = requireRoleAccess('academics');

router.get('/classes', protect, requireAcademicsRead, getClasses);
router.get('/class-master', protect, requireAcademicsRead, getClassMaster);
router.patch('/class-master/:id/order', protect, requireRoleAccess('academics', 'REORDER_CLASS_MASTER', 'super-admin', 'school-admin', 'principal', 'admin', 'director'), updateClassOrder);
router.get('/school-class-range', protect, getSchoolClassRange);
router.put('/school-class-range', protect, requireRoleAccess('academics', 'SET_SCHOOL_CLASS_RANGE', 'super-admin', 'school-admin', 'principal', 'admin'), setSchoolClassRange);
router.post(
  '/classes',
  protect,
  requireRoleAccess('academics', 'CREATE_CLASS', 'super-admin', 'school-admin', 'principal', 'admin', 'director'),
  createClass
);
router.get('/sections', protect, requireAcademicsRead, getSections);
router.get('/subjects', protect, requireAcademicsRead, getSubjects);
router.post(
  '/subjects',
  protect,
  requireRoleAccess('academics', 'CREATE_SUBJECT', 'super-admin', 'school-admin', 'principal', 'admin', 'director'),
  createSubject
);
// Library Routes
const requireLibraryRead = requireRoleAccess('library');

router.get('/library/workspace', protect, requireLibraryRead, library.workspace);
router.get('/library/books', protect, requireLibraryRead, library.books);
router.post(
  '/library/books',
  protect,
  requireRoleAccess('library', 'ADD_BOOK', 'super-admin', 'school-admin', 'admin', 'principal', 'director', 'librarian'),
  library.createBook
);
router.put(
  '/library/books/:id',
  protect,
  requireRoleAccess('library', 'EDIT_BOOK', 'super-admin', 'school-admin', 'admin', 'principal', 'director', 'librarian'),
  library.updateBook
);
router.patch(
  '/library/books/:id/status',
  protect,
  requireRoleAccess('library', 'EDIT_BOOK', 'super-admin', 'school-admin', 'admin', 'principal', 'director', 'librarian'),
  library.updateBookStatus
);
router.delete(
  '/library/books/:id',
  protect,
  requireRoleAccess('library', 'DELETE_BOOK', 'super-admin', 'school-admin', 'admin', 'principal', 'librarian'),
  library.removeBook
);
router.get('/library/borrowers', protect, requireLibraryRead, library.borrowers);
router.get('/library/students', protect, requireLibraryRead, library.borrowers);
router.get('/library/students/:studentId', protect, requireLibraryRead, library.studentLibrary);
router.get('/library/issues', protect, requireLibraryRead, library.issues);
router.post(
  '/library/issue',
  protect,
  requireRoleAccess('library', 'ISSUE_BOOK', 'super-admin', 'school-admin', 'admin', 'principal', 'director', 'librarian'),
  library.issue
);
router.patch(
  '/library/issues/:id/return',
  protect,
  requireRoleAccess('library', 'RETURN_BOOK', 'super-admin', 'school-admin', 'admin', 'principal', 'director', 'librarian'),
  library.returnLoan
);
router.patch(
  '/library/issues/:id/renew',
  protect,
  requireRoleAccess('library', 'RENEW_BOOK', 'super-admin', 'school-admin', 'admin', 'principal', 'director', 'librarian'),
  library.renewLoan
);
router.patch(
  '/library/issues/:id/fine',
  protect,
  requireRoleAccess('library', 'MANAGE_LIBRARY_FINES', 'super-admin', 'school-admin', 'admin', 'principal', 'accountant', 'librarian'),
  library.settleFine
);
router.get('/library/history', protect, requireLibraryRead, library.history);
router.get('/library/settings', protect, requireLibraryRead, library.getSettings);
router.put(
  '/library/settings',
  protect,
  requireRoleAccess('library', 'UPDATE_LIBRARY_SETTINGS', 'super-admin', 'school-admin', 'admin', 'principal', 'librarian'),
  library.updateSettings
);

// Transport Routes
const requireTransportRead = requireRoleAccess('transport');

router.get('/transport', protect, requireTransportRead, getTransport);

router.post('/transport', protect, requireRoleAccess('transport', 'ADD_ROUTE', 'super-admin', 'school-admin', 'admin', 'principal'), createTransportRoute);
router.get('/transport/assignments', protect, requireTransportRead, getTransportAssignments);
router.post('/transport/assignments', protect, requireRoleAccess('transport', 'ASSIGN_TRANSPORT_STUDENT', 'super-admin', 'school-admin', 'admin', 'principal'), createTransportAssignment);
router.get('/transport/workspace', protect, requireRoleAccess('transport', 'VIEW_TRANSPORT_WORKSPACE', 'super-admin', 'school-admin', 'admin', 'principal'), transport.workspace);
router.post('/transport/upload-photo', protect, loadRoleAccess, (req, res, next) => {
  if (req.roleAccess?.platformDisabledModules?.includes('transport') ||
      !['ADD_VEHICLE', 'EDIT_VEHICLE'].some((action) => allowsRoleAccess(req.roleAccess, 'transport', action))) {
    return res.status(403).json({ success: false, message: 'Your role cannot upload vehicle photos.' });
  }
  return upload.single('image')(req, res, next);
}, async (req, res, next) => {
  try {
    if (!req.file || !['image/jpeg', 'image/png', 'image/webp'].includes(req.file.mimetype)) {
      return sendBadRequest(res, 'Choose a JPG, PNG, or WebP photo.');
    }
    const file = await uploadManagedFile(req, 'school-erp/transport', req.file);
    return res.status(201).json({ success: true, ...file });
  } catch (error) {
    return next(error);
  }
});
router.post('/transport/vehicles', protect, requireRoleAccess('transport', 'ADD_VEHICLE', 'super-admin', 'school-admin', 'admin', 'principal'), transport.saveVehicle);
router.put('/transport/vehicles/:id', protect, requireRoleAccess('transport', 'EDIT_VEHICLE', 'super-admin', 'school-admin', 'admin', 'principal'), transport.saveVehicle);
router.post('/transport/vehicles/:id/routes', protect, requireRoleAccess('transport', 'REUSE_TRANSPORT_ROUTE', 'super-admin', 'school-admin', 'admin', 'principal'), transport.reuseRoute);
router.post('/transport/routes', protect, requireRoleAccess('transport', 'ADD_ROUTE', 'super-admin', 'school-admin', 'admin', 'principal'), transport.saveRoute);
router.put('/transport/routes/:id', protect, requireRoleAccess('transport', 'EDIT_ROUTE', 'super-admin', 'school-admin', 'admin', 'principal'), transport.saveRoute);
router.post('/transport/runs', protect, requireRoleAccess('transport', 'ADD_TRANSPORT_RUN', 'super-admin', 'school-admin', 'admin', 'principal'), transport.saveRun);
router.put('/transport/runs/:id', protect, requireRoleAccess('transport', 'EDIT_TRANSPORT_RUN', 'super-admin', 'school-admin', 'admin', 'principal'), transport.saveRun);
router.patch('/transport/:kind/:id/status', protect, requireRoleAccess('transport', 'CHANGE_TRANSPORT_STATUS', 'super-admin', 'school-admin', 'admin', 'principal'), transport.setStatus);
router.get('/transport/students', protect, requireRoleAccess('transport', 'VIEW_TRANSPORT_ROSTER', 'super-admin', 'school-admin', 'admin', 'principal'), transport.students);
router.get('/transport/students/:studentId', protect, requireTransportRead, transport.studentTransport);
router.post('/transport/allocations', protect, requireRoleAccess('transport', 'ASSIGN_TRANSPORT_STUDENT', 'super-admin', 'school-admin', 'admin', 'principal'), transport.assign);
router.delete('/transport/allocations/:id', protect, requireRoleAccess('transport', 'REMOVE_TRANSPORT_ASSIGNMENT', 'super-admin', 'school-admin', 'admin', 'principal'), transport.removeAssignment);
router.post('/transport/directions', protect, requireRoleAccess('transport', 'PREVIEW_TRANSPORT_ROUTE', 'super-admin', 'school-admin', 'admin', 'principal'), transport.directions);
// The access endpoint also serves assigned wardens and students.
const schoolwideHostelAccess = requireRoleAccess("hostel", "MANAGE_HOSTEL_SCHOOLWIDE", "super-admin", "school-admin", "principal");
const requireHostelRead = requireRoleAccess('hostel');

router.get('/hostel/access', protect, requireHostelRead, hostel.access);
router.get('/hostel/workspace', protect, requireHostelRead, hostel.workspace);
router.post('/hostel/hostels', protect, requireRoleAccess('hostel', 'ADD_HOSTEL', 'super-admin', 'school-admin', 'principal'), schoolwideHostelAccess, hostel.hostelSave);
router.put('/hostel/hostels/:id', protect, requireRoleAccess('hostel', 'EDIT_HOSTEL', 'super-admin', 'school-admin', 'principal'), schoolwideHostelAccess, hostel.hostelSave);
router.get('/hostel/hostels/history', protect, requireHostelRead, hostel.history);
router.get('/hostel/hostels/:id/history', protect, requireHostelRead, hostel.history);
router.post('/hostel/rooms', protect, requireRoleAccess('hostel', 'ADD_HOSTEL_ROOM', 'super-admin', 'school-admin', 'principal'), hostel.roomSave);
router.put('/hostel/rooms/:id', protect, requireRoleAccess('hostel', 'EDIT_HOSTEL_ROOM', 'super-admin', 'school-admin', 'principal'), hostel.roomSave);
router.post('/hostel/rooms/:id/assignments', protect, requireRoleAccess('hostel', 'ALLOCATE_HOSTEL_BED', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator', 'accountant', 'librarian', 'peon'), hostel.assignRoom);
router.get('/hostel/students', protect, requireHostelRead, hostel.students);
router.get('/hostel/students/:studentId/available-beds', protect, requireHostelRead, hostel.availableBeds);
router.get('/hostel/students/:studentId', protect, requireHostelRead, hostel.studentAllocation);
router.get('/hostel/occupancies', protect, requireHostelRead, hostel.occupancies);
router.post('/hostel/occupancies', protect, requireRoleAccess('hostel', 'ALLOCATE_HOSTEL_BED', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator', 'accountant', 'librarian', 'peon'), hostel.assign);
// The "check-in" and "release" transitions are temporarily disabled.
for (const action of ["leave", "transfer", "continue"]) {
  router.patch(`/hostel/occupancies/:id/${action}`, protect, requireRoleAccess("hostel", "CHANGE_HOSTEL_OCCUPANCY", "super-admin", "school-admin", "principal", "director", "teacher", "head-teacher", "hod", "coordinator", "accountant", "librarian", "peon"), hostel.transition(action));
}
router.patch('/hostel/legacy/:id', protect, requireRoleAccess('hostel', 'REVIEW_HOSTEL_LEGACY', 'super-admin', 'school-admin', 'principal'), hostel.reviewLegacy);
router.get('/reports/academic', protect, requireRoleAccess('reports', 'VIEW_ACADEMIC_REPORTS', 'super-admin', 'school-admin', 'admin', 'principal', 'accountant'), getAcademicReports);

// Notification Routes
const requireNotificationsRead = requireRoleAccess('notifications');

router.get('/notifications', protect, requireNotificationsRead, getNotifications);

// System settings Routes
router.get('/settings', protect, requireRoleAccess('settings'), getSettings);
const manageSchedulerSettings = requireRoleAccess('settings', 'UPDATE_SETTINGS', 'super-admin', 'school-admin');
router.get('/settings/scheduler', protect, manageSchedulerSettings, asyncHandler(getSchedulerSettings));
router.put('/settings/scheduler', protect, manageSchedulerSettings, asyncHandler(updateSchedulerSettings));
// Only users who can update school settings can manage background jobs.
const manageEmailSettings = requireRoleAccess('settings', 'UPDATE_SETTINGS', 'super-admin', 'school-admin');
router.get('/settings/email', protect, manageEmailSettings, readEmailSettings);
router.put('/settings/email', protect, manageEmailSettings, updateEmailSettings);
router.patch('/settings/email/toggle', protect, manageEmailSettings, toggleEmailAccess);
router.post('/settings/email/preview', protect, manageEmailSettings, previewEmailSettings);
router.post('/settings/email/test', protect, manageEmailSettings, testEmailSettings);
router.get('/settings/email/recipients', protect, manageEmailSettings, listMailRecipients);
router.get('/settings/email/monitoring', protect, manageEmailSettings, readSchoolEmailMonitoring);
router.post('/settings/email/mailings', protect, manageEmailSettings, reviewSchoolMail);
router.post('/settings/email/mailings/:id/send', protect, manageEmailSettings, sendSchoolMailBatch);
router.get('/school', protect, getSchoolProfile);
router.put(
  '/settings',
  protect,
  requireRoleAccess('settings', 'UPDATE_SETTINGS', 'super-admin', 'school-admin'),
  updateSettings
);
router.put(
  '/school',
  protect,
  requireRoleAccess('settings', 'UPDATE_SETTINGS', 'super-admin', 'school-admin'),
  updateSettings
);
router.post(
  '/uploads/profile-image',
  protect,
  requireRoleAccess('settings', 'UPLOAD_PROFILE_IMAGE', 'super-admin', 'school-admin'),
  (req, res, next) => {
    upload.single("image")(req, res, (err) => {
      if (!err) return next();

      const message =
        err.code === "LIMIT_FILE_SIZE"
          ? "File size must be less than 5MB"
          : err.message;

      return sendBadRequest(res, message);
    });
  },
  uploadProfileImage
);

// Notice Board Routes
router.use('/notices', noticeRoutes);

// Leave Management Routes
const requireLeaveRead = requireRoleAccess('leave');

router.get('/leaves/my', protect, requireLeaveRead, getMyLeaves);
router.get(
  '/leaves/all',
  protect,
  requireRoleAccess('leave', 'VIEW_ALL_LEAVES', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator'),
  getAllLeaves
);
router.post('/leaves/request', protect, requireRoleAccess('leave', 'APPLY_LEAVE'), requestLeave);
router.patch(
  '/leaves/:id/review',
  protect,
  requireLeaveRead,
  reviewLeave
);
router.get('/leaves/applicant/:id', protect, requireLeaveRead, getApplicantLeaves);
router.get('/my', protect, requireLeaveRead, getMyLeaves);
router.get(
  '/all',
  protect,
  requireRoleAccess('leave', 'VIEW_ALL_LEAVES', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator'),
  getAllLeaves
);
router.get('/applicant/:id', protect, requireLeaveRead, getApplicantLeaves);
router.post('/request', protect, requireRoleAccess('leave', 'APPLY_LEAVE'), requestLeave);
router.patch(
  '/:id/review',
  protect,
  requireLeaveRead,
  reviewLeave
);

export default router;
