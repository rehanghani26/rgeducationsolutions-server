import mongoose from 'mongoose';
import { verifyAccessToken } from './auth.js';
import { findSchoolAccess, isSchoolHeld, matchesSchool, sendSchoolHold } from '../services/schoolAccessService.js';
import tenantContext from '../utils/tenantContext.js';
import { sendError, sendForbidden } from '../utils/responseUtil.js';

export async function tenantMiddleware(req, res, next) {
  req.getModel = (modelName) => mongoose.model(modelName);
  const identifier = req.get('x-school-id') || req.get('x-collection-name') ||
    req.get('x-tenant-id') || req.query.schoolId || req.query.collectionName;
  const path = req.originalUrl.split('?')[0];
  const isPublicAuth = /^\/api(?:\/v1)?\/auth\/(?!me(?:\/|$))/.test(path);
  const isLogout = /^\/api(?:\/v1)?\/auth\/logout\/?$/.test(path);
  let claims;
  if (!isPublicAuth) {
    const token = req.get('authorization')?.match(/^Bearer (.+)$/i)?.[1] || req.cookies?.accessToken;
    if (token) {
      try {
        claims = verifyAccessToken(token);
      } catch {
        // protect returns the authentication error.
      }
    }
  }

  try {
    const school = await findSchoolAccess(claims?.schoolId || identifier);
    if (!school) return next();
    const schoolId = school.schoolId || school._id;
    req.usageSchoolId = String(schoolId);
    if (claims?.schoolId) {
      if (identifier && !matchesSchool(school, identifier)) {
        return sendForbidden(res, 'The account does not belong to this school');
      }
    }
    if (isSchoolHeld(school) && !isLogout) return sendSchoolHold(res, school);

    req.schoolAccess = school;
    req.tenant = { ...school, schoolId, _id: schoolId };
    req.schoolId = schoolId;
    req.models = mongoose.models;
    return tenantContext.run({ schoolId, user: req.user, schoolAccess: school }, next);
  } catch {
    return sendError(res, 'Unable to verify school access.', 503);
  }
}

export default tenantMiddleware;
