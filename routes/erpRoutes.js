// 2. External packages
import express from "express";
import multer from "multer";

// 5. Middleware
import { protect } from "../middleware/auth.js";
import { authorize } from "../middleware/rbac.js";
import { getClassMaster, getSchoolClassRange, setSchoolClassRange, updateClassOrder } from "../controllers/sessionController.js";
import {
  createTransportAssignment, createTransportRoute, getAcademicReports, getTransportAssignments,
} from "../controllers/sessionOperationsController.js";
import * as hostel from "../controllers/hostelController.js";
import * as transport from "../controllers/transportController.js";

// 7. Utilities
import { sendBadRequest } from "../utils/responseUtil.js";

// 8. Controllers
import {
  createBook,
  createClass,
  createNotice,
  createSubject,
  deleteNotice,
  getBooks,
  getClasses,
  getLibraryIssues,
  getNotifications,
  getNotices,
  getSections,
  getSettings,
  getSchoolProfile,
  getSubjects,
  getTransport,
  issueBook,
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
router.get("/classes", protect, getClasses);
router.get("/class-master", protect, getClassMaster);
router.patch("/class-master/:id/order", protect, authorize("super-admin", "school-admin", "principal", "admin", "director"), updateClassOrder);
router.get("/school-class-range", protect, getSchoolClassRange);
router.put("/school-class-range", protect, authorize("super-admin", "school-admin", "principal", "admin"), setSchoolClassRange);
router.post(
  "/classes",
  protect,
  authorize("super-admin", "school-admin", "principal", "admin", "director"),
  createClass
);
router.get("/sections", protect, getSections);
router.get("/subjects", protect, getSubjects);
router.post(
  "/subjects",
  protect,
  authorize("super-admin", "school-admin", "principal", "admin", "director"),
  createSubject
);
// Library Routes
router.get("/library/books", protect, getBooks);
router.post(
  "/library/books",
  protect,
  authorize("super-admin", "school-admin", "librarian"),
  createBook
);
router.get("/library/issues", protect, getLibraryIssues);
router.post(
  "/library/issue",
  protect,
  authorize("super-admin", "school-admin", "librarian"),
  issueBook
);

// Transport Routes
router.get("/transport", protect, getTransport);
const operationsAdmin = authorize("super-admin", "school-admin", "admin", "principal");
router.post("/transport", protect, operationsAdmin, createTransportRoute);
router.get("/transport/assignments", protect, getTransportAssignments);
router.post("/transport/assignments", protect, operationsAdmin, createTransportAssignment);
router.get("/transport/workspace", protect, operationsAdmin, transport.workspace);
router.post("/transport/vehicles", protect, operationsAdmin, transport.saveVehicle);
router.put("/transport/vehicles/:id", protect, operationsAdmin, transport.saveVehicle);
router.post("/transport/vehicles/:id/routes", protect, operationsAdmin, transport.reuseRoute);
router.post("/transport/routes", protect, operationsAdmin, transport.saveRoute);
router.put("/transport/routes/:id", protect, operationsAdmin, transport.saveRoute);
router.post("/transport/runs", protect, operationsAdmin, transport.saveRun);
router.put("/transport/runs/:id", protect, operationsAdmin, transport.saveRun);
router.patch("/transport/:kind/:id/status", protect, operationsAdmin, transport.setStatus);
router.get("/transport/students", protect, operationsAdmin, transport.students);
router.get("/transport/students/:studentId", protect, transport.studentTransport);
router.post("/transport/allocations", protect, operationsAdmin, transport.assign);
router.delete("/transport/allocations/:id", protect, operationsAdmin, transport.removeAssignment);
router.post("/transport/directions", protect, operationsAdmin, transport.directions);
router.get("/hostel/access", protect, hostel.access);
router.get("/hostel/workspace", protect, hostel.workspace);
router.post("/hostel/hostels", protect, hostel.hostelSave);
router.put("/hostel/hostels/:id", protect, hostel.hostelSave);
router.get("/hostel/hostels/history", protect, hostel.history);
router.get("/hostel/hostels/:id/history", protect, hostel.history);
router.post("/hostel/rooms", protect, hostel.roomSave);
router.put("/hostel/rooms/:id", protect, hostel.roomSave);
router.post("/hostel/rooms/:id/assignments", protect, hostel.assignRoom);
router.get("/hostel/students", protect, hostel.students);
router.get("/hostel/students/:studentId/available-beds", protect, hostel.availableBeds);
router.get("/hostel/students/:studentId", protect, hostel.studentAllocation);
router.get("/hostel/occupancies", protect, hostel.occupancies);
router.post("/hostel/occupancies", protect, hostel.assign);
// The "check-in" and "release" transitions are temporarily disabled.
for (const action of ["leave", "transfer", "continue"]) {
  router.patch(`/hostel/occupancies/:id/${action}`, protect, hostel.transition(action));
}
router.patch("/hostel/legacy/:id", protect, hostel.reviewLegacy);
router.get("/reports/academic", protect, authorize("super-admin", "school-admin", "admin", "principal", "accountant"), getAcademicReports);

// Notification Routes
router.get("/notifications", protect, getNotifications);

// System settings Routes
router.get("/settings", protect, getSettings);
router.get("/school", protect, getSchoolProfile);
router.put(
  "/settings",
  protect,
  authorize("super-admin", "school-admin"),
  updateSettings
);
router.put(
  "/school",
  protect,
  authorize("super-admin", "school-admin"),
  updateSettings
);
router.post(
  "/uploads/profile-image",
  protect,
  authorize("super-admin", "school-admin"),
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
router.get("/notices", protect, getNotices);
router.post(
  "/notices",
  protect,
  authorize("super-admin", "school-admin", "principal"),
  createNotice
);
router.delete(
  "/notices/:id",
  protect,
  authorize("super-admin", "school-admin", "principal"),
  deleteNotice
);

// Leave Management Routes
router.get("/leaves/my", protect, getMyLeaves);
router.get(
  "/leaves/all",
  protect,
  authorize(
    "super-admin",
    "school-admin",
    "principal",
    "teacher",
    "head-teacher",
    "hod"
  ),
  getAllLeaves
);
router.post("/leaves/request", protect, requestLeave);
router.patch(
  "/leaves/:id/review",
  protect,
  authorize(
    "super-admin",
    "school-admin",
    "principal",
    "teacher",
    "head-teacher"
  ),
  reviewLeave
);
router.get("/leaves/applicant/:id", protect, getApplicantLeaves);
router.get("/my", protect, getMyLeaves);
router.get(
  "/all",
  protect,
  authorize(
    "super-admin",
    "school-admin",
    "principal",
    "teacher",
    "head-teacher",
    "hod"
  ),
  getAllLeaves
);
router.get("/applicant/:id", protect, getApplicantLeaves);
router.post("/request", protect, requestLeave);
router.patch(
  "/:id/review",
  protect,
  authorize(
    "super-admin",
    "school-admin",
    "principal",
    "teacher",
    "head-teacher"
  ),
  reviewLeave
);

export default router;
