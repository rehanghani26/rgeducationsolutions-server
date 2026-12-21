import { checkFallback } from '../config/db.js';
import BirthdayWish from '../models/BirthdayWish.js';
import School from '../models/School.js';
import Student from '../models/Student.js';
import Teacher from '../models/Teacher.js';
import User from '../models/User.js';
import { FallbackDb } from './dbFallback.js';
import {
  computeBirthdayTiming,
  extractBirthDateParts,
  getSchoolTodayKey,
  loadSchoolBirthdayDirectory,
  resolveSchoolTimeZone,
} from './birthdayService.js';
import { isEmailConfigured } from './emailService.js';
import { isValidEmailAddress, loadVerifiedEmailSet } from './emailVerificationService.js';
import { findBlockedRecipientsForSchoolEmail } from './entityEmailService.js';
import { dispatchNotification, getTenantNotificationSettings } from './notificationService.js';
import { getEmailConfiguration } from './notifications/emailConfiguration.js';
import {
  isSchedulerDatabaseUnavailable,
  runSchoolScheduledJob,
} from './schedulerSettingsService.js';

const MAX_AUTO_EMAIL_ATTEMPTS = 3;
const idStr = (val) => String(val?._id || val?.id || val || '').trim();
const matchesFallbackSchool = (record, cleanSchool) =>
  String(record?.schoolId || '')
    .trim()
    .toUpperCase() === cleanSchool;

function buildBirthdayCopy(person, schoolName) {
  const safeSchool = schoolName || '';
  const title = `Happy Birthday, ${person.name}!`;
  if (person.category === 'student') {
    return {
      title,
      message: `Wishing you a very Happy Birthday, ${person.name}! May your year ahead at ${safeSchool} be filled with curiosity, joy, and bright achievements.`,
    };
  }
  if (person.category === 'teacher') {
    return {
      title,
      message: `Wishing you a wonderful Birthday, ${person.name}! Thank you for inspiring students and bringing dedication to ${safeSchool} every day.`,
    };
  }
  return {
    title,
    message: `Wishing you a very Happy Birthday, ${person.name}! Thank you for everything you contribute to the ${safeSchool} community.`,
  };
}

async function claimWishAttempt({
  schoolId,
  person,
  dayKey,
  wishYear,
  now,
  triggerSource,
  shouldTryEmail,
  manual,
  force,
}) {
  if (checkFallback()) {
    return FallbackDb.transaction(['birthdayWishes'], ({ birthdayWishes }) => {
      const idx = birthdayWishes.findIndex(
        (row) =>
          matchesFallbackSchool(row, schoolId) &&
          row.personKey === person.personKey &&
          row.dayKey === dayKey
      );
      if (idx === -1) {
        const record = {
          _id: `${schoolId}:${person.personKey}:${dayKey}`,
          schoolId,
          personKey: person.personKey,
          personType: person.category,
          personId: person.id,
          personName: person.name,
          email: person.email || '',
          dayKey,
          wishYear,
          inAppSent: false,
          emailStatus: 'pending',
          attemptCount: 1,
          sentAt: null,
          lastAttemptAt: now.toISOString(),
          lastError: '',
          triggerSource,
          notificationId: '',
        };
        birthdayWishes.push(record);
        return {
          claimed: true,
          recordId: record._id,
          sendInApp: true,
          alreadyEmailSent: false,
        };
      }

      const existing = birthdayWishes[idx];
      if (existing.emailStatus === 'sent' && !force) {
        return { claimed: false, reason: 'already_sent', existing };
      }
      if (!manual) {
        if (existing.inAppSent && existing.emailStatus === 'blocked') {
          return { claimed: false, reason: 'blocked', existing };
        }
        if (
          existing.inAppSent &&
          existing.emailStatus === 'failed' &&
          Number(existing.attemptCount || 0) >= MAX_AUTO_EMAIL_ATTEMPTS
        ) {
          return { claimed: false, reason: 'max_attempts', existing };
        }
        if (
          existing.inAppSent &&
          ['skipped_unverified', 'skipped_no_email', 'skipped_disabled'].includes(
            existing.emailStatus
          ) &&
          !shouldTryEmail
        ) {
          return { claimed: false, reason: existing.emailStatus, existing };
        }
      }

      existing.attemptCount = Number(existing.attemptCount || 0) + 1;
      existing.lastAttemptAt = now.toISOString();
      existing.triggerSource = triggerSource;
      if (person.email) existing.email = person.email;
      return {
        claimed: true,
        recordId: existing._id || existing.id,
        sendInApp: !existing.inAppSent,
        alreadyEmailSent: existing.emailStatus === 'sent',
      };
    });
  }

  let existing = await BirthdayWish.findOne({ schoolId, personKey: person.personKey, dayKey })
    .setOptions({ skipTenantFilter: true })
    .lean();

  if (!existing) {
    try {
      const created = await BirthdayWish.create({
        schoolId,
        personKey: person.personKey,
        personType: person.category,
        personId: person.id,
        personName: person.name,
        email: person.email || '',
        dayKey,
        wishYear,
        inAppSent: false,
        emailStatus: 'pending',
        attemptCount: 1,
        lastAttemptAt: now,
        triggerSource,
      });
      return {
        claimed: true,
        recordId: idStr(created),
        sendInApp: true,
        alreadyEmailSent: false,
      };
    } catch (err) {
      if (err?.code !== 11000) throw err;
      existing = await BirthdayWish.findOne({ schoolId, personKey: person.personKey, dayKey })
        .setOptions({ skipTenantFilter: true })
        .lean();
      if (!existing) return { claimed: false, reason: 'conflict' };
    }
  }

  if (existing.emailStatus === 'sent' && !force) {
    return { claimed: false, reason: 'already_sent', existing };
  }
  if (!manual) {
    if (existing.inAppSent && existing.emailStatus === 'blocked') {
      return { claimed: false, reason: 'blocked', existing };
    }
    if (
      existing.inAppSent &&
      existing.emailStatus === 'failed' &&
      Number(existing.attemptCount || 0) >= MAX_AUTO_EMAIL_ATTEMPTS
    ) {
      return { claimed: false, reason: 'max_attempts', existing };
    }
    if (
      existing.inAppSent &&
      ['skipped_unverified', 'skipped_no_email', 'skipped_disabled'].includes(
        existing.emailStatus
      ) &&
      !shouldTryEmail
    ) {
      return { claimed: false, reason: existing.emailStatus, existing };
    }
  }

  const nextAttempt = Number(existing.attemptCount || 0) + 1;
  const claimedDoc = await BirthdayWish.findOneAndUpdate(
    {
      _id: existing._id,
      schoolId,
      ...(force ? {} : { emailStatus: { $ne: 'sent' } }),
    },
    {
      $set: {
        lastAttemptAt: now,
        triggerSource,
        ...(person.email ? { email: person.email } : {}),
      },
      $inc: { attemptCount: 1 },
    },
    { new: true }
  )
    .setOptions({ skipTenantFilter: true })
    .lean();

  if (!claimedDoc) {
    return { claimed: false, reason: 'already_sent', existing };
  }

  return {
    claimed: true,
    recordId: idStr(claimedDoc),
    sendInApp: !claimedDoc.inAppSent,
    alreadyEmailSent: claimedDoc.emailStatus === 'sent',
    attemptCount: nextAttempt,
  };
}

async function finalizeWishAttempt(schoolId, recordId, updates) {
  if (!recordId) return;
  if (checkFallback()) {
    await FallbackDb.transaction(['birthdayWishes'], ({ birthdayWishes }) => {
      const row = birthdayWishes.find((item) => (item._id || item.id) === recordId);
      if (row) Object.assign(row, updates);
    });
    return;
  }

  await BirthdayWish.updateOne({ _id: recordId, schoolId }, { $set: updates })
    .setOptions({ skipTenantFilter: true })
    .catch(() => null);
}

// Processes today's birthdays for one school, sending automated birthday wish emails and in-app alerts.
export async function processSchoolBirthdays(
  schoolId,
  { now = new Date(), manual = false, actor = null, personKey = '', force = false } = {}
) {
  const cleanSchool = String(schoolId || '')
    .trim()
    .toUpperCase();
  if (!cleanSchool) {
    return { totalToday: 0, emailsSent: 0, inAppSent: 0, skipped: 0, failed: 0, results: [] };
  }

  const timeZone = await resolveSchoolTimeZone(cleanSchool);
  const dayKey = getSchoolTodayKey(now, timeZone);
  const wishYear = Number(dayKey.slice(0, 4));

  const [directory, settings] = await Promise.all([
    loadSchoolBirthdayDirectory(cleanSchool),
    getTenantNotificationSettings(cleanSchool),
  ]);

  const emailConfig = getEmailConfiguration(settings.emailConfiguration);
  const modCfg = settings.notificationModuleSettings?.birthday || {};
  const emailRuleEnabled =
    settings.enableEmailAlerts !== false &&
    modCfg.enabled !== false &&
    modCfg.email !== false &&
    !emailConfig.disabledModules.includes('birthday') &&
    !emailConfig.disabledEvents.includes('birthday.wished');
  const smtpReady = isEmailConfigured();

  const celebrants = [];
  for (const person of directory) {
    if (personKey && person.personKey !== personKey) continue;
    const parts = extractBirthDateParts(person.dob, dayKey);
    const timing = parts ? computeBirthdayTiming(parts, dayKey) : null;
    if (timing?.isToday) {
      celebrants.push({ person, timing });
    }
  }

  if (celebrants.length === 0) {
    return {
      date: dayKey,
      timeZone,
      totalToday: 0,
      emailsSent: 0,
      inAppSent: 0,
      skipped: 0,
      failed: 0,
      results: [],
    };
  }

  const candidateEmails = celebrants
    .map(({ person }) => person.email)
    .filter((email) => isValidEmailAddress(email));
  const [verifiedEmails, { blockedReasonsByEmail }] = await Promise.all([
    loadVerifiedEmailSet(cleanSchool, candidateEmails),
    findBlockedRecipientsForSchoolEmail(cleanSchool, candidateEmails, 'birthday'),
  ]);

  const summary = {
    date: dayKey,
    timeZone,
    totalToday: celebrants.length,
    emailsSent: 0,
    inAppSent: 0,
    skipped: 0,
    failed: 0,
    results: [],
  };

  for (const { person, timing } of celebrants) {
    const hasValidEmail = isValidEmailAddress(person.email);
    const isVerified = hasValidEmail && verifiedEmails.has(person.email);
    const personEmailBlocked =
      person.emailServiceEnabled === false ||
      (hasValidEmail && blockedReasonsByEmail.has(person.email.toLowerCase()));

    let emailSkipReason = '';
    if (!hasValidEmail) emailSkipReason = 'skipped_no_email';
    else if (!isVerified) emailSkipReason = 'skipped_unverified';
    else if (personEmailBlocked || !emailRuleEnabled || !smtpReady) emailSkipReason = 'skipped_disabled';

    const shouldTryEmail = !emailSkipReason;
    const claim = await claimWishAttempt({
      schoolId: cleanSchool,
      person,
      dayKey,
      wishYear,
      now,
      triggerSource: manual ? 'manual' : 'scheduler',
      shouldTryEmail,
      manual,
      force,
    });

    if (!claim.claimed) {
      summary.skipped += 1;
      summary.results.push({
        personKey: person.personKey,
        name: person.name,
        category: person.category,
        status: claim.reason || 'skipped',
      });
      continue;
    }

    const sendEmailNow = shouldTryEmail && (!claim.alreadyEmailSent || force);
    const sendInAppNow = claim.sendInApp;

    if (!sendEmailNow && !sendInAppNow) {
      await finalizeWishAttempt(cleanSchool, claim.recordId, {
        emailStatus: emailSkipReason || 'skipped_disabled',
      });
      summary.skipped += 1;
      summary.results.push({
        personKey: person.personKey,
        name: person.name,
        category: person.category,
        status: emailSkipReason || 'skipped',
      });
      continue;
    }

    const { title, message } = buildBirthdayCopy(person, settings.schoolName);
    const dispatched = await dispatchNotification({
      schoolId: cleanSchool,
      module: 'birthday',
      eventKey: 'birthday.wished',
      type: 'general',
      priority: 'normal',
      title,
      message,
      actionUrl: '/',
      entityType: 'BirthdayWish',
      entityId: person.id,
      actor: actor || { userId: '', name: 'Birthday Automation', role: 'system' },
      recipients: [
        {
          userId: person.primaryUserId,
          userIds: person.userIds,
          role: person.role,
          name: person.name,
          email: sendEmailNow ? person.email : '',
        },
      ],
      channelsOverride: {
        inApp: sendInAppNow,
        push: sendInAppNow,
        sms: false,
        email: sendEmailNow,
      },
      emailDetails: [
        { label: 'Celebrant', value: person.name },
        { label: 'Role', value: person.subtitle || person.roleLabel },
        { label: 'Birthday', value: timing.monthDayLongLabel },
        { label: 'School', value: settings.schoolName || 'RGES' },
      ],
      metadata: {
        birthdayDayKey: dayKey,
        personKey: person.personKey,
        personType: person.category,
      },
    });

    const delivery = dispatched?.deliveryPromise ? await dispatched.deliveryPromise : null;
    const inAppDelivered = Boolean(dispatched?.notification);
    if (inAppDelivered) summary.inAppSent += 1;

    let finalEmailStatus = emailSkipReason || 'failed';
    let lastError = '';
    let sentAt = null;

    if (sendEmailNow) {
      if ((delivery?.email?.sent || 0) > 0) {
        finalEmailStatus = 'sent';
        sentAt = now;
        summary.emailsSent += 1;
      } else {
        finalEmailStatus = 'failed';
        lastError =
          'Birthday email could not be delivered. Check Email Studio quota or SMTP configuration.';
        summary.failed += 1;
      }
    } else {
      summary.skipped += 1;
    }

    await finalizeWishAttempt(cleanSchool, claim.recordId, {
      ...(sendInAppNow && inAppDelivered ? { inAppSent: true } : {}),
      ...(dispatched?.notification ? { notificationId: idStr(dispatched.notification) } : {}),
      emailStatus: finalEmailStatus,
      ...(sentAt ? { sentAt: checkFallback() ? sentAt.toISOString() : sentAt } : {}),
      lastError,
    });

    summary.results.push({
      personKey: person.personKey,
      name: person.name,
      category: person.category,
      inAppSent: inAppDelivered,
      emailStatus: finalEmailStatus,
    });
  }

  return summary;
}

// Discovers all active schools with birthday records and runs each school's birthday job safely.
export async function runBirthdaySchedulerTick({ now = new Date() } = {}) {
  if (isSchedulerDatabaseUnavailable()) return;

  try {
    const schoolIds = new Set();

    if (checkFallback()) {
      for (const s of FallbackDb.find('schools') || []) {
        if (s?.schoolId && String(s.status || 'active').toLowerCase() !== 'suspended') {
          schoolIds.add(String(s.schoolId).trim().toUpperCase());
        }
      }
      for (const coll of ['students', 'teachers', 'users']) {
        for (const row of FallbackDb.find(coll) || []) {
          if (row?.dob) {
            schoolIds.add(
              String(row.schoolId || 'IQRA_P01001')
                .trim()
                .toUpperCase()
            );
          }
        }
      }
    } else {
      const [activeSchools, studentSchools, teacherSchools, userSchools] = await Promise.all([
        School.distinct('schoolId', { status: { $nin: ['suspended', 'SUSPENDED'] } }).catch(
          () => []
        ),
        Student.distinct('schoolId', { dob: { $ne: null } }).catch(() => []),
        Teacher.distinct('schoolId', { dob: { $ne: null } }).catch(() => []),
        User.distinct('schoolId', { dob: { $ne: null } }).catch(() => []),
      ]);
      for (const sid of [...activeSchools, ...studentSchools, ...teacherSchools, ...userSchools]) {
        if (sid) schoolIds.add(String(sid).trim().toUpperCase());
      }
    }

    for (const schoolId of schoolIds) {
      await runSchoolScheduledJob(schoolId, 'birthday', now, () =>
        processSchoolBirthdays(schoolId, { now })
      );
    }
  } catch (err) {
    console.error('Birthday scheduler tick error:', err.message);
  }
}
