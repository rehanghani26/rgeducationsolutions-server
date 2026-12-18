import { checkFallback } from '../config/db.js';
import Notice from '../models/Notice.js';
import { FallbackDb } from './dbFallback.js';
import { reconcileDueNoticesForSchool } from './noticeService.js';
import { isSchedulerDatabaseUnavailable, runSchoolScheduledJob } from './schedulerSettingsService.js';

/**
 * Discovers all schools with due scheduled or expiring notices and transitions them cleanly.
 */
export async function runNoticeSchedulerTick({ now = new Date() } = {}) {
  if (isSchedulerDatabaseUnavailable()) return;

  try {
    const schoolIds = new Set();

    if (checkFallback()) {
      const notices = FallbackDb.find('notices') || [];
      for (const n of notices) {
        if (n.status === 'scheduled' && n.publishAt && new Date(n.publishAt) <= now) {
          schoolIds.add(String(n.schoolId || 'IQRA_P01001').trim().toUpperCase());
        } else if (
          (n.status === 'published' || !n.status) &&
          n.active !== false &&
          n.expiresAt &&
          new Date(n.expiresAt) <= now
        ) {
          schoolIds.add(String(n.schoolId || 'IQRA_P01001').trim().toUpperCase());
        }
      }
    } else {
      const due = await Notice.distinct('schoolId', {
        $or: [
          { status: 'scheduled', publishAt: { $lte: now } },
          { status: 'published', expiresAt: { $ne: null, $lte: now } },
        ],
      });

      for (const schoolId of due) {
        if (schoolId) {
          schoolIds.add(String(schoolId).trim().toUpperCase());
        }
      }
    }
    // Find only schools that have notices ready to publish or expire.

    for (const schoolId of schoolIds) {
      await runSchoolScheduledJob(schoolId, 'notice', now, () =>
        reconcileDueNoticesForSchool(schoolId, { now })
      );
    }
    // Each school's due notices are processed according to its own scheduler settings.
  } catch (err) {
    console.error('Notice scheduler tick error:', err.message);
  }
}
