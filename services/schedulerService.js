import { runNoticeSchedulerTick } from './noticeSchedulerService.js';
import { runFeeSchedulerTick } from './feeSchedulerService.js';
import { runAcademicRolloverTick } from './sessionRolloverService.js';
import { runBirthdaySchedulerTick } from './birthdaySchedulerService.js';

const checkIntervalMs = 30_000;
// Check every 30 seconds. Individual school intervals are in schedulerSettingsService.js.

let timer;
const running = new Set();

async function runJob(job) {
  if (running.has(job)) return;
  running.add(job);
  try {
    await job();
  } catch (error) {
    console.error('Scheduler:', error.message);
  } finally {
    running.delete(job);
  }
}
// Wait for each job to finish before starting another run of the same job.

export function isSchedulerDisabled() {
  const disableFlag = String(process.env.DISABLE_SCHEDULER || '').trim().toLowerCase();
  const enableFlag = String(process.env.ENABLE_SCHEDULER || '').trim().toLowerCase();
  return disableFlag === 'true' || disableFlag === '1' || enableFlag === 'false' || enableFlag === '0';
}

export function startScheduler() {
  if (isSchedulerDisabled()) {
    console.log('Scheduler disabled via environment configuration.');
    return null;
  }
  if (timer) return timer;

  const jobs = [
    runNoticeSchedulerTick,
    runFeeSchedulerTick,
    runAcademicRolloverTick,
    runBirthdaySchedulerTick,
  ];
  const tick = () => {
    for (const job of jobs) {
      void runJob(job);
    }
  };
  // Start each job independently. A slow job cannot block the other jobs.

  timer = setInterval(tick, checkIntervalMs);
  timer.unref();
  tick();
  return timer;
}
// Start one common scheduler when the server starts.

export function stopScheduler() {
  clearInterval(timer);
  timer = undefined;
}
// Stop future scheduler checks on this server. Work already started is allowed to finish.
