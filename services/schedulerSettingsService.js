import { checkFallback } from '../config/db.js';
import Setting from '../models/Setting.js';
import { FallbackDb } from './dbFallback.js';
import { findSchoolAccess, isSchoolModuleEnabled } from './schoolAccessService.js';
import tenantContext from '../utils/tenantContext.js';
import { procurementError } from '../utils/procurementValues.js';

export const schedulerDefaults = {
  enabled: true,
  notice: { enabled: true, intervalMinutes: 0.5 },
  fees: { enabled: true, intervalMinutes: 360 },
  rollover: { enabled: true, intervalMinutes: 1 },
  birthday: { enabled: true, intervalMinutes: 60 },
};
// Change the default intervals here. Existing schools can override them in Settings.

const jobModules = {
  notice: 'notifications',
  fees: 'fees',
  rollover: 'sessions',
  birthday: 'notifications',
};
const lastRuns = new Map();
const failureCooldowns = new Map();
const runningJobs = new Set();
// Keep track of when each school's job last ran and prevent overlapping runs.

export function isSchedulerDatabaseUnavailable() {
  return checkFallback() && Boolean(process.env.MONGODB_URI?.trim());
}
// Wait for MongoDB to reconnect if it is configured but temporarily unavailable.

export async function readSchedulerSettings(schoolId) {
  if (isSchedulerDatabaseUnavailable()) throw procurementError('School database is unavailable.', 503);
  const saved = checkFallback()
    ? FallbackDb.find('schedulerSettings').find((row) => row.schoolId === schoolId)?.settings
    : (await Setting.findOne({ schoolId }).setOptions({ skipTenantFilter: true }).select('schedulerSettings').lean())?.schedulerSettings;

  return {
    enabled: saved?.enabled ?? schedulerDefaults.enabled,
    notice: { ...schedulerDefaults.notice, ...saved?.notice },
    fees: { ...schedulerDefaults.fees, ...saved?.fees },
    rollover: { ...schedulerDefaults.rollover, ...saved?.rollover },
    birthday: { ...schedulerDefaults.birthday, ...saved?.birthday },
  };
}
// Load only this school's settings and use defaults for older school records.

export async function saveSchedulerSettings(schoolId, input) {
  if (isSchedulerDatabaseUnavailable()) throw procurementError('School database is unavailable.', 503);
  if (typeof input?.enabled !== 'boolean') throw procurementError('Choose whether the scheduler is enabled.');

  const settings = { enabled: input.enabled };
  for (const job of Object.keys(jobModules)) {
    const rawJob = input[job] === undefined && job === 'birthday' ? schedulerDefaults.birthday : input[job];
    const enabled = rawJob?.enabled;
    const intervalMinutes = rawJob?.intervalMinutes;
    if (typeof enabled !== 'boolean' || typeof intervalMinutes !== 'number' ||
        !Number.isSafeInteger(intervalMinutes * 2) || intervalMinutes < 0.5) {
      throw procurementError('Choose an on/off setting and an interval in 0.5-minute steps for each job.');
    }
    settings[job] = { enabled, intervalMinutes };
  }
  // Validate all settings before saving so an invalid interval cannot start a job.

  const unsetState = {};
  for (const job of Object.keys(jobModules)) {
    if (!settings.enabled || !settings[job].enabled) {
      lastRuns.delete(`${schoolId}:${job}`);
      failureCooldowns.delete(`${schoolId}:${job}`);
      unsetState[`schedulerState.${job}`] = 1;
    }
  }
  // Forget paused jobs so they resume immediately when enabled again.

  if (checkFallback()) {
    await FallbackDb.transaction(['schedulerSettings'], (draft) => {
      draft.schedulerSettings = draft.schedulerSettings.filter((row) => row.schoolId !== schoolId);
      draft.schedulerSettings.push({ schoolId, settings });
    });
  } else {
    const updateOps = { $set: { schedulerSettings: settings } };
    if (Object.keys(unsetState).length > 0) updateOps.$unset = unsetState;
    await Setting.updateOne({ schoolId }, updateOps, { upsert: true }).setOptions({ skipTenantFilter: true });
  }
  // Save the settings permanently for this school in MongoDB or the local database.

  return settings;
}

export async function runSchoolScheduledJob(schoolId, job, now, work) {
  const key = `${schoolId}:${job}`;
  if (runningJobs.has(key)) return;
  runningJobs.add(key);

  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const fallback = checkFallback();
  let intervalMs = (schedulerDefaults[job]?.intervalMinutes || 1) * 60_000;
  let mongoClaimed = false;

  try {
    const school = await findSchoolAccess(schoolId);
    if (!school && !fallback) return;
    if (school && (String(school.status || 'active').toLowerCase() !== 'active' || !isSchoolModuleEnabled(school, jobModules[job]))) return;
    // Skip schools held by the platform and modules that have been disabled.

    const settings = await readSchedulerSettings(schoolId);
    const config = settings[job];
    if (!settings.enabled || !config.enabled) {
      lastRuns.delete(key);
      failureCooldowns.delete(key);
      if (!fallback) {
        await Setting.updateOne({ schoolId }, { $unset: { [`schedulerState.${job}`]: 1 } })
          .setOptions({ skipTenantFilter: true })
          .catch(() => {});
      }
      return;
    }
    // A paused job can start again on the next check after it is enabled.

    intervalMs = config.intervalMinutes * 60_000;

    if (fallback) {
      if (lastRuns.has(key) && nowMs - lastRuns.get(key) < intervalMs) return;
      const cooldownUntil = failureCooldowns.get(key);
      if (cooldownUntil && nowMs < cooldownUntil) return;
    } else {
      const leaseMs = Math.max(60_000, Math.min(intervalMs, 5 * 60_000));
      const minAllowedLastRun = nowMs - intervalMs;
      const claimFilter = {
        schoolId,
        $and: [
          { $or: [{ [`schedulerState.${job}.lastRunAt`]: null }, { [`schedulerState.${job}.lastRunAt`]: { $lte: minAllowedLastRun } }] },
          { $or: [{ [`schedulerState.${job}.lockedUntil`]: null }, { [`schedulerState.${job}.lockedUntil`]: { $lte: nowMs } }] },
          { $or: [{ [`schedulerState.${job}.cooldownUntil`]: null }, { [`schedulerState.${job}.cooldownUntil`]: { $lte: nowMs } }] },
        ],
      };
      await Setting.updateOne({ schoolId }, { $setOnInsert: { schoolId } }, { upsert: true }).setOptions({ skipTenantFilter: true });
      const claimed = await Setting.findOneAndUpdate(
        claimFilter,
        { $set: { [`schedulerState.${job}.lockedUntil`]: nowMs + leaseMs } },
        { new: true }
      ).setOptions({ skipTenantFilter: true }).select('schedulerState').lean();
      if (!claimed) return;
      mongoClaimed = true;
    }
    // Run only after the school's configured interval has passed and no other server instance owns the lease.

    await tenantContext.run({ schoolId }, work);

    if (fallback) {
      lastRuns.set(key, nowMs);
      failureCooldowns.delete(key);
    } else {
      await Setting.updateOne(
        { schoolId },
        {
          $set: {
            [`schedulerState.${job}`]: {
              lastRunAt: nowMs,
              lockedUntil: 0,
              cooldownUntil: 0,
              lastError: '',
            },
          },
        }
      ).setOptions({ skipTenantFilter: true });
    }
    // Record successful runs across restarts and server instances.
  } catch (error) {
    console.error(`Scheduler ${job} for ${schoolId}:`, error.message);
    const retryBackoffMs = Math.max(5 * 60_000, Math.min(intervalMs, 60 * 60_000));
    if (fallback) {
      failureCooldowns.set(key, nowMs + retryBackoffMs);
    } else if (mongoClaimed) {
      await Setting.updateOne(
        { schoolId },
        {
          $set: {
            [`schedulerState.${job}.lockedUntil`]: 0,
            [`schedulerState.${job}.cooldownUntil`]: nowMs + retryBackoffMs,
            [`schedulerState.${job}.lastError`]: String(error?.message || 'Scheduler error').slice(0, 180),
          },
        }
      ).setOptions({ skipTenantFilter: true }).catch(() => {});
    }
  } finally {
    runningJobs.delete(key);
    // Always release the local running flag, even when the job fails.
  }
}
