import mongoose from 'mongoose';
import { checkFallback } from '../config/db.js';
import AuditLog from '../models/AuditLog.js';
import RGESAdmin from '../models/RGESAdmin.js';
import School from '../models/School.js';
import { buildOperationsEmailAndSubscriptionOverview } from '../services/platformSummaryService.js';
import { getSchoolDailyProviderUsage, readUsage } from '../services/platformUsageService.js';
import {
  isSchoolHeld,
  normalizeAiSettings,
  normalizeLocationSettings,
  platformModules,
} from '../services/schoolAccessService.js';
import {
  deleteCompleteSchool,
  getSchoolDeletionPreview,
  matchesDeleteConfirmation,
} from '../services/schoolDeletionService.js';
import { logActivity } from '../utils/activityLogger.js';
import { sendError, sendSuccess } from '../utils/responseUtil.js';

const accessModule = 'platform-school-access';
const allowedModules = new Set(platformModules.map(({ id }) => id));
const allowedPlans = new Set(['trial', 'standard', 'enterprise']);

function withDatabase(action) {
  return async (req, res) => {
    if (checkFallback()) return sendError(res, 'Platform operations require MongoDB.', 503);
    try {
      return await action(req, res);
    } catch (error) {
      console.error('Platform operations error.', error.name, error.code, error.message);
      return sendError(res, 'Unable to complete the platform operation.', 500);
    }
  };
}

function getAccess(school) {
  return {
    status: school.status?.toLowerCase() || 'active',
    disabledModules: school.disabledModules || [],
    holdReason: school.holdReason || '',
    subscriptionPlan: school.subscriptionPlan || 'standard',
    aiSettings: normalizeAiSettings(school.aiSettings),
    locationSettings: normalizeLocationSettings(school.locationSettings),
    revision: school.accessRevision || 0,
  };
}

async function runWithOptionalTransaction(work) {
  try {
    return await mongoose.connection.transaction(work);
  } catch (error) {
    if (error?.code === 20 || /transaction/i.test(error?.message || '')) {
      return await work(null);
    }
    throw error;
  }
}

function buildSchoolHistoryFilter(schoolOrId) {
  if (typeof schoolOrId === 'string') {
    const raw = schoolOrId.trim();
    const upper = raw.toUpperCase();
    return {
      module: accessModule,
      $or: [{ schoolId: upper }, { schoolId: raw }, { recordId: raw }],
    };
  }
  const sid = String(schoolOrId?.schoolId || schoolOrId?._id || '').trim();
  const idStr = String(schoolOrId?._id || '').trim();
  const schoolIds = [...new Set([sid.toUpperCase(), sid, idStr.toUpperCase(), idStr].filter(Boolean))];
  const orFilters = schoolIds.map((value) => ({ schoolId: value }));
  if (idStr) orFilters.push({ recordId: idStr });
  return { module: accessModule, $or: orFilters };
}

async function getAccessHistory(schoolOrId) {
  const entries = await AuditLog.find(buildSchoolHistoryFilter(schoolOrId))
    .sort({ timestamp: -1 })
    .limit(60)
    .select('userId details timestamp metadata')
    .lean();
  const actorIds = [...new Set(entries.map(({ userId }) => String(userId)).filter(mongoose.isValidObjectId))];
  const admins = await RGESAdmin.find({ _id: { $in: actorIds } }).select('name email role').lean();
  const byId = new Map(admins.map(({ _id, name, email, role }) => [String(_id), { name, email, role }]));
  return entries.map(({ _id, userId, details, timestamp, metadata }) => {
    const actor = byId.get(String(userId));
    return {
      _id,
      details,
      timestamp,
      metadata,
      actor: actor?.name || 'Platform administrator',
      actorEmail: actor?.email || '',
      actorRole: actor?.role || '',
    };
  });
}

export const getSchoolAccess = withDatabase(async (req, res) => {
  const school = await School.findById(req.params.id).lean();
  if (!school) return sendError(res, 'School not found.', 404);
  const sid = school.schoolId || school._id;
  const [history, todayAi, todayLocation] = await Promise.all([
    getAccessHistory(school),
    getSchoolDailyProviderUsage(sid, 'ai'),
    getSchoolDailyProviderUsage(sid, 'location'),
  ]);
  return sendSuccess(res, undefined, {
    access: getAccess(school),
    modules: platformModules,
    history,
    todayUsage: { ai: todayAi, location: todayLocation },
  });
});

function hasSameValues(a = [], b = []) {
  return a.length === b.length && a.every((item) => b.includes(item));
}

function sameSettings(prev, next) {
  return JSON.stringify(prev) === JSON.stringify(next);
}

export const updateSchoolAccess = withDatabase(async (req, res) => {
  const {
    status,
    disabledModules,
    aiSettings,
    locationSettings,
    subscriptionPlan,
    reason,
    revision,
  } = req.body || {};

  const changesStatus = status !== undefined;
  const changesModules = disabledModules !== undefined;
  const changesAi = aiSettings !== undefined;
  const changesLocation = locationSettings !== undefined;
  const changesPlan = subscriptionPlan !== undefined;

  if (!changesStatus && !changesModules && !changesAi && !changesLocation && !changesPlan) {
    return sendError(res, 'Choose at least one school setting to update.', 400);
  }
  if (
    (changesStatus && !['active', 'suspended'].includes(status)) ||
    (changesModules && (!Array.isArray(disabledModules) || disabledModules.some((id) => !allowedModules.has(id)))) ||
    (changesAi && (typeof aiSettings !== 'object' || aiSettings === null)) ||
    (changesLocation && (typeof locationSettings !== 'object' || locationSettings === null)) ||
    (changesPlan && !allowedPlans.has(subscriptionPlan)) ||
    (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 0))
  ) {
    return sendError(res, 'Choose a valid school status, plan, or module configuration.', 400);
  }
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 300) {
    return sendError(res, 'Enter a reason of 1 to 300 characters.', 400);
  }

  const cleanReason = reason.trim();
  const outcome = await runWithOptionalTransaction(async (session) => {
    const query = School.findById(req.params.id);
    if (session) query.session(session);
    const school = await query;
    if (!school) return { error: 'School not found.', code: 404 };

    const previous = getAccess(school);
    if (revision !== undefined && revision !== previous.revision) {
      return { error: 'School access changed. Refresh before saving again.', code: 409 };
    }

    const nextModules = changesModules ? new Set(disabledModules) : new Set(previous.disabledModules);
    const orderedDisabled = platformModules.map(({ id }) => id).filter((id) => nextModules.has(id));
    const disabled = changesModules ? orderedDisabled.filter((id) => !previous.disabledModules.includes(id)) : [];
    const enabled = changesModules ? previous.disabledModules.filter((id) => !nextModules.has(id)) : [];

    const nextAi = changesAi ? normalizeAiSettings(aiSettings) : previous.aiSettings;
    const nextLocation = changesLocation ? normalizeLocationSettings(locationSettings) : previous.locationSettings;
    const nextPlan = changesPlan ? subscriptionPlan : previous.subscriptionPlan;

    const statusChanged = changesStatus && previous.status !== status;
    const modulesChanged = changesModules && !hasSameValues(orderedDisabled, previous.disabledModules);
    const aiChanged = changesAi && !sameSettings(previous.aiSettings, nextAi);
    const locationChanged = changesLocation && !sameSettings(previous.locationSettings, nextLocation);
    const planChanged = changesPlan && nextPlan !== previous.subscriptionPlan;

    if (!statusChanged && !modulesChanged && !aiChanged && !locationChanged && !planChanged) {
      return { school };
    }

    if (statusChanged) {
      school.status = status;
      school.holdReason = status === 'suspended' ? cleanReason : '';
    }
    if (modulesChanged) school.disabledModules = orderedDisabled;
    if (aiChanged) school.aiSettings = nextAi;
    if (locationChanged) school.locationSettings = nextLocation;
    if (planChanged) school.subscriptionPlan = nextPlan;
    school.accessRevision = previous.revision + 1;

    await school.save({ session: session || undefined, validateModifiedOnly: true });

    const labels = [];
    if (statusChanged) labels.push(status === 'suspended' ? 'School placed on hold' : 'School access restored');
    if (modulesChanged) labels.push('Module access updated');
    if (aiChanged) labels.push('AI policy updated');
    if (locationChanged) labels.push('Location access updated');
    if (planChanged) labels.push(`Plan changed to ${nextPlan}`);

    await logActivity({
      schoolId: school.schoolId || school._id,
      userId: req.user._id,
      action: 'UPDATE',
      module: accessModule,
      recordId: school._id,
      ipAddress: req.ip,
      details: labels.join(' · '),
      metadata: {
        reason: cleanReason,
        revision: school.accessRevision,
        disabled,
        enabled,
        ...(statusChanged && { statusChange: { from: previous.status, to: status } }),
        ...(planChanged && {
          subscriptionPlan: nextPlan,
          planChange: { from: previous.subscriptionPlan, to: nextPlan },
        }),
        ...(aiChanged && {
          aiSettings: nextAi,
          aiChange: { from: previous.aiSettings, to: nextAi },
        }),
        ...(locationChanged && {
          locationSettings: nextLocation,
          locationChange: { from: previous.locationSettings, to: nextLocation },
        }),
      },
    }, session ? { session } : {});

    return { school };
  });

  if (outcome.error) return sendError(res, outcome.error, outcome.code);
  const sid = outcome.school.schoolId || outcome.school._id;
  const [history, todayAi, todayLocation] = await Promise.all([
    getAccessHistory(outcome.school),
    getSchoolDailyProviderUsage(sid, 'ai'),
    getSchoolDailyProviderUsage(sid, 'location'),
  ]);
  return sendSuccess(res, 'School access saved.', {
    access: getAccess(outcome.school),
    history,
    todayUsage: { ai: todayAi, location: todayLocation },
  }, 200, { school: outcome.school });
});

export const getOperationsUsage = withDatabase(async (req, res) => {
  const { days = '7', outcome = 'all', endpoint, method, search, schoolId: querySchoolId } = req.query;
  if (
    !['1', '7', '30'].includes(days) ||
    !['all', 'errors', 'server', 'blocked'].includes(outcome) ||
    (endpoint !== undefined && (typeof endpoint !== 'string' || endpoint.length > 250)) ||
    (method !== undefined && !['ALL', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(method)) ||
    (search !== undefined && (typeof search !== 'string' || search.length > 100))
  ) {
    return sendError(res, 'Choose a supported date range and request filter.', 400);
  }

  const rawSchools = await School.find(req.params.id ? { _id: req.params.id } : {})
    .select(
      'schoolId schoolName schoolCode status subscriptionPlan disabledModules aiSettings locationSettings accountBilling +emailPolicy +emailMeter'
    )
    .sort({ schoolName: 1 })
    .lean();
  if (req.params.id && !rawSchools.length) return sendError(res, 'School not found.', 404);

  let scopedSchoolId = req.params.id ? rawSchools[0].schoolId || rawSchools[0]._id : undefined;
  if (!scopedSchoolId && querySchoolId) {
    const matched = rawSchools.find((s) => s._id === querySchoolId || s.schoolId === querySchoolId);
    scopedSchoolId = matched ? matched.schoolId || matched._id : String(querySchoolId);
  }

  const scopedSchools = scopedSchoolId
    ? rawSchools.filter((s) => (s.schoolId || s._id) === scopedSchoolId)
    : rawSchools;

  const [usage, { emailOverview, subscriptionOverview }] = await Promise.all([
    readUsage({
      days: Number(days),
      schoolId: scopedSchoolId,
      outcome,
      endpoint,
      method,
      search,
    }),
    buildOperationsEmailAndSubscriptionOverview(scopedSchools, { days: Number(days) }),
  ]);

  const schools = rawSchools.map(({ emailPolicy: _ep, emailMeter: _em, ...rest }) => rest);

  return sendSuccess(res, undefined, {
    ...usage,
    emailOverview,
    subscriptionOverview,
    registry: schools,
    counts: {
      total: schools.length,
      held: schools.filter(isSchoolHeld).length,
      active: schools.filter((school) => school.status?.toLowerCase() === 'active').length,
      provisioning: schools.filter((school) => school.status?.toLowerCase() === 'provisioning').length,
    },
  });
});

export const previewSchoolDeletion = withDatabase(async (req, res) => {
  const school = await School.findById(req.params.id).lean();
  if (!school) return sendError(res, 'School not found.', 404);
  const preview = await getSchoolDeletionPreview(school);
  return sendSuccess(res, undefined, preview);
});

export const deleteSchoolCompletely = withDatabase(async (req, res) => {
  const school = await School.findById(req.params.id).lean();
  if (!school) return sendError(res, 'School not found.', 404);

  const confirmation = req.body?.confirmation ?? req.get('x-delete-confirmation');
  const reason = req.body?.reason ?? req.get('x-delete-reason');

  if (!matchesDeleteConfirmation(school, confirmation)) {
    return sendError(
      res,
      `Type the school code (${school.schoolCode}) or exact school name to confirm permanent deletion.`,
      400
    );
  }
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 300) {
    return sendError(res, 'Enter an audit reason of 1 to 300 characters.', 400);
  }

  const summary = await deleteCompleteSchool({
    school,
    reason: reason.trim(),
    actor: req.user,
    ipAddress: req.ip,
  });

  return sendSuccess(
    res,
    `Permanently deleted ${summary.deletedSchoolName} and ${summary.totalDeletedRecords} records.`,
    summary
  );
});
