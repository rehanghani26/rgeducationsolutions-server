// 2. External packages
import express from 'express';

// 5. Middleware
import { protect } from '../middleware/auth.js';
import { requireRoleAccess } from '../middleware/rbac.js';

// 8. Controllers
import {
  bulkIssueCertificates,
  createCustomTemplate,
  deleteCustomTemplate,
  getCustomTemplates,
  getDefaultTemplate,
  getIssuedCertificateById,
  getIssuedCertificates,
  issueCertificate,
  revokeCertificate,
  setDefaultTemplate,
  updateCustomTemplate,
  verifyCertificate,
} from '../controllers/documentController.js';

const router = express.Router();

const DOCUMENT_ADMIN_ROLES = ['super-admin', 'school-admin', 'principal', 'director'];

// Certificate Routes
router.post('/certificates/issue', protect, requireRoleAccess('certificates', 'CREATE_CERTIFICATE', ...DOCUMENT_ADMIN_ROLES), issueCertificate);
router.post(
  '/certificates/bulk-issue',
  protect,
  requireRoleAccess('certificates', 'BULK_ISSUE_CERTIFICATES', ...DOCUMENT_ADMIN_ROLES),
  bulkIssueCertificates
);
const requireCertificatesRead = requireRoleAccess('certificates');

router.get('/certificates', protect, requireCertificatesRead, getIssuedCertificates);
router.get('/certificates/:id', protect, requireCertificatesRead, getIssuedCertificateById);
router.patch(
  '/certificates/:id/revoke',
  protect,
  requireRoleAccess('certificates', 'REVOKE_CERTIFICATE', ...DOCUMENT_ADMIN_ROLES),
  revokeCertificate
);

// Public Verification Route
router.get('/verify/:token', verifyCertificate);

// Custom Template Routes
router.get('/templates/custom', protect, requireCertificatesRead, getCustomTemplates);
router.post('/templates/custom', protect, requireRoleAccess('certificates', 'CREATE_CUSTOM_TEMPLATE', ...DOCUMENT_ADMIN_ROLES), createCustomTemplate);
router.put(
  '/templates/custom/:id',
  protect,
  requireRoleAccess('certificates', 'UPDATE_CUSTOM_TEMPLATE', ...DOCUMENT_ADMIN_ROLES),
  updateCustomTemplate
);
router.delete(
  '/templates/custom/:id',
  protect,
  requireRoleAccess('certificates', 'DELETE_CUSTOM_TEMPLATE', ...DOCUMENT_ADMIN_ROLES),
  deleteCustomTemplate
);

// Institution Default / Finalized Template Routes
router.get('/templates/default/:category', protect, requireCertificatesRead, getDefaultTemplate);
router.post('/templates/default', protect, requireRoleAccess('certificates', 'SET_DEFAULT_DOCUMENT_TEMPLATE', ...DOCUMENT_ADMIN_ROLES), setDefaultTemplate);

export default router;
