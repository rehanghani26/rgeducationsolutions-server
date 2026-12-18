// 2. External packages
import express from 'express';

// 5. Middleware
import { protect } from '../middleware/auth.js';
import { requireRoleAccess } from '../middleware/rbac.js';

// 8. Controllers
import {
  createUser,
  deleteUser,
  getRoles,
  getUserById,
  getUsers,
  resetUserPassword,
  toggleUserStatus,
  updateUser,
} from '../controllers/userController.js';
import {
  sendUserEmailOtp,
  verifyUserEmailOtp,
} from '../controllers/emailVerificationController.js';

const router = express.Router();

/**
 * All user management routes require authentication and Admin privileges
 */
router.use(protect);


/**
 * @route   GET /api/v1/users/roles
 * @desc    Fetch all available staff/company roles with counts
 * @access  Private (Admin)
 */
router.get('/roles', requireRoleAccess('user-management', 'VIEW_STAFF_ROLES', 'super-admin', 'school-admin'), getRoles);

/**
 * @route   GET /api/v1/users
 * @desc    Get paginated staff users with filters
 * @access  Private (Admin)
 */
router.get('/', requireRoleAccess('user-management', 'VIEW_STAFF_ACCOUNTS', 'super-admin', 'school-admin'), getUsers);

/**
 * @route   POST /api/v1/users
 * @desc    Create a new staff user
 * @access  Private (Admin)
 */
router.post('/', requireRoleAccess('user-management', 'CREATE_USER', 'super-admin', 'school-admin'), createUser);

/**
 * @route   GET /api/v1/users/:id
 * @desc    Get user details by ID
 * @access  Private (Admin)
 */
router.get('/:id', requireRoleAccess('user-management', 'VIEW_STAFF_ACCOUNTS', 'super-admin', 'school-admin'), getUserById);

/**
 * @route   PUT /api/v1/users/:id
 * @desc    Update user details
 * @access  Private (Admin)
 */
router.put('/:id', requireRoleAccess('user-management', 'UPDATE_USER', 'super-admin', 'school-admin'), updateUser);

/**
 * @route   DELETE /api/v1/users/:id
 * @desc    Delete user
 * @access  Private (Admin)
 */
router.delete('/:id', requireRoleAccess('user-management', 'DELETE_USER', 'super-admin', 'school-admin'), deleteUser);

/**
 * @route   PATCH /api/v1/users/:id/status
 * @desc    Toggle user active/deactivated status
 * @access  Private (Admin)
 */
router.patch('/:id/status', requireRoleAccess('user-management', 'TOGGLE_USER_STATUS', 'super-admin', 'school-admin'), toggleUserStatus);

/**
 * @route   PATCH /api/v1/users/:id/reset-password
 * @desc    Reset user password
 * @access  Private (Admin)
 */
router.patch('/:id/reset-password', requireRoleAccess('user-management', 'RESET_USER_PASSWORD', 'super-admin', 'school-admin'), resetUserPassword);
router.post('/:id/send-email-otp', requireRoleAccess('user-management', 'UPDATE_USER', 'super-admin', 'school-admin'), sendUserEmailOtp);
router.post('/:id/verify-email-otp', requireRoleAccess('user-management', 'UPDATE_USER', 'super-admin', 'school-admin'), verifyUserEmailOtp);

export default router;
