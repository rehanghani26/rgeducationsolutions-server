import express from 'express';
import { protect } from '../middleware/auth.js';
import { authorize, requireRoleAccess } from '../middleware/rbac.js';
import {
  createRole,
  getMyRolePermissions,
  getRolePermissions,
  resetRolePermissions,
  updateRolePermissions,
} from '../controllers/roleAccessController.js';
import { governanceRoles } from '../services/roleAccessService.js';

const router = express.Router();
router.use(protect);
router.get('/my', getMyRolePermissions);

router.use(authorize(...governanceRoles), requireRoleAccess('role-access'));
router.get('/', getRolePermissions);
router.post('/', createRole);
router.put('/:role', updateRolePermissions);
router.post(['/reset', '/reset/:role'], resetRolePermissions);
export default router;
