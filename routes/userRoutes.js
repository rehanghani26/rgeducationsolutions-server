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
import {
  getUserEmails,
  sendUserDirectEmail,
  toggleUserEmailService,
} from '../controllers/entityEmailController.js';

const router = express.Router();

// All user management routes require authentication and Admin privileges
router.use(protect);


// Route: GET /api/v1/users/roles
// Fetch all available staff/company roles with counts
// Access: Private (Admin)
router.get('/roles', requireRoleAccess('user-management', 'VIEW_STAFF_ROLES', 'super-admin', 'school-admin'), getRoles);

// Route: GET /api/v1/users
// Get paginated staff users with filters
// Access: Private (Admin)
router.get('/', requireRoleAccess('user-management', 'VIEW_STAFF_ACCOUNTS', 'super-admin', 'school-admin'), getUsers);

// Route: POST /api/v1/users
// Create a new staff user
// Access: Private (Admin)
router.post('/', requireRoleAccess('user-management', 'CREATE_USER', 'super-admin', 'school-admin'), createUser);

// Route: GET /api/v1/users/:id/emails
// Get user email service status and complete email history timeline
// Access: Private (Admin)
router.get('/:id/emails', requireRoleAccess('user-management', 'VIEW_STAFF_ACCOUNTS', 'super-admin', 'school-admin'), getUserEmails);

// Route: POST /api/v1/users/:id/emails/send
// Send a direct email to a staff user
// Access: Private (Admin)
router.post('/:id/emails/send', requireRoleAccess('user-management', 'UPDATE_USER', 'super-admin', 'school-admin'), sendUserDirectEmail);

// Route: PATCH /api/v1/users/:id/email-service
// Toggle email services or per-module alerts for a staff user
// Access: Private (Admin)
router.patch('/:id/email-service', requireRoleAccess('user-management', 'UPDATE_USER', 'super-admin', 'school-admin'), toggleUserEmailService);

// Route: GET /api/v1/users/:id
// Get user details by ID
// Access: Private (Admin)
router.get('/:id', requireRoleAccess('user-management', 'VIEW_STAFF_ACCOUNTS', 'super-admin', 'school-admin'), getUserById);

// Route: PUT /api/v1/users/:id
// Update user details
// Access: Private (Admin)
router.put('/:id', requireRoleAccess('user-management', 'UPDATE_USER', 'super-admin', 'school-admin'), updateUser);

// Route: DELETE /api/v1/users/:id
// Delete user
// Access: Private (Admin)
router.delete('/:id', requireRoleAccess('user-management', 'DELETE_USER', 'super-admin', 'school-admin'), deleteUser);

// Route: PATCH /api/v1/users/:id/status
// Toggle user active/deactivated status
// Access: Private (Admin)
router.patch('/:id/status', requireRoleAccess('user-management', 'TOGGLE_USER_STATUS', 'super-admin', 'school-admin'), toggleUserStatus);

// Route: PATCH /api/v1/users/:id/reset-password
// Reset user password
// Access: Private (Admin)
router.patch('/:id/reset-password', requireRoleAccess('user-management', 'RESET_USER_PASSWORD', 'super-admin', 'school-admin'), resetUserPassword);
router.post('/:id/send-email-otp', requireRoleAccess('user-management', 'UPDATE_USER', 'super-admin', 'school-admin'), sendUserEmailOtp);
router.post('/:id/verify-email-otp', requireRoleAccess('user-management', 'UPDATE_USER', 'super-admin', 'school-admin'), verifyUserEmailOtp);

export default router;
