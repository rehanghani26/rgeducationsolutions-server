import express from "express";
import { getSubscriptions, updatePlan } from '../controllers/subscriptionController.js';
import {
  adminLogin,
  onboardSchool,
  checkSlugAvailability,
  getOnboardingClasses,
  getSchools,
  getSchoolById,
  getSchoolLogo,
  setSchoolClasses,
  updateSchool,
  updateSchoolSession,
  updateSchoolSuperAdmin,
  getCommonProducts,
  createCommonProduct,
  getCommonCategories,
  createCommonCategory,
} from "../controllers/adminController.js";
import {
  deleteSchoolCompletely,
  getOperationsUsage,
  getSchoolAccess,
  previewSchoolDeletion,
  updateSchoolAccess,
} from '../controllers/platformOperationsController.js';
import {
  requirePlatformAccessWrite,
  requirePlatformAdmin,
  requirePlatformSuperAdmin,
} from "../middleware/platformAdmin.js";
import { resolveAddress, reverseAddress, suggestAddresses } from "../services/addressLookup.js";
import { sendError, sendSuccess } from "../utils/responseUtil.js";
import { listSchoolEmailUsage, readSchoolEmails, updateSchoolEmailPolicy } from '../controllers/platformEmailController.js';

const router = express.Router();

// Admin Authentication
router.post('/login', adminLogin);
router.use(requirePlatformAdmin);
router.get('/subscriptions', getSubscriptions);
router.get('/operations/usage', getOperationsUsage);
router.get('/operations/email', listSchoolEmailUsage);
router.get('/schools/:id/email', readSchoolEmails);
router.patch('/schools/:id/email', requirePlatformAccessWrite, updateSchoolEmailPolicy);

router.get('/addresses', async (req, res) => {
  try {
    const data = req.query.id === undefined
      ? { suggestions: await suggestAddresses(req.query.q) }
      : { address: await resolveAddress(req.query.id) };
    return sendSuccess(res, undefined, data);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : "Address search is unavailable.", error.statusCode || 502);
  }
});

router.post('/addresses/reverse', async (req, res) => {
  try {
    const address = await reverseAddress(req.body);
    return sendSuccess(res, undefined, { address });
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : "Address lookup is unavailable.", error.statusCode || 502);
  }
});

// School Onboarding & Management
router.post('/schools', onboardSchool);
router.get('/schools', getSchools);
router.get('/schools/check-slug', checkSlugAvailability);
router.get('/schools/class-master', getOnboardingClasses);
router.get('/schools/:id', getSchoolById);
router.get('/schools/:id/logo', getSchoolLogo);
router.put('/schools/:id/class-range', setSchoolClasses);
router.put('/schools/:id/session', updateSchoolSession);
router.put('/schools/:id', updateSchool);
router.put('/schools/:id/super-admin', requirePlatformSuperAdmin, updateSchoolSuperAdmin);
router.get('/schools/:id/access', getSchoolAccess);
router.get('/schools/:id/subscriptions', getSubscriptions);
router.put('/schools/:id/subscriptions', requirePlatformAccessWrite, updatePlan);
router.patch('/schools/:id/access', requirePlatformAccessWrite, updateSchoolAccess);
router.patch('/schools/:id/status', requirePlatformAccessWrite, (req, _res, next) => {
  req.body = { ...req.body, reason: req.body?.reason ?? 'Updated through the school status API.' };
  next();
}, updateSchoolAccess);
router.get('/schools/:id/usage', getOperationsUsage);
router.get('/schools/:id/delete-preview', requirePlatformSuperAdmin, previewSchoolDeletion);
router.delete('/schools/:id', requirePlatformSuperAdmin, deleteSchoolCompletely);

// Common Catalog
router.get('/products', getCommonProducts);
router.post('/products', createCommonProduct);
router.get('/categories', getCommonCategories);
router.post('/categories', createCommonCategory);

export default router;
