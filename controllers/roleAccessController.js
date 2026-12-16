import { getDefaultRolePermissions } from '../config/defaultRolePermissions.js';
import {
  buildRolePermissionUpdate, deleteRoleOverrides, getActiveRoleConfig, getRoleCatalog,
  getRoleChoices, governanceRoles, isCustomRole, listSchoolRolePermissions,
  normalizeRole, resolveRoleConfig, saveRolePermission,
} from '../services/roleAccessService.js';
import { logActivity } from '../utils/activityLogger.js';
import { sendBadRequest, sendCreated, sendForbidden, sendNotFound, sendSuccess } from '../utils/responseUtil.js';

const getSchoolId = (req) => req.schoolId || req.user?.schoolId;
const canManageRoles = (req) => governanceRoles.includes(normalizeRole(req.user.role));

export const getRolePermissions = async (req, res, next) => {
  try {
    const schoolId = getSchoolId(req);
    if (!schoolId) return sendBadRequest(res, 'Active school tenant is required');
    if (!canManageRoles(req)) return sendForbidden(res, 'Your role cannot manage permissions');

    const catalog = await listSchoolRolePermissions(schoolId);
    return sendSuccess(res, undefined, catalog);
  } catch (error) {
    return next(error);
  }
};

export const getMyRolePermissions = async (req, res, next) => {
  try {
    const role = normalizeRole(req.user.role);
    const permissions = await getActiveRoleConfig(getSchoolId(req), role);
    if (!permissions) return sendForbidden(res, 'This account has no active role');
    const schoolControls = req.schoolAccess
      ? {
          aiSettings: req.schoolAccess.aiSettings || { provider: 'auto', dailyRequestLimit: null, dailyTokenLimit: null },
          locationSettings: req.schoolAccess.locationSettings || { enabled: true, dailyRequestLimit: null },
        }
      : null;
    return sendSuccess(res, undefined, { role, permissions, allButtons: getRoleCatalog().allButtons, schoolControls, subscription: req.accountSubscription });
  } catch (error) {
    return next(error);
  }
};

async function audit(req, action, role) {
  await logActivity({
    schoolId: getSchoolId(req),
    userId: req.user.id || req.user._id,
    action,
    module: 'setup',
    details: role,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
  });
}

export const createRole = async (req, res, next) => {
  try {
    const schoolId = getSchoolId(req);
    if (!schoolId) return sendBadRequest(res, 'Active school tenant is required');
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (!slug || name.length > 64) return sendBadRequest(res, 'Enter a role name of up to 64 characters');
    const role = `custom-${slug}`;
    const record = await saveRolePermission(schoolId, role, {
      name, modules: [], buttons: [], isCustomized: true,
    }, { create: true, custom: true });
    if (!record) return res.status(409).json({ success: false, message: 'A role with this name already exists' });
    await audit(req, 'CREATE_ROLE', role);
    return sendCreated(res, 'Role created', { rolePermission: resolveRoleConfig(role, record) });
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ success: false, message: 'A role with this name already exists' });
    return next(error);
  }
};

export const updateRolePermissions = async (req, res, next) => {
  try {
    const schoolId = getSchoolId(req);
    if (!schoolId) return sendBadRequest(res, 'Active school tenant is required');
    const role = normalizeRole(req.params.role);
    if (role === 'super-admin') return sendForbidden(res, 'Super Admin access is fixed');
    const existing = await getActiveRoleConfig(schoolId, role);
    if (!existing) return sendNotFound(res, 'Role does not exist');
    const payload = buildRolePermissionUpdate(role, req.body || {}, existing);
    if (!payload) return sendBadRequest(res, 'Select valid modules, actions and workflow settings for this role');
    const record = await saveRolePermission(schoolId, role, payload, { custom: isCustomRole(role) });
    if (!record) return sendNotFound(res, 'Role does not exist');
    await audit(req, 'UPDATE_ROLE_PERMISSIONS', role);
    return sendSuccess(res, 'Role permissions saved', {
      rolePermission: { ...resolveRoleConfig(role, record), ...getRoleChoices(role) },
    });
  } catch (error) {
    return next(error);
  }
};

export const resetRolePermissions = async (req, res, next) => {
  try {
    const schoolId = getSchoolId(req);
    if (!schoolId) return sendBadRequest(res, 'Active school tenant is required');
    const role = normalizeRole(req.params.role);
    if (role === 'super-admin') return sendForbidden(res, 'Super Admin access is fixed');
    if (role && !getDefaultRolePermissions(role)) return sendBadRequest(res, 'Only built-in roles have factory defaults');
    const roles = role ? [role] : getRoleCatalog().systemRoles.filter((key) => key !== 'super-admin');
    await deleteRoleOverrides(schoolId, roles);
    await audit(req, 'RESET_ROLE_PERMISSIONS', role || 'Built-in roles');
    return sendSuccess(res, 'Built-in role defaults restored');
  } catch (error) {
    return next(error);
  }
};
