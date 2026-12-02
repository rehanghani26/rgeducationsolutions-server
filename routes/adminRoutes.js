import express from "express";
import {
  adminLogin,
  onboardSchool,
  checkSlugAvailability,
  getOnboardingClasses,
  getSchools,
  getSchoolById,
  setSchoolClasses,
  updateSchool,
  updateSchoolSession,
  toggleSchoolStatus,
  getCommonProducts,
  createCommonProduct,
  getCommonCategories,
  createCommonCategory,
} from "../controllers/adminController.js";
import { requirePlatformAdmin } from "../middleware/platformAdmin.js";
import { resolveAddress, reverseAddress, suggestAddresses } from "../services/addressLookup.js";
import { sendError, sendSuccess } from "../utils/responseUtil.js";

const router = express.Router();

// Admin Authentication
router.post("/login", adminLogin);
router.use(requirePlatformAdmin);

router.get("/addresses", async (req, res) => {
  try {
    const data = req.query.id === undefined
      ? { suggestions: await suggestAddresses(req.query.q) }
      : { address: await resolveAddress(req.query.id) };
    return sendSuccess(res, undefined, data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : "Address search is unavailable.", error.statusCode || 502);
  }
});

router.post("/addresses/reverse", async (req, res) => {
  try {
    const address = await reverseAddress(req.body);
    return sendSuccess(res, undefined, { address });
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : "Address lookup is unavailable.", error.statusCode || 502);
  }
});

// School Onboarding & Management
router.post("/schools", onboardSchool);
router.get("/schools", getSchools);
router.get("/schools/check-slug", checkSlugAvailability);
router.get("/schools/class-master", getOnboardingClasses);
router.get("/schools/:id", getSchoolById);
router.put("/schools/:id/class-range", setSchoolClasses);
router.put("/schools/:id/session", updateSchoolSession);
router.put("/schools/:id", updateSchool);
router.patch("/schools/:id/status", toggleSchoolStatus);

// Common Catalog
router.get("/products", getCommonProducts);
router.post("/products", createCommonProduct);
router.get("/categories", getCommonCategories);
router.post("/categories", createCommonCategory);

export default router;
