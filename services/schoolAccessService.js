import { checkFallback } from '../config/db.js';
import School from '../models/School.js';
import { ALL_SYSTEM_MODULES } from '../config/defaultRolePermissions.js';
import { FallbackDb } from './dbFallback.js';

export const platformModules = ALL_SYSTEM_MODULES;
export const AI_PROVIDERS = ['auto', 'groq', 'nvidia', 'gemini'];
export const isSchoolHeld = (school) => school?.status?.toLowerCase() === 'suspended';
export const isSchoolModuleEnabled = (school, module) => !school?.disabledModules?.includes(module);
export const isSchoolLocationEnabled = (school) => school?.locationSettings?.enabled !== false;

export function normalizeAiSettings(settings = {}) {
  const provider = AI_PROVIDERS.includes(settings?.provider) ? settings.provider : 'auto';
  const reqLimit = Number(settings?.dailyRequestLimit);
  const tokLimit = Number(settings?.dailyTokenLimit);
  return {
    provider,
    dailyRequestLimit: Number.isFinite(reqLimit) && reqLimit > 0 ? Math.floor(reqLimit) : null,
    dailyTokenLimit: Number.isFinite(tokLimit) && tokLimit > 0 ? Math.floor(tokLimit) : null,
  };
}

export function normalizeLocationSettings(settings = {}) {
  const reqLimit = Number(settings?.dailyRequestLimit);
  return {
    enabled: settings?.enabled !== false,
    dailyRequestLimit: Number.isFinite(reqLimit) && reqLimit > 0 ? Math.floor(reqLimit) : null,
  };
}

export async function findSchoolAccess(identifier) {
  if (typeof identifier !== 'string' || !identifier.trim()) return null;
  const key = identifier.trim().toUpperCase();
  if (checkFallback()) {
    return FallbackDb.find('schools').find((school) => matchesSchool(school, key)) || null;
  }
  return School.findOne({
    $or: [{ _id: key }, { schoolId: key }, { schoolCode: key }, { collectionName: key.toLowerCase() }],
  })
    .select('schoolId schoolName schoolCode collectionName address status subscriptionPlan accountBilling schoolLogo schoolMotto disabledModules holdReason accessRevision aiSettings locationSettings')
    .lean();
}

export function matchesSchool(school, identifier) {
  const key = String(identifier || '').trim().toUpperCase();
  return Boolean(key && [school?._id, school?.schoolId, school?.schoolCode, school?.collectionName]
    .some((value) => String(value || '').toUpperCase() === key));
}

export function sendSchoolHold(res, school, extra = {}) {
  if (res?.req) res.req.usageBlockedReason = 'school_hold';
  return res.status(403).json({
    success: false,
    status: 'suspended',
    schoolStatus: 'suspended',
    schoolId: school.schoolId || school._id,
    schoolName: school.schoolName,
    holdReason: school.holdReason || '',
    message: `Access to '${school.schoolName}' has been suspended. Please contact RGES Support.`,
    ...extra,
  });
}
