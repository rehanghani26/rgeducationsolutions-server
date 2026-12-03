// server/routes/vendorRoutes.js
import express from 'express';
import { protect } from '../middleware/auth.js';
import { requireRoleAccess } from '../middleware/rbac.js';
import {
  getVendors,
  getVendorById,
  createVendor,
  updateVendor,
  deleteVendor,
  getVendorBills,
  recordVendorPayment,
} from '../controllers/vendorController.js';

const router = express.Router();


const requireVendorsRead = requireRoleAccess('vendors');

router.get('/', protect, requireVendorsRead, getVendors);
router.get('/:id', protect, requireVendorsRead, getVendorById);
router.get('/:id/bills', protect, requireVendorsRead, getVendorBills);

router.post(
  '/',
  protect,
  requireRoleAccess('vendors', 'ADD_VENDOR', 'super-admin', 'school-admin', 'accountant'),
  createVendor
);

router.put(
  '/:id',
  protect,
  requireRoleAccess('vendors', 'UPDATE_VENDOR', 'super-admin', 'school-admin', 'accountant'),
  updateVendor
);

router.delete(
  '/:id',
  protect,
  requireRoleAccess('vendors', 'DELETE_VENDOR', 'super-admin', 'school-admin'),
  deleteVendor
);

router.post(
  '/:id/pay',
  protect,
  requireRoleAccess('vendors', 'PAY_VENDOR', 'super-admin', 'school-admin', 'accountant'),
  recordVendorPayment
);

export default router;
