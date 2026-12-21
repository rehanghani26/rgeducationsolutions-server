import mongoose from 'mongoose';
import { checkFallback } from '../../config/db.js';
import SchoolMailing from '../../models/SchoolMailing.js';
import Student from '../../models/Student.js';
import Teacher from '../../models/Teacher.js';
import User from '../../models/User.js';
import NotificationPreference from '../../models/NotificationPreference.js';
import { FallbackDb } from '../dbFallback.js';
import { isEmailConfigured, prepareNotificationEmail, sendEmail } from '../emailService.js';
import { loadVerifiedEmailSet } from '../emailVerificationService.js';
import { normalizeEmail } from '../../utils/commonUtil.js';
import { emailTypes, activeEmailTemplate } from './emailTypes.js';
import { getEmailConfiguration, invalidEmailConfiguration as invalid } from './emailConfiguration.js';
import { isPreferenceBlockingModuleEmail } from '../entityEmailService.js';
import { getTenantNotificationSettings } from './tenantSettings.js';
import { normalizeEmailActor } from '../schoolEmailService.js';

const batchSize = 4;
const directoryModels = {
  students: Student,
  teachers: Teacher,
  users: User,
  notificationPreferences: NotificationPreference,
};

async function records(key, schoolId, projection) {
  if (checkFallback()) return FallbackDb.find(key).filter((row) => row.schoolId === schoolId);
  return directoryModels[key].find({ schoolId }).select(projection).lean();
}

export async function schoolDirectory(schoolId, module = 'custom') {
  const originalModule = module;
  module = ({ feeReminder: 'fees', results: 'exams' })[module] || module;
  const [students, teachers, users, preferences] = await Promise.all([
    records('students', schoolId, 'name email isEmailVerified emailServiceEnabled status user'),
    records('teachers', schoolId, 'name email isEmailVerified emailServiceEnabled status user'),
    records('users', schoolId, 'name email isEmailVerified emailServiceEnabled status isActive role profileId'),
    records('notificationPreferences', schoolId, 'userId channels mutedModules moduleChannels'),
  ]);
  const mutedIds = new Set(
    preferences
      .filter(
        (p) =>
          isPreferenceBlockingModuleEmail(p, module) ||
          isPreferenceBlockingModuleEmail(p, originalModule)
      )
      .map((p) => String(p.userId))
  );
  const userById = new Map(users.map((u) => [String(u._id || u.id), u]));
  const userByProfile = new Map(users.filter((u) => u.profileId).map((u) => [String(u.profileId), u]));
  const inactiveProfiles = new Set(
    [...students, ...teachers]
      .filter((p) => p.status && p.status.toLowerCase() !== 'active')
      .map((p) => String(p._id || p.id))
  );
  const inactiveUsers = new Set(
    [...students, ...teachers]
      .filter((p) => inactiveProfiles.has(String(p._id || p.id)) && p.user)
      .map((p) => String(p.user))
  );
  const rows = [];
  for (const [group, list] of Object.entries({ students, teachers, users })) {
    for (const row of list) {
      const id = String(row._id || row.id);
      const linked = group === 'users' ? row : userById.get(String(row.user)) || userByProfile.get(id);
      if (
        linked &&
        (inactiveProfiles.has(String(linked.profileId)) ||
          inactiveUsers.has(String(linked._id || linked.id)))
      ) {
        continue;
      }
      if (
        (row.status && row.status.toLowerCase() !== 'active') ||
        linked?.isActive === false ||
        linked?.status === 'inactive'
      ) {
        continue;
      }
      if (
        row.emailServiceEnabled === false ||
        linked?.emailServiceEnabled === false ||
        mutedIds.has(id) ||
        mutedIds.has(String(linked?._id || linked?.id)) ||
        mutedIds.has(String(linked?.profileId))
      ) {
        continue;
      }
      const rowEmail = normalizeEmail(row.email);
      const linkedEmail = normalizeEmail(linked?.email);
      const email = rowEmail || linkedEmail;
      if (!/^[^\s@,;<>"\\]+@[^\s@,;<>"\\]+\.[^\s@,;<>"\\]+$/.test(email)) continue;
      const verified =
        (row.isEmailVerified === true && rowEmail === email) ||
        (linked?.isEmailVerified === true && linkedEmail === email);
      if (!verified) continue;
      rows.push({
        id: group + '/' + id,
        group,
        role: linked?.role,
        name: row.name || linked?.name || email,
        email,
      });
    }
  }
  return rows;
}

function summary(job) {
  if (!job) throw invalid('Mailing expired or unavailable.', 404);
  return {
    id: String(job._id),
    total: job.audience.length,
    offset: job.offset,
    accepted: job.accepted,
    failed: job.failed,
    unknown: job.unknown || 0,
    title: job.title,
  };
}

function renderJobMail(job, recipient, { forPreview = false } = {}) {
  const type = emailTypes.find((item) => item.id === job.type);
  return prepareNotificationEmail({
    template: job.template,
    branding: job.branding,
    schoolName: job.schoolName,
    schoolLogo: job.schoolLogo,
    schoolMotto: job.schoolMotto,
    title: job.title,
    message: job.message,
    module: type?.label || job.type,
    actionUrl: type?.route || '',
    values: { name: recipient.name },
    forPreview,
  });
}

export async function prepareMailing(schoolId, ownerId, body, actor = null) {
  const type = emailTypes.find((item) => item.id === body.type && item.id !== 'verification');
  if (!type) throw invalid('Choose a message type for the mailing.');
  const { title, message, group, ids } = body;
  if (
    typeof title !== 'string' ||
    !title.trim() ||
    /[\r\n]/.test(title) ||
    typeof message !== 'string' ||
    !message.trim()
  ) {
    throw invalid('Enter a subject on one line and a message.');
  }
  if (!['everyone', 'users', 'teachers', 'students', 'selected'].includes(group)) {
    throw invalid('Choose an audience.');
  }
  if (group === 'selected' && (!Array.isArray(ids) || !ids.length)) {
    throw invalid('Select at least one recipient.');
  }
  const settings = await getTenantNotificationSettings(schoolId);
  const emailConfig = getEmailConfiguration(settings.emailConfiguration);
  if (!settings.enableEmailAlerts || !isEmailConfigured()) {
    throw invalid('School email sending is disabled or unconfigured.', 409);
  }
  if (emailConfig.disabledModules.includes(type.id)) {
    throw invalid(`${type.label} email sending is currently disabled.`, 403);
  }
  const directory = await schoolDirectory(schoolId, type.id);
  const selection = new Set(group === 'selected' ? ids : []);
  const role = { students: 'student', teachers: 'teacher' }[group];
  const selected = directory.filter(
    (row) =>
      group === 'everyone' ||
      group === row.group ||
      (role && row.group === 'users' && row.role === role) ||
      (group === 'selected' && selection.has(row.id))
  );
  if (group === 'selected' && selected.length !== selection.size) {
    throw invalid('A selected recipient is unavailable. Refresh the directory.');
  }
  const audience = [...new Map(selected.map(({ name, email }) => [email, { name, email }])).values()];
  if (!audience.length) throw invalid('This audience has no eligible email addresses.');

  const job = {
    _id: String(new mongoose.Types.ObjectId()),
    schoolId,
    ownerId,
    actor: normalizeEmailActor(actor),
    type: type.id,
    title: title.trim(),
    message: message.trim(),
    schoolName: settings.schoolName,
    schoolLogo: settings.schoolLogo || '',
    schoolMotto: settings.schoolMotto || '',
    branding: emailConfig.branding,
    template: activeEmailTemplate(emailConfig, type.id),
    audience,
    offset: 0,
    accepted: 0,
    failed: 0,
    unknown: 0,
    expiresAt: new Date(Date.now() + 86400000),
  };

  if (checkFallback()) {
    await FallbackDb.transaction(['schoolMailings'], ({ schoolMailings }) => {
      for (let i = schoolMailings.length - 1; i >= 0; i--) {
        if (+new Date(schoolMailings[i].expiresAt) <= Date.now()) schoolMailings.splice(i, 1);
      }
      schoolMailings.push(job);
    });
  } else {
    await SchoolMailing.create(job);
  }
  const { html, subject } = await renderJobMail(job, audience[0], { forPreview: true });
  return { ...summary(job), html, subject, sampleRecipient: audience[0].email };
}

export async function mailingBatch(schoolId, ownerId, id, offset) {
  if (!mongoose.isObjectIdOrHexString(id) || !Number.isSafeInteger(offset) || offset < 0) {
    throw invalid('Invalid mailing request.');
  }
  const filter = { _id: id, ownerId, schoolId, expiresAt: { $gt: new Date() } };
  const fallback = checkFallback();
  const lookup = () =>
    fallback
      ? FallbackDb.find('schoolMailings').find(
          (j) =>
            j._id === id &&
            j.schoolId === schoolId &&
            j.ownerId === ownerId &&
            +new Date(j.expiresAt) > Date.now()
        )
      : SchoolMailing.findOne(filter).lean();
  const job = await lookup();
  if (!job) throw invalid('Mailing expired or unavailable.', 404);
  if (job.offset !== offset || offset >= job.audience.length) return summary(job);
  const settings = await getTenantNotificationSettings(schoolId);
  const emailConfig = getEmailConfiguration(settings.emailConfiguration);
  if (!settings.enableEmailAlerts || !isEmailConfigured()) {
    throw invalid('Email sending is currently disabled.', 409);
  }
  if (emailConfig.disabledModules.includes(job.type)) {
    throw invalid('Email sending is currently disabled for this module.', 403);
  }
  const batch = job.audience.slice(offset, offset + batchSize);
  const next = offset + batch.length;
  const claimed = fallback
    ? await FallbackDb.transaction(['schoolMailings'], ({ schoolMailings }) => {
        const row = schoolMailings.find((j) => j._id === id);
        if (!row || row.offset !== offset) return false;
        row.offset = next;
        return true;
      })
    : (await SchoolMailing.updateOne({ ...filter, offset }, { $set: { offset: next } })).modifiedCount;

  if (claimed) {
    const counts = { accepted: 0, failed: 0, unknown: 0 };
    const verifiedEmails = await loadVerifiedEmailSet(
      schoolId,
      batch.map((person) => person.email)
    );
    for (const person of batch) {
      if (!verifiedEmails.has(normalizeEmail(person.email))) {
        counts.failed++;
        continue;
      }
      try {
        const rendered = await renderJobMail(job, person, { forPreview: false });
        await sendEmail({
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
          attachments: rendered.attachments,
          replyTo: job.branding?.replyTo,
          senderName: job.branding?.senderName,
          to: person.email,
          schoolId,
          event: 'mailing.' + job.type,
          tracking: {
            module: job.type,
            source: 'mailing',
            templateType: job.type,
            templatePreset: job.template?.presetId || job.template?.style,
            templateName: job.template?.presetName || job.template?.name,
            layout: job.template?.layout || job.template?.style,
            actor: job.actor,
            entityType: 'SchoolMailing',
            entityId: String(job._id),
            entityLabel: job.title,
            previewText: rendered.previewText,
          },
        });
        counts.accepted++;
      } catch (error) {
        if (error.smtpOutcomeUnknown) counts.unknown++;
        else counts.failed++;
      }
    }
    if (fallback) {
      await FallbackDb.transaction(['schoolMailings'], ({ schoolMailings }) => {
        const row = schoolMailings.find((j) => j._id === id);
        if (!row) throw invalid('Mailing expired or unavailable.', 404);
        for (const key of Object.keys(counts)) row[key] += counts[key];
      });
    } else {
      await SchoolMailing.updateOne(filter, { $inc: counts });
    }
  }
  return summary(await lookup());
}
