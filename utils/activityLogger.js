// 3. Configuration
import { checkFallback } from "../config/db.js";

// 4. Models
import AuditLog from "../models/AuditLog.js";

// 6. Services
import { FallbackDb } from "../services/dbFallback.js";

// 7. Context
import tenantContext from "./tenantContext.js";

// File: activityLogger.js
// Centralized activity and audit logging helper for database and fallback modes.

// Logs a system or user activity to MongoDB or FallbackDb.
export const logActivity = async ({
  schoolId,
  userId,
  action,
  module,
  recordId,
  details,
  ipAddress,
  userAgent,
  metadata,
}, { session } = {}) => {
  const activeTenant = tenantContext.getSchoolId();
  const resolvedSchoolId =
    (schoolId && schoolId !== 'GLOBAL')
      ? schoolId
      : (activeTenant || schoolId || 'GLOBAL');

  const entry = {
    schoolId: resolvedSchoolId,
    userId: userId || null,
    action,
    module,
    recordId: recordId ? String(recordId) : undefined,
    details,
    ipAddress,
    userAgent,
    metadata,
    timestamp: new Date(),
  };

  if (session) {
    await new AuditLog(entry).save({ session });
    return;
  }

  try {
    if (checkFallback()) {
      FallbackDb.create("auditLogs", entry);
    } else {
      await AuditLog.create(entry);
    }
  } catch (err) {
    console.error("Activity log error:", err.message);
  }
};

// Retrieves activity logs for a specific record.
export const getRecordActivity = async (module, recordId, limit = 50) => {
  if (checkFallback()) {
    return FallbackDb.find("auditLogs")
      .filter(
        (log) => log.module === module && log.recordId === String(recordId)
      )
      .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
      .slice(0, limit);
  }
  return AuditLog.find({ module, recordId: String(recordId) })
    .populate("userId", "name email role")
    .sort({ timestamp: -1 })
    .limit(limit);
};
