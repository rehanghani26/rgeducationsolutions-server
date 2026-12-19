import School from '../../models/School.js';
import Setting from '../../models/Setting.js';
import { checkFallback } from '../../config/db.js';
import { FallbackDb } from '../dbFallback.js';
import tenantContext from '../../utils/tenantContext.js';
import { isValidObjectId } from '../../utils/commonUtil.js';

/**
 * Loads tenant notification settings, school display name, and branding logo.
 */
export async function getTenantNotificationSettings(schoolId) {
  const cleanSchool = String(schoolId || tenantContext.getSchoolId() || '')
    .trim()
    .toUpperCase();

  let settings = null;
  let school = null;

  if (checkFallback()) {
    settings = FallbackDb.getSettings() || {};
    if (cleanSchool) school = FallbackDb.findOne('schools', { schoolId: cleanSchool });
  } else {
    const filter = cleanSchool ? { schoolId: cleanSchool } : {};
    [settings, school] = await Promise.all([
      Setting.findOne(filter).select('+emailConfiguration').setOptions({ skipTenantFilter: true }).lean(),
      cleanSchool
        ? School.findOne({ $or: [{ schoolId: cleanSchool }, ...(isValidObjectId(cleanSchool) ? [{ _id: cleanSchool }] : [])] })
            .lean()
            .catch(() => null)
        : null,
    ]);
  }

  const fallbackConfigRow =
    cleanSchool && checkFallback()
      ? FallbackDb.findOne('emailConfigurations', { schoolId: cleanSchool })
      : null;

  return {
    schoolId: cleanSchool || settings?.schoolId || 'GLOBAL',
    schoolName: school?.schoolName || settings?.schoolName || 'RGES',
    schoolLogo:
      school?.schoolLogo ||
      settings?.schoolLogo ||
      settings?.companyLogo ||
      settings?.schoolLogoPublicId ||
      '',
    schoolMotto: school?.schoolMotto || settings?.schoolMotto || '',
    contactEmail: school?.contactEmail || settings?.contactEmail || '',
    schoolPhone: school?.schoolPhone || settings?.schoolPhone || '',
    websiteUrl: settings?.websiteUrl || '',
    enableInAppNotifications: settings?.enableInAppNotifications ?? true,
    enableEmailAlerts: fallbackConfigRow?.emailEnabled ?? settings?.enableEmailAlerts ?? true,
    emailConfiguration: checkFallback() ? fallbackConfigRow?.configuration : settings?.emailConfiguration,
    enableSmsAlerts: settings?.enableSmsAlerts ?? false,
    enablePushNotifications: settings?.enablePushNotifications ?? true,
    enableBrowserPush: settings?.enableBrowserPush ?? true,
    notifyParentOnAbsence: settings?.notifyParentOnAbsence ?? true,
    notifyParentOnLeaveReview: settings?.notifyParentOnLeaveReview ?? true,
    snsPlatformApplicationArn:
      settings?.snsPlatformApplicationArn ||
      process.env.AWS_SNS_PLATFORM_APPLICATION_ARN ||
      '',
    snsPlatformApplicationArnIos:
      settings?.snsPlatformApplicationArnIos ||
      process.env.AWS_SNS_PLATFORM_APPLICATION_ARN_IOS ||
      '',
    snsSmsSenderId:
      settings?.snsSmsSenderId || process.env.AWS_SNS_SMS_SENDER_ID || 'RGES',
    snsSmsType: settings?.snsSmsType || 'Transactional',
    notificationModuleSettings: settings?.notificationModuleSettings || {},
  };
}
