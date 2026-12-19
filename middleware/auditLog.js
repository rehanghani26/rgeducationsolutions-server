// 7. Utilities
import { logActivity } from "../utils/activityLogger.js";
import tenantContext from "../utils/tenantContext.js";

// File: auditLog.js
// Automatic audit logging middleware for authenticated API requests.

const SENSITIVE_KEYS = ["password", "confirmPassword", "refreshToken", "token"];

// Removes sensitive authentication fields before storing request payload in audit logs.
const sanitizeBody = (body = {}) => {
  const clean = { ...body };
  SENSITIVE_KEYS.forEach((key) => delete clean[key]);
  return clean;
};

// Maps HTTP methods to human-readable audit actions.
const methodToAction = (method) => {
  const map = {
    GET: "READ",
    POST: "CREATE",
    PUT: "UPDATE",
    PATCH: "UPDATE",
    DELETE: "DELETE",
  };
  return map[method] || "READ";
};

// Extracts the target module name from the request path.
const extractModule = (path = "") => {
  const match = path.match(/\/api\/v1\/([^/?]+)/);
  return match ? match[1] : "system";
};

// Middleware that intercepts response completion and logs user activity.
export const auditMiddleware = (req, res, next) => {
  if (/^\/admin\/(?:operations\/|schools\/[^/]+\/(?:access|status|usage|subscriptions)(?:\/|$))/.test(req.path)) return next();
  const start = Date.now();
  const originalJson = res.json.bind(res);

  res.json = (body) => {
    if (req.user && !req.path.includes("/auth/login")) {
      const action = req.path.includes("/auth/logout")
        ? "LOGOUT"
        : methodToAction(req.method);

      logActivity({
        schoolId: req.tenant?.schoolId || req.schoolId || req.user?.schoolId || tenantContext.getSchoolId(),
        userId: req.user._id || req.user.id,
        action,
        module: extractModule(req.originalUrl || req.path),
        recordId: req.params?.id,
        details: `${req.method} ${req.originalUrl || req.path}`,
        ipAddress: req.ip || req.headers["x-forwarded-for"],
        userAgent: req.headers["user-agent"],
        metadata: {
          statusCode: res.statusCode,
          durationMs: Date.now() - start,
          body: !/^\/api\/v1\/(?:ai|subscriptions|finance\/payment-requests)(?:\/|$)/.test(req.originalUrl) &&
            ["POST", "PUT", "PATCH"].includes(req.method)
            ? sanitizeBody(req.body)
            : undefined,
        },
      });
    }
    return originalJson(body);
  };

  next();
};
