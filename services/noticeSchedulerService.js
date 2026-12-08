import { checkFallback } from '../config/db.js';
import Notice from '../models/Notice.js';
import tenantContext from '../utils/tenantContext.js';
import { FallbackDb } from './dbFallback.js';
import { reconcileDueNoticesForSchool } from './noticeService.js';

const mongoUnavailable = () =>
  checkFallback() && Boolean(process.env.MONGODB_URI?.trim());

/**
 * Discovers all schools with due scheduled or expiring notices and transitions them cleanly.
 */
export async function runNoticeSchedulerTick({ now = new Date() } = {}) {
  if (mongoUnavailable()) return;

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
      const due = await Notice.find({
        $or: [
          { status: 'scheduled', publishAt: { $lte: now } },
          { status: 'published', expiresAt: { $ne: null, $lte: now } },
        ],
      })
        .setOptions({ skipTenantFilter: true })
        .select('schoolId')
        .lean()
        .catch(() => []);

      for (const row of due) {
        if (row?.schoolId) {
          schoolIds.add(String(row.schoolId).trim().toUpperCase());
        }
      }
    }

    for (const schoolId of schoolIds) {
      await tenantContext
        .run({ schoolId }, async () => {
          await reconcileDueNoticesForSchool(schoolId, { now });
        })
        .catch((err) => {
          console.error(`Notice scheduler error for ${schoolId}:`, err.message);
        });
    }
  } catch (err) {
    console.error('Notice scheduler tick error:', err.message);
  }
}

export function startNoticeSchedulerJob() {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runNoticeSchedulerTick();
    } finally {
      running = false;
    }
  };

  const timer = setInterval(tick, 30_000);
  timer.unref();
  setTimeout(tick, 5000).unref();
  return timer;
}
