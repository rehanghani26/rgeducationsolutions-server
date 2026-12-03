// server/routes/inventoryRoutes.js
import express from 'express';
import multer from 'multer';
import path from 'path';
import { protect } from '../middleware/auth.js';
import { requireRoleAccess } from '../middleware/rbac.js';
import {
  adjustStock,
  createBulkInventoryItems,
  createInventoryItem,
  createPurchase,
  deleteInventoryItem,
  getAlerts,
  getInventory,
  getInventoryActivity,
  getInventoryById,
  getInventorySummary,
  getPurchases,
  getTransactions,
  updateInventoryItem,
  uploadInventoryAttachments,
} from '../controllers/inventoryController.js';
import { createVendor, getVendors } from '../controllers/vendorController.js';

const router = express.Router();


const inventoryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB for PDF, PSD, Excel, docs & images
  fileFilter: (req, file, cb) => {
    const allowedExts = [
      '.pdf',
      '.psd',
      '.xlsx',
      '.xls',
      '.csv',
      '.png',
      '.jpg',
      '.jpeg',
      '.webp',
      '.doc',
      '.docx',
    ];
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!allowedExts.includes(ext)) {
      return cb(
        new Error(
          'Unsupported file type. Allowed: PDF, PSD, Excel (.xlsx/.xls/.csv), Word (.doc/.docx), and Images (PNG/JPG/WEBP).'
        )
      );
    }
    cb(null, true);
  },
});

// Summary, KPIs & Alerts
const requireInventoryRead = requireRoleAccess('inventory');

router.get('/summary', protect, requireInventoryRead, getInventorySummary);
router.get('/alerts', protect, requireInventoryRead, getAlerts);
router.get('/transactions', protect, requireInventoryRead, getTransactions);
router.get('/purchases', protect, requireInventoryRead, getPurchases);
router.post('/purchases', protect, requireRoleAccess('inventory', 'CREATE_PURCHASE_ORDER', 'super-admin', 'school-admin', 'accountant'), createPurchase);


// Stock Adjustments
router.post(
  '/stock-adjust',
  protect,
  requireRoleAccess('inventory', 'ADJUST_STOCK', 'super-admin', 'school-admin', 'accountant'),
  adjustStock
);

// Vendors (backward compatibility)
router.get('/vendors', protect, requireRoleAccess('vendors'), getVendors);
router.post(
  '/vendors',
  protect,
  requireRoleAccess('vendors', 'ADD_VENDOR', 'super-admin', 'school-admin'),
  createVendor
);

// Inventory Attachments & Bulk Creation
router.post(
  '/upload-attachment',
  protect,
  requireRoleAccess('inventory', 'UPLOAD_INVENTORY_ATTACHMENTS', 'super-admin', 'school-admin', 'accountant'),
  inventoryUpload.array('files', 10),
  uploadInventoryAttachments
);

router.post(
  '/bulk',
  protect,
  requireRoleAccess('inventory', 'ADD_INVENTORY_ITEM', 'super-admin', 'school-admin', 'accountant'),
  createBulkInventoryItems
);

// Inventory Items CRUD
router.get('/', protect, requireInventoryRead, getInventory);
router.get('/:id/activity', protect, requireInventoryRead, getInventoryActivity);
router.get('/:id', protect, requireInventoryRead, getInventoryById);

router.post(
  '/',
  protect,
  requireRoleAccess('inventory', 'ADD_INVENTORY_ITEM', 'super-admin', 'school-admin', 'accountant'),
  createInventoryItem
);

router.put(
  '/:id',
  protect,
  requireRoleAccess('inventory', 'EDIT_INVENTORY_ITEM', 'super-admin', 'school-admin', 'accountant'),
  updateInventoryItem
);

router.delete(
  '/:id',
  protect,
  requireRoleAccess('inventory', 'DELETE_INVENTORY_ITEM', 'super-admin', 'school-admin'),
  deleteInventoryItem
);

export default router;
