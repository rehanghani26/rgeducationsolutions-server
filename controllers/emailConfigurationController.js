import { checkFallback } from '../config/db.js';
import School from '../models/School.js';
import SchoolEmail from '../models/SchoolEmail.js';
import Setting from '../models/Setting.js';
import { FallbackDb } from '../services/dbFallback.js';
import { emailPeriods, emailSchoolFields, schoolEmailState } from '../services/schoolEmailService.js';
import {
  buildDefaultEditableHtml,
  cleanSmtpHost,
  getMissingEmailEnvKeys,
  isEmailConfigured,
  prepareNotificationEmail,
  sendEmail,
} from '../services/emailService.js';
import { resolveEmailLogo } from '../services/emailLogoService.js';
import { getSchoolEmailMonitoringReport } from '../services/emailMonitoringService.js';
import { isVerifiedSchoolEmail } from '../services/emailVerificationService.js';
import { getTenantNotificationSettings } from '../services/notificationService.js';
import {
  emailEvents,
  emailTokens,
  getEmailConfiguration,
  htmlTemplateTokens,
  invalidEmailConfiguration,
  validateEmailConfiguration,
} from '../services/notifications/emailConfiguration.js';
import { isValidEmail } from '../utils/commonUtil.js';
import {
  schoolDirectory,
  prepareMailing,
  mailingBatch,
} from '../services/notifications/schoolMailing.js';
import {
  EMAIL_LAYOUTS,
  emailTypes,
  activeEmailTemplate,
  typeForEvent,
} from '../services/notifications/emailTypes.js';
import { sendError, sendSuccess } from '../utils/responseUtil.js';

function schoolIdFrom(req) {
  const schoolId = String(req.user?.schoolId || '')
    .trim()
    .toUpperCase();
  if (!schoolId) throw invalidEmailConfiguration('School context is required.');
  return schoolId;
}

const versionConflict = () =>
  invalidEmailConfiguration('Another user saved these settings. Reload before editing again.', 409);

function mailAction(handle) {
  return async (req, res) => {
    try {
      return sendSuccess(
        res,
        undefined,
        await handle(req, schoolIdFrom(req), String(req.user._id || req.user.id))
      );
    } catch (error) {
      return respondToError(res, error, 'Unable to process the school mailing.');
    }
  };
}
export const listMailRecipients = mailAction((req, sid) => schoolDirectory(sid, req.query.type));
export const reviewSchoolMail = mailAction((req, sid, owner) =>
  prepareMailing(sid, owner, req.body, req.user)
);
export const sendSchoolMailBatch = mailAction((req, sid, owner) =>
  mailingBatch(sid, owner, req.params.id, req.body?.offset)
);
export const readSchoolEmailMonitoring = mailAction((req, sid) =>
  getSchoolEmailMonitoringReport(sid, req.query)
);

function respondToError(res, error, fallback) {
  return sendError(res, error.statusCode ? error.message : fallback, error.statusCode || 500);
}

export async function readEmailSettings(req, res) {
  try {
    const sid = schoolIdFrom(req);
    const settings = await getTenantNotificationSettings(sid);
    const missingEnv = getMissingEmailEnvKeys();
    const logoInfo = await resolveEmailLogo({
      schoolLogo: settings.schoolLogo,
      forPreview: true,
    });
    const periods = emailPeriods();
    let schoolDoc = null;
    let lifetimeAccepted = null;
    if (checkFallback()) {
      schoolDoc = FallbackDb.findOne('schools', { schoolId: sid });
      if (schoolDoc?.emailMeter?.overall == null) {
        lifetimeAccepted = (FallbackDb.find('schoolEmails') || [])
          .filter((row) => String(row.schoolId || '').toUpperCase() === sid)
          .reduce((sum, row) => sum + Number(row.acceptedCount || 0), 0);
      }
    } else {
      schoolDoc = await School.findOne({ schoolId: sid }).select(emailSchoolFields).lean();
      if (schoolDoc?.emailMeter?.overall == null) {
        const [agg] = await SchoolEmail.aggregate([
          { $match: { schoolId: sid } },
          { $group: { _id: null, accepted: { $sum: '$acceptedCount' } } },
        ]);
        lifetimeAccepted = agg?.accepted || 0;
      }
    }
    const state = schoolEmailState(schoolDoc || {}, periods);
    const overallUsed =
      schoolDoc?.emailMeter?.overall != null ? state.overall : Number(lifetimeAccepted || 0);

    return sendSuccess(res, undefined, {
      configuration: getEmailConfiguration(settings.emailConfiguration),
      events: emailEvents,
      tokens: emailTokens,
      htmlTokens: htmlTemplateTokens,
      types: emailTypes,
      layouts: EMAIL_LAYOUTS,
      current: Object.fromEntries(
        emailTypes.map((type) => [
          type.id,
          activeEmailTemplate(settings.emailConfiguration, type.id),
        ])
      ),
      schoolName: settings.schoolName,
      schoolMotto: settings.schoolMotto || '',
      hasSchoolLogo: logoInfo.hasLogo,
      schoolLogoUrl: logoInfo.src,
      sender: process.env.EMAIL_FROM || '',
      ready: missingEnv.length === 0,
      missingEnv,
      emailEnabled: settings.enableEmailAlerts,
      platformPolicy: { ...state.policy, held: state.held },
      quota: {
        daily: state.daily,
        monthly: state.monthly,
        overall: overallUsed,
      },
    });
  } catch (error) {
    return respondToError(res, error, 'Unable to load email settings.');
  }
}

export async function toggleEmailAccess(req, res) {
  try {
    const sid = schoolIdFrom(req);
    const { emailEnabled, moduleId, enabled } = req.body || {};
    if (emailEnabled === undefined && moduleId === undefined) {
      throw invalidEmailConfiguration('Specify email access or a module toggle to update.');
    }
    if (emailEnabled !== undefined && typeof emailEnabled !== 'boolean') {
      throw invalidEmailConfiguration('Choose whether school email delivery is enabled.');
    }
    if (moduleId !== undefined) {
      if (!emailTypes.some((item) => item.id === moduleId)) {
        throw invalidEmailConfiguration('Select a valid email module.');
      }
      if (typeof enabled !== 'boolean') {
        throw invalidEmailConfiguration('Choose whether module email delivery is enabled.');
      }
    }

    const currentSettings = await getTenantNotificationSettings(sid);
    let nextEmailEnabled = currentSettings.enableEmailAlerts !== false;
    if (emailEnabled !== undefined) nextEmailEnabled = emailEnabled;

    const currentConfig = getEmailConfiguration(currentSettings.emailConfiguration);
    let nextDisabledModules = currentConfig.disabledModules;
    if (moduleId !== undefined) {
      nextDisabledModules = enabled
        ? nextDisabledModules.filter((id) => id !== moduleId)
        : [...new Set([...nextDisabledModules, moduleId])];
    }

    const nextConfiguration =
      moduleId !== undefined
        ? { ...currentConfig, disabledModules: nextDisabledModules, version: currentConfig.version + 1 }
        : currentConfig;

    if (checkFallback()) {
      await FallbackDb.transaction(['emailConfigurations'], ({ emailConfigurations }) => {
        const row = emailConfigurations.find((item) => item.schoolId === sid);
        if (row) {
          row.emailEnabled = nextEmailEnabled;
          if (moduleId !== undefined) row.configuration = nextConfiguration;
        } else {
          emailConfigurations.push({
            schoolId: sid,
            emailEnabled: nextEmailEnabled,
            configuration: nextConfiguration,
          });
        }
      });
      if (emailEnabled !== undefined) {
        FallbackDb.updateSettings({ enableEmailAlerts: nextEmailEnabled });
      }
    } else {
      const updateFields = {};
      if (emailEnabled !== undefined) updateFields.enableEmailAlerts = nextEmailEnabled;
      if (moduleId !== undefined) updateFields.emailConfiguration = nextConfiguration;
      await Setting.updateOne({ schoolId: sid }, { $set: updateFields }, { upsert: true })
        .setOptions({ skipTenantFilter: true });
    }

    return sendSuccess(res, 'Email access updated.', {
      emailEnabled: nextEmailEnabled,
      configuration: nextConfiguration,
    });
  } catch (error) {
    return respondToError(res, error, 'Unable to update email access.');
  }
}

export async function updateEmailSettings(req, res) {
  try {
    const schoolId = schoolIdFrom(req);
    const { version, ...changes } = validateEmailConfiguration(req.body);
    const configuration = { ...changes, version: version + 1 };
    if (checkFallback()) {
      await FallbackDb.transaction(['emailConfigurations'], ({ emailConfigurations }) => {
        const row = emailConfigurations.find((item) => item.schoolId === schoolId);
        if ((row?.configuration.version ?? 0) !== version) throw versionConflict();
        if (row) row.configuration = configuration;
        else emailConfigurations.push({ schoolId, configuration });
      });
    } else {
      const filter = { schoolId, 'emailConfiguration.version': version || { $exists: false } };
      const result = await Setting.updateOne(
        filter,
        { $set: { emailConfiguration: configuration } },
        { upsert: version === 0 }
      );
      if (!result.matchedCount && !result.upsertedCount) throw versionConflict();
    }
    return sendSuccess(res, 'Email configuration saved.', { configuration });
  } catch (error) {
    return respondToError(
      res,
      error.code === 11000 ? versionConflict() : error,
      'Unable to save email settings.'
    );
  }
}

async function renderTestMessage(req, { forPreview = false } = {}) {
  const schoolId = schoolIdFrom(req);
  const config = validateEmailConfiguration(req.body?.configuration);
  const event = emailEvents.find((item) => item.key === req.body?.event);
  const type = emailTypes.find(
    (item) => item.id === (req.body?.type || (event && typeForEvent(event.key)))
  );
  if (!type) throw invalidEmailConfiguration('Select a message type to test.');
  const settings = await getTenantNotificationSettings(schoolId);
  const template = activeEmailTemplate(config, type.id);
  const rendered = await prepareNotificationEmail({
    template,
    branding: config.branding,
    schoolName: settings.schoolName,
    schoolLogo: settings.schoolLogo,
    schoolMotto: settings.schoolMotto,
    module: type.label,
    title: event?.label || type.label,
    message: sampleMessages[type.id],
    values: { name: 'Aarav', otp: '246810', minutes: '10' },
    actionUrl: type.route,
    details: sampleDetails[type.id] || [],
    forPreview,
  });
  return { rendered, config, type, template };
}

const sampleMessages = {
  feeReminder:
    'The tuition instalment of ₹2,500 is due on 10 July. Your fee statement is available in the portal.',
  fees: 'Payment of ₹2,500 has been recorded. Your receipt is ready in the fee portal.',
  notices:
    'The school library will open at 8 am during reading week. Students may borrow two books.',
  exams: 'The mathematics examination starts at 9 am on Monday. Please bring your admit card.',
  results: 'Term results are ready. Sign in to your student portal to view your report card.',
  teachers: 'Please bring the updated lesson plans to the faculty meeting on Friday.',
  custom: 'Join us on Saturday for the school open house. Families are welcome.',
  attendance: 'The attendance register for Class 6 has been updated.',
  leave: 'Your leave application for Friday has been reviewed.',
  security: 'A change to your school account has been recorded.',
  verification: 'Confirm your address in the student portal.',
  birthday: 'Wishing you a very Happy Birthday filled with joy, health, and bright achievements in the year ahead!',
};

const sampleDetails = {
  feeReminder: [
    { label: 'Student', value: 'Aarav Sharma' },
    { label: 'Amount Due', value: '₹2,500' },
    { label: 'Due Date', value: '10 July' },
  ],
  fees: [
    { label: 'Receipt No.', value: 'RCPT-2026-104' },
    { label: 'Paid Amount', value: '₹2,500' },
    { label: 'Payment Mode', value: 'Online / UPI' },
  ],
  exams: [
    { label: 'Subject', value: 'Mathematics' },
    { label: 'Reporting Time', value: '08:45 AM' },
  ],
  results: [
    { label: 'Term', value: 'Mid-Term Examination' },
    { label: 'Class', value: 'Class 6-A' },
  ],
  attendance: [
    { label: 'Class', value: 'Class 6-A' },
    { label: 'Status', value: 'Marked Absent' },
  ],
  leave: [
    { label: 'Applicant', value: 'Aarav Sharma' },
    { label: 'Decision', value: 'Approved' },
  ],
  birthday: [
    { label: 'Celebrant', value: 'Aarav Sharma' },
    { label: 'Date', value: '21 December' },
  ],
};

export async function previewEmailSettings(req, res) {
  try {
    const { rendered, config, type, template } = await renderTestMessage(req, { forPreview: true });
    const defaultFullHtml = buildDefaultEditableHtml({
      layoutId: template.layout || template.style,
      branding: config.branding,
      hasButton: Boolean(type.route),
    });
    return sendSuccess(res, undefined, {
      subject: rendered.subject,
      html: rendered.html,
      defaultFullHtml,
      hasLogo: rendered.hasLogo,
    });
  } catch (error) {
    return respondToError(res, error, 'Unable to preview this email.');
  }
}

function describeSmtpTestFailure(error) {
  if (error?.statusCode) return { message: error.message, statusCode: error.statusCode };
  const code = String(error?.code || '').toUpperCase();
  const host = cleanSmtpHost() || '(unset)';
  const sender = String(process.env.EMAIL_FROM || '').trim() || '(unset)';
  const port = String(process.env.SES_SMTP_PORT || '587').trim();
  const rawResponse = String(error?.response || error?.message || '')
    .replace(/\s+/g, ' ')
    .trim();

  if (code === 'EDNS' || code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return {
      statusCode: 502,
      message: `SMTP DNS lookup failed for host "${host}" (${code}). Check SES_SMTP_HOST in server/.env.`,
    };
  }
  if (code === 'EAUTH' || error?.responseCode === 535) {
    return {
      statusCode: 502,
      message:
        'Amazon SES SMTP authentication failed. Check SES_SMTP_USER and SES_SMTP_PASS in server/.env.',
    };
  }
  if (
    code === 'EENVELOPE' ||
    error?.responseCode === 554 ||
    error?.responseCode === 550 ||
    /not verified/i.test(rawResponse)
  ) {
    return {
      statusCode: 502,
      message: `Amazon SES rejected sender "${sender}" or recipient (verify the sender/recipient identity in AWS SES).`,
    };
  }
  if (['ETIMEDOUT', 'ECONNREFUSED', 'ECONNECTION', 'ESOCKET'].includes(code)) {
    return {
      statusCode: 502,
      message: `Could not reach Amazon SES SMTP server ${host}:${port} (${code}).`,
    };
  }
  return {
    statusCode: 500,
    message: 'Test email failed. Check the server email log.',
  };
}

export async function testEmailSettings(req, res) {
  try {
    const { recipient } = req.body || {};
    if (!isValidEmail(recipient) || /[,;<>"\s]/.test(recipient)) {
      throw invalidEmailConfiguration('Enter one recipient email address.');
    }
    if (!(await isVerifiedSchoolEmail(schoolIdFrom(req), recipient))) {
      throw invalidEmailConfiguration(
        'Only verified user, student, or teacher email addresses can receive test emails.',
        403
      );
    }
    const { rendered, config, type, template } = await renderTestMessage(req, { forPreview: false });
    const tenantSettings = await getTenantNotificationSettings(schoolIdFrom(req));
    if (tenantSettings.enableEmailAlerts === false) {
      throw invalidEmailConfiguration('Email sending is disabled for this school.', 403);
    }
    if (config.disabledModules?.includes(type.id)) {
      throw invalidEmailConfiguration(`Email sending is disabled for the ${type.label} module.`, 403);
    }
    if (!isEmailConfigured()) {
      throw invalidEmailConfiguration('The server email connection is not configured.', 503);
    }
    await sendEmail({
      to: recipient,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      attachments: rendered.attachments,
      replyTo: config.branding?.replyTo,
      senderName: config.branding?.senderName,
      schoolId: schoolIdFrom(req),
      event: 'settings.test',
      tracking: {
        module: 'test',
        source: 'test',
        templateType: type.id,
        templatePreset: template.presetId || template.style,
        templateName: template.presetName || template.name,
        layout: template.layout || template.style,
        actor: req.user,
        entityType: 'EmailConfigurationTest',
        entityLabel: `${type.label} (${template.presetName || template.name})`,
        previewText: rendered.previewText,
      },
    });
    return sendSuccess(res, 'Successfully sent email.', { recipient });
  } catch (error) {
    const diagnosed = describeSmtpTestFailure(error);
    return sendError(res, diagnosed.message, diagnosed.statusCode);
  }
}
