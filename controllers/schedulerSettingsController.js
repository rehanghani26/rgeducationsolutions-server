import { readSchedulerSettings, saveSchedulerSettings } from '../services/schedulerSettingsService.js';
import { sendSuccess } from '../utils/responseUtil.js';

export async function getSchedulerSettings(req, res) {
  const settings = await readSchedulerSettings(req.user.schoolId);
  return sendSuccess(res, 'Scheduler settings loaded.', settings);
}
// Read the authenticated school's schedule settings.

export async function updateSchedulerSettings(req, res) {
  const settings = await saveSchedulerSettings(req.user.schoolId, req.body);
  return sendSuccess(res, 'Scheduler settings saved.', settings);
}
// Save the authenticated school's changes. The next scheduler check uses these settings.
