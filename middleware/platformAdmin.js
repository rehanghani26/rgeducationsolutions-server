import mongoose from 'mongoose';
import RGESAdmin from '../models/RGESAdmin.js';
import { verifyAccessToken } from './auth.js';
import { sendError, sendForbidden, sendUnauthorized } from '../utils/responseUtil.js';

export async function requirePlatformAdmin(req, res, next) {
  let claims;
  try {
    const [scheme, token] = (req.get('authorization') || '').split(' ');
    if (scheme === 'Bearer' && token) claims = verifyAccessToken(token);
  } catch {
    return sendUnauthorized(res, 'Sign in to RGES Admin to continue.');
  }
  if (!claims || claims.schoolId || !mongoose.isObjectIdOrHexString(claims.userId)) {
    return sendUnauthorized(res, 'Sign in to RGES Admin to continue.');
  }
  try {
    const admin = await RGESAdmin.findOne({ _id: claims.userId, isActive: true }).select('name role').lean();
    if (!admin) return sendUnauthorized(res, 'Sign in to RGES Admin to continue.');
    req.user = admin;
    return next();
  } catch {
    return sendError(res, 'Unable to verify platform administrator.', 503);
  }
}

export function requirePlatformAccessWrite(req, res, next) {
  if (!['super-admin', 'admin-operator'].includes(req.user?.role)) {
    return sendForbidden(res, 'Your platform role can view school access. An administrator or operator can change it.');
  }
  return next();
}

export function requirePlatformSuperAdmin(req, res, next) {
  if (req.user?.role !== 'super-admin') {
    return sendForbidden(res, 'Only a platform super administrator can permanently delete a school.');
  }
  return next();
}
