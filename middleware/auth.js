import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { checkFallback } from "../config/db.js";
import Student from "../models/Student.js";
import User from "../models/User.js";
import { FallbackDb } from "../services/dbFallback.js";
import tenantContext from "../utils/tenantContext.js";
import { sendError, sendForbidden, sendUnauthorized } from "../utils/responseUtil.js";
import { resolveAcademicScope } from "./academicSession.js";
import { studentAccessError } from "../utils/studentStatus.js";
import { getSubscriptionAccess } from '../services/accountSubscriptionService.js';
import { findSchoolAccess, isSchoolHeld, matchesSchool, sendSchoolHold } from '../services/schoolAccessService.js';

/**
 * @file auth.js
 * @description Centralized multi-tenant authentication middleware.
 * Generates and verifies JWT tokens embedding { userId, schoolId, role }.
 * Attaches authenticated tenant context to req and tenantContext AsyncLocalStorage.
 */

const getJwtSecret = () =>
  process.env.JWT_SECRET || "super_secret_jwt_access_key_ChangeMe";
const getJwtRefreshSecret = () =>
  process.env.JWT_REFRESH_SECRET ||
  "super_secret_jwt_refresh_key_ChangeMe";

export const verifyAccessToken = (token) => jwt.verify(token, getJwtSecret());
export const verifyRefreshToken = (token) => jwt.verify(token, getJwtRefreshSecret());

/**
 * Generates access and refresh JWT tokens containing userId, schoolId, and role.
 *
 * @param {Object} user - User document or fallback record.
 * @param {Object} [school=null] - School tenant metadata.
 * @returns {{ accessToken: string, refreshToken: string }} Token pair.
 */
export const generateTokens = (user, school = null) => {
  const schoolId =
    user.schoolId ||
    school?.schoolId ||
    school?._id ||
    user._schoolId ||
    undefined;

  const userId = String(user.id || user._id);

  const payload = {
    userId,
    id: userId,
    schoolId,
    role: user.role,
    name: user.name || "User",
    ...(user.role === 'student' && { statusVersion: user.statusVersion || 0 }),
  };

  const accessToken = jwt.sign(payload, getJwtSecret(), { expiresIn: "7d" });
  const refreshToken = jwt.sign(payload, getJwtRefreshSecret(), {
    expiresIn: "7d",
  });

  return { accessToken, refreshToken };
};

/**
 * Middleware that protects routes by verifying Bearer JWT tokens.
 * Validates user, extracts userId, schoolId, and role, and wraps downstream handlers
 * within tenantContext AsyncLocalStorage for automatic query scoping.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @param {import('express').NextFunction} next - Express next middleware callback.
 */
export const protect = (req, res, next) => authenticate(req, res, next, true);
export const authenticateAccount = (req, res, next) => authenticate(req, res, next, false);

const authenticate = async (req, res, next, requireSubscription) => {
  let token = null;

  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith("Bearer")
  ) {
    token = req.headers.authorization.split(" ")[1];
  } else if (req.cookies && req.cookies.accessToken) {
    token = req.cookies.accessToken;
  }

  if (!token) {
    return sendUnauthorized(res, "Not authorized, token missing");
  }

  try {
    const decoded = verifyAccessToken(token);
    const requestedSchool = req.tenant?.schoolId;
    const userId = decoded.userId || decoded.id;

    if (decoded.role === 'parent') {
      return sendForbidden(res, "Parent accounts do not have access.");
    }

    let user = null;
    if (checkFallback()) {
      if (decoded.role === 'student') {
        user = FallbackDb.findById("students", userId);
        if (user) {
          user.role = 'student';
          user.profileId = user.id || user._id;
        }
      } else {
        user = FallbackDb.findById("users", userId);
      }
    } else {
      if (decoded.role === 'student') {
        if (userId && mongoose.Types.ObjectId.isValid(userId)) {
          user = await Student.findById(userId)
            .setOptions({ skipTenantFilter: true })
            .select("-password");
        }
        if (!user && (decoded.admissionNumber || decoded.username)) {
          const adm = String(decoded.admissionNumber || decoded.username).toUpperCase();
          user = await Student.findOne({
            admissionNumber: adm,
            ...(decoded.schoolId ? { schoolId: String(decoded.schoolId).trim().toUpperCase() } : {}),
          })
            .setOptions({ skipTenantFilter: true })
            .select("-password");
        }
        if (user) {
          user.role = 'student';
          user.profileId = user._id;
        }
      } else {
        if (userId && mongoose.Types.ObjectId.isValid(userId)) {
          user = await User.findById(userId)
            .setOptions({ skipTenantFilter: true })
            .select("-password");
        }
        if (!user && decoded.username) {
          user = await User.findOne({
            username: decoded.username,
            ...(decoded.schoolId ? { schoolId: String(decoded.schoolId).trim().toUpperCase() } : {}),
          })
            .setOptions({ skipTenantFilter: true })
            .select("-password");
        }
      }
    }

    if (decoded.role === 'student') {
      const accessError = studentAccessError(user);
      if (accessError) return sendForbidden(res, accessError);
      if (user && (decoded.statusVersion || 0) !== (user.statusVersion || 0)) {
        return sendUnauthorized(res, 'Sign in again to access your student account.');
      }
    }
    if (user && (user.isActive === false || user.status === "inactive")) {
      return sendForbidden(
        res,
        "Your account has been deactivated by the administrator. Access denied."
      );
    }

    if (!user) return sendUnauthorized(res, 'This account is no longer available');
    const schoolId = user.schoolId || decoded.schoolId;
    const sameSchool = (left, right) =>
      String(left || '').trim().toUpperCase() === String(right || '').trim().toUpperCase();
    const matchesTenant = !requestedSchool || sameSchool(requestedSchool, schoolId) ||
      (req.schoolAccess && matchesSchool(req.schoolAccess, schoolId));
    if (!schoolId || (decoded.schoolId && !sameSchool(decoded.schoolId, schoolId)) || !matchesTenant) {
      return sendForbidden(res, 'The account does not belong to this school');
    }

    req.usageSchoolId = String(schoolId);
    try {
      req.schoolAccess ??= await findSchoolAccess(String(schoolId));
    } catch {
      return sendError(res, 'Unable to verify school access.', 503);
    }
    if (isSchoolHeld(req.schoolAccess)) return sendSchoolHold(res, req.schoolAccess);

    req.user = user.toObject ? user.toObject() : { ...user };
    delete req.user.permissions;
    req.schoolId = schoolId;
    req.user.schoolId = schoolId;
    req.user.userId = userId;
    req.user.id ||= userId;
    if (decoded.role === 'student') {
      req.user.role = 'student';
      req.user.profileId ||= user.profileId || req.user._id || userId;
    }
    // Attach schoolId header for downstream compatibility
    if (schoolId) {
      req.headers["x-school-id"] = schoolId;
    }

    let academicScope;
    try {
      if (requireSubscription) {
        req.accountSubscription = await getSubscriptionAccess(req.schoolAccess, req.user);
        if (!req.accountSubscription.hasAccess) {
          return res.status(402).json({
            success: false, code: 'SUBSCRIPTION_REQUIRED', message: 'Subscribe to access this school account.',
            subscription: req.accountSubscription,
          });
        }
        academicScope = await resolveAcademicScope(req);
      }
      if (academicScope?.legacy && !["GET", "HEAD"].includes(req.method)) {
        return res.status(409).json({ success: false, message: "Unassigned academic records are read-only." });
      }
    } catch (error) {
      return res.status(error.statusCode || 500).json({ success: false, message: error.message });
    }

    // Wrap downstream execution inside tenantContext AsyncLocalStorage
    tenantContext.run(
      {
        schoolId,
        user: req.user,
        schoolAccess: req.schoolAccess,
        academicScope,
        skipTenantFilter: decoded.role === "platform-super-admin",
      },
      () => {
        next();
      }
    );
  } catch (error) {
    console.error("JWT Verification Error:", error.message);
    return sendUnauthorized(res, "Not authorized, token invalid or expired");
  }
};
