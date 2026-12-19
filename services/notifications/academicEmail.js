import Student from '../../models/Student.js';
import Result from '../../models/Result.js';
import { checkFallback } from '../../config/db.js';
import { normalizeClassName, normalizeSectionName } from '../../utils/academicClass.js';
import { FallbackDb } from '../dbFallback.js';
import { scopedStudentRoster } from '../studentEnrollmentService.js';
import { dispatchNotification } from '../notificationService.js';
import { loadVerifiedEmailSet } from '../emailVerificationService.js';
import { normalizeEmail } from '../../utils/commonUtil.js';
import { getTenantNotificationSettings } from './tenantSettings.js';
import { getEmailConfiguration } from './emailConfiguration.js';

function matchesExamTargets(student, exam) {
  const classes = exam.classNames?.length ? exam.classNames : exam.classes || [];
  const targets = exam.classTargets?.length
    ? exam.classTargets
    : classes.map((className) => ({ className }));
  const grade = normalizeClassName(student.class);
  return (
    grade &&
    targets.some(({ className, sectionName }) => {
      if (normalizeClassName(className) !== grade) return false;
      if (!sectionName || /^all(?:[ _]sections?)?$/i.test(sectionName)) return true;
      const section = normalizeSectionName(sectionName);
      return section && section === normalizeSectionName(student.section);
    })
  );
}

// A delivery problem must never roll back a published academic record.
export async function notifyAcademicEmail(req, { exam, publication, publishedIds, className }) {
  const schoolId = req.user?.schoolId;
  if (!schoolId) return;
  const eventKey = exam ? 'exams.scheduled' : 'exams.results_published';
  try {
    const settings = await getTenantNotificationSettings(schoolId);
    const config = getEmailConfiguration(settings.emailConfiguration);
    const modId = exam ? 'exams' : 'results';
    if (
      !settings.enableEmailAlerts ||
      config.disabledModules.includes(modId) ||
      config.disabledEvents.includes(eventKey)
    ) {
      return;
    }
    const roster =
      (await scopedStudentRoster(req, { personal: false })) ||
      (checkFallback()
        ? FallbackDb.find('students').filter((row) => row.schoolId === schoolId)
        : await Student.find({ schoolId }).select('name email isEmailVerified user class section status').lean());
    const ids = exam
      ? null
      : new Set(
          (publishedIds || (await Result.distinct('studentId', { publication }))).map(String)
        );
    const verifiedEmails = await loadVerifiedEmailSet(
      schoolId,
      roster.map((row) => row.email)
    );
    const recipients = roster
      .filter(
        (row) =>
          (!row.status || row.status === 'active') &&
          verifiedEmails.has(normalizeEmail(row.email)) &&
          (exam ? matchesExamTargets(row, exam) : ids.has(String(row._id || row.id)))
      )
      .map((row) => ({ email: row.email, name: row.name, userId: row.user || row._id || row.id }));
    if (!recipients.length) return;
    const result = await dispatchNotification({
      schoolId,
      module: 'exams',
      eventKey,
      recipients,
      targetMode: 'users',
      actor: req.user || null,
      entityType: exam ? 'Exam' : 'ResultPublication',
      entityId: String(exam?._id || exam?.id || publication || ''),
      title: exam ? exam.name : 'Results published',
      message: exam
        ? 'Your school has scheduled ' + exam.name + '. Check your examination schedule in the portal.'
        : 'The results for ' + className + ' are available in your student portal.',
      actionUrl: exam ? '/exams' : '/results',
      channelsOverride: { inApp: false, sms: false, push: false },
    });
    return result?.deliveryPromise;
  } catch (error) {
    console.error('Academic email dispatch failed', schoolId, eventKey, error.name);
  }
}
