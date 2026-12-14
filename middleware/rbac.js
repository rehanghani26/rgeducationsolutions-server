import {
  allowsRoleAccess, getActiveRoleConfig, normalizeRole, registerRoleAction,
} from '../services/roleAccessService.js';
import { sendForbidden, sendUnauthorized } from '../utils/responseUtil.js';

export { getActiveRoleConfig, normalizeRole };

export function sendModuleDisabled(res) {
  if (res?.req) res.req.usageBlockedReason = 'module_disabled';
  return res.status(403).json({ success: false, code: 'SCHOOL_MODULE_DISABLED', message: 'This module is disabled for your school.' });
}

// Fixed role checks are reserved for governance and other non-delegable operations.
export const authorize = (...roles) => {
  const allowed = roles.map(normalizeRole);
  return (req, res, next) => {
    if (!req.user) return sendUnauthorized(res, 'Authentication required');
    if (!allowed.includes(normalizeRole(req.user.role))) {
      return sendForbidden(res, 'Your role cannot perform this operation');
    }
    return next();
  };
};

export async function loadRoleAccess(req, _res, next) {
  try {
    req.roleAccess ??= await getActiveRoleConfig(req.schoolId || req.user?.schoolId, req.user?.role);
    return next();
  } catch (error) {
    return next(error);
  }
}

export function requireRoleAccess(module, action = null, ...defaults) {
  registerRoleAction(module, action, defaults);
  return (req, res, next) => {
    if (!req.user) return sendUnauthorized(res, 'Authentication required');
    return loadRoleAccess(req, res, (error) => {
      if (error) return next(error);
      if (req.roleAccess?.platformDisabledModules?.includes(module)) return sendModuleDisabled(res);
      if (!allowsRoleAccess(req.roleAccess, module, action)) {
        return sendForbidden(res, 'Your role does not have access to this operation');
      }
      return next();
    });
  };
}
