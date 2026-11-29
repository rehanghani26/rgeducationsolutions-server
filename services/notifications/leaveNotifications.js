import {
  dispatchNotification,
  getTenantNotificationSettings,
} from '../notificationService.js';
import {
  resolveClassTeacherRecipient,
  resolveLeaveApplicantRecipients,
  resolveSchoolLeaders,
} from './recipientResolver.js';

const idStr = (val) => String(val?._id || val?.id || val || '').trim();

const formatDay = (dateVal) => {
  if (!dateVal) return '';
  const d = new Date(dateVal);
  return isNaN(d.getTime()) ? String(dateVal) : d.toISOString().split('T')[0];
};

const dedupeRecipients = (list, excludeUserIds = []) => {
  const excluded = new Set((excludeUserIds || []).map(String).filter(Boolean));
  const seen = new Set();
  const out = [];
  for (const r of list) {
    if (!r) continue;
    const uid = idStr(r.userId);
    if (uid && excluded.has(uid)) continue;
    if (Array.isArray(r.userIds) && r.userIds.some((id) => excluded.has(String(id)))) continue;
    const key = uid || r.email || r.phone;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
};

/**
 * Fires when a leave request is submitted (`requestLeave`).
 * Notifies assigned Class Teacher (for student leaves) and School Admins / Principal / Director.
 */
export async function notifyLeaveApplied({ schoolId, sessionId = null, actor = null, leave }) {
  try {
    if (!leave) return;
    const settings = await getTenantNotificationSettings(schoolId);
    const modCfg = settings.notificationModuleSettings?.leave || {};
    if (modCfg.enabled === false || modCfg.onApply === false) return;

    const actorIds = [idStr(actor?._id || actor?.id), idStr(actor?.profileId)].filter(Boolean);
    const leaders = await resolveSchoolLeaders(
      settings.schoolId,
      ['super-admin', 'school-admin', 'principal', 'director'],
      actorIds
    );

    const reviewers = [...leaders];
    if (leave.applicantModel === 'Student') {
      const classTeacher = await resolveClassTeacherRecipient(settings.schoolId, {
        sessionId: sessionId || leave.sessionId,
        classRoomId: leave.classRoomId,
        classId: leave.classId,
        className: leave.className,
        sectionName: leave.sectionName,
      });
      if (classTeacher) reviewers.push(classTeacher);
    }

    const recipients = dedupeRecipients(reviewers, actorIds);
    if (recipients.length === 0) return;

    const startStr = formatDay(leave.startDate);
    const endStr = formatDay(leave.endDate);
    const rangeStr = startStr === endStr ? startStr : `${startStr} to ${endStr}`;
    const classSuffix = leave.classSection
      ? ` (${leave.classSection})`
      : leave.applicantRole
        ? ` (${leave.applicantRole})`
        : '';

    await dispatchNotification({
      schoolId: settings.schoolId,
      sessionId: sessionId || leave.sessionId || null,
      module: 'leave',
      eventKey: 'leave.applied',
      type: 'leave',
      priority: 'high',
      title: `New Leave Request (${leave.leaveCode || 'Leave'})`,
      message: `${leave.applicantName}${classSuffix} applied for ${leave.totalDays} day(s) of ${leave.category} (${rangeStr}). Reason: ${leave.reason}`,
      actionUrl: '/leave',
      entityType: 'LeaveRequest',
      entityId: idStr(leave),
      actor,
      recipients,
      emailDetails: [
        { label: 'Leave Code', value: leave.leaveCode || '—' },
        { label: 'Applicant', value: `${leave.applicantName}${classSuffix}` },
        { label: 'Category', value: leave.category },
        { label: 'Dates', value: `${rangeStr} (${leave.totalDays} day(s))` },
        { label: 'Reason', value: leave.reason },
      ],
      metadata: {
        leaveId: idStr(leave),
        leaveCode: leave.leaveCode,
        applicantModel: leave.applicantModel,
        status: 'pending',
      },
    });
  } catch (err) {
    console.error('notifyLeaveApplied error:', err.message);
  }
}

/**
 * Fires when a leave request is approved or rejected (`reviewLeave`).
 * Notifies Applicant (+ Parent if student) and sends Attendance Sync alert when approved leave updates attendance.
 */
export async function notifyLeaveReviewed({
  schoolId,
  sessionId = null,
  actor = null,
  leave,
  syncResult = null,
}) {
  try {
    if (!leave) return;
    const settings = await getTenantNotificationSettings(schoolId);
    const modCfg = settings.notificationModuleSettings?.leave || {};
    if (modCfg.enabled === false) return;

    const status = String(leave.status || '').toLowerCase();
    const isApproved = status === 'approved';
    const startStr = formatDay(leave.startDate);
    const endStr = formatDay(leave.endDate);
    const rangeStr = startStr === endStr ? startStr : `${startStr} to ${endStr}`;
    const reviewerName = actor?.name || leave.reviewedBy?.name || 'Administrator';
    const remarksPart = leave.reviewRemarks ? ` Remarks: ${leave.reviewRemarks}` : '';

    const { applicant, parent } = await resolveLeaveApplicantRecipients(settings.schoolId, leave);

    if (modCfg.onReview !== false) {
      if (applicant) {
        await dispatchNotification({
          schoolId: settings.schoolId,
          sessionId: sessionId || leave.sessionId || null,
          module: 'leave',
          eventKey: isApproved ? 'leave.approved' : 'leave.rejected',
          type: 'leave',
          priority: isApproved ? 'normal' : 'high',
          title: `Leave ${isApproved ? 'Approved' : 'Rejected'} (${leave.leaveCode || 'Leave'})`,
          message: `Your ${leave.category} (${rangeStr}) was ${status} by ${reviewerName}.${remarksPart}`,
          actionUrl: '/leave',
          entityType: 'LeaveRequest',
          entityId: idStr(leave),
          actor,
          recipients: [applicant],
          emailDetails: [
            { label: 'Leave Code', value: leave.leaveCode || '—' },
            { label: 'Status', value: isApproved ? 'Approved' : 'Rejected' },
            { label: 'Category', value: leave.category },
            { label: 'Dates', value: `${rangeStr} (${leave.totalDays} day(s))` },
            { label: 'Reviewed By', value: reviewerName },
            ...(leave.reviewRemarks ? [{ label: 'Remarks', value: leave.reviewRemarks }] : []),
          ],
          metadata: {
            leaveId: idStr(leave),
            leaveCode: leave.leaveCode,
            status,
          },
        });
      }

      if (
        leave.applicantModel === 'Student' &&
        settings.notifyParentOnLeaveReview !== false &&
        parent
      ) {
        const parentEmail =
          parent.email &&
          parent.email.toLowerCase() !== String(applicant?.email || '').toLowerCase()
            ? parent.email
            : '';
        const parentPhone = parent.phone || '';
        if (parentEmail || parentPhone) {
          await dispatchNotification({
            schoolId: settings.schoolId,
            sessionId: sessionId || leave.sessionId || null,
            module: 'leave',
            eventKey: isApproved ? 'leave.approved' : 'leave.rejected',
            type: 'leave',
            priority: 'normal',
            title: `Student Leave ${isApproved ? 'Approved' : 'Rejected'}: ${leave.applicantName}`,
            message: `Dear ${parent.name}, the ${leave.category} request (${leave.leaveCode}) for ${leave.applicantName} (${rangeStr}) was ${status} by ${reviewerName}.${remarksPart}`,
            actionUrl: '/leave',
            entityType: 'LeaveRequest',
            entityId: idStr(leave),
            actor,
            recipients: [{ ...parent, email: parentEmail, phone: parentPhone }],
            channelsOverride: { inApp: false, push: false },
            emailDetails: [
              { label: 'Student', value: leave.applicantName },
              { label: 'Leave Code', value: leave.leaveCode || '—' },
              { label: 'Status', value: isApproved ? 'Approved' : 'Rejected' },
              { label: 'Dates', value: rangeStr },
              { label: 'Reviewed By', value: reviewerName },
            ],
          });
        }
      }
    }

    // 4th Leave Event: Approved leave auto-synced into Attendance record alert
    const syncedCount = syncResult?.syncedAttendanceIds?.length || 0;
    if (isApproved && syncedCount > 0 && modCfg.onAttendanceSync !== false) {
      const syncRecipients = [];
      if (applicant) syncRecipients.push(applicant);
      if (leave.applicantModel === 'Student') {
        const ct = await resolveClassTeacherRecipient(settings.schoolId, {
          sessionId: sessionId || leave.sessionId,
          classRoomId: leave.classRoomId,
          classId: leave.classId,
          className: leave.className,
          sectionName: leave.sectionName,
        });
        if (ct) syncRecipients.push(ct);
      }

      const actorIds = [idStr(actor?._id || actor?.id), idStr(actor?.profileId)].filter(Boolean);
      const uniqueTargets = dedupeRecipients(syncRecipients, actorIds);

      if (uniqueTargets.length > 0) {
        const syncStatusText = leave.isHalfDay ? 'Half Day' : 'Leave';
        await dispatchNotification({
          schoolId: settings.schoolId,
          sessionId: sessionId || leave.sessionId || null,
          module: 'leave',
          eventKey: 'leave.attendance_synced',
          type: 'leave',
          priority: 'normal',
          title: `Attendance Auto-Synced for Leave (${leave.leaveCode || 'Leave'})`,
          message: `${syncedCount} attendance record(s) for ${leave.applicantName} (${rangeStr}) were automatically updated to "${syncStatusText}".`,
          actionUrl: '/attendance',
          entityType: 'LeaveRequest',
          entityId: idStr(leave),
          actor,
          recipients: uniqueTargets,
          channelsOverride: { sms: false },
          emailDetails: [
            { label: 'Applicant', value: leave.applicantName },
            { label: 'Leave Code', value: leave.leaveCode || '—' },
            { label: 'Attendance Updated', value: `${syncedCount} sheet(s) marked as ${syncStatusText}` },
            { label: 'Dates', value: rangeStr },
          ],
          metadata: {
            leaveId: idStr(leave),
            syncedAttendanceCount: syncedCount,
          },
        });
      }
    }
  } catch (err) {
    console.error('notifyLeaveReviewed error:', err.message);
  }
}

/**
 * Fires when a leave request is cancelled (`cancelLeave`).
 * Notifies Class Teacher (if student), School Admins / Principal, and Applicant (if cancelled by another user).
 */
export async function notifyLeaveCancelled({
  schoolId,
  sessionId = null,
  actor = null,
  leave,
  hadAttendanceSync = false,
}) {
  try {
    if (!leave) return;
    const settings = await getTenantNotificationSettings(schoolId);
    const modCfg = settings.notificationModuleSettings?.leave || {};
    if (modCfg.enabled === false || modCfg.onCancel === false) return;

    const actorIds = [idStr(actor?._id || actor?.id), idStr(actor?.profileId)].filter(Boolean);
    const leaders = await resolveSchoolLeaders(
      settings.schoolId,
      ['super-admin', 'school-admin', 'principal', 'director'],
      actorIds
    );
    const targets = [...leaders];

    if (leave.applicantModel === 'Student') {
      const ct = await resolveClassTeacherRecipient(settings.schoolId, {
        sessionId: sessionId || leave.sessionId,
        classRoomId: leave.classRoomId,
        classId: leave.classId,
        className: leave.className,
        sectionName: leave.sectionName,
      });
      if (ct) targets.push(ct);
    }

    const { applicant } = await resolveLeaveApplicantRecipients(settings.schoolId, leave);
    if (applicant) targets.push(applicant);

    const recipients = dedupeRecipients(targets, actorIds);
    if (recipients.length === 0) return;

    const startStr = formatDay(leave.startDate);
    const endStr = formatDay(leave.endDate);
    const rangeStr = startStr === endStr ? startStr : `${startStr} to ${endStr}`;
    const actorName = actor?.name || actor?.username || 'User';
    const revertNote = hadAttendanceSync
      ? ' Previously synced attendance records have been reverted.'
      : '';

    await dispatchNotification({
      schoolId: settings.schoolId,
      sessionId: sessionId || leave.sessionId || null,
      module: 'leave',
      eventKey: 'leave.cancelled',
      type: 'leave',
      priority: 'normal',
      title: `Leave Cancelled (${leave.leaveCode || 'Leave'})`,
      message: `${leave.category} for ${leave.applicantName} (${rangeStr}) was cancelled by ${actorName}.${revertNote}`,
      actionUrl: '/leave',
      entityType: 'LeaveRequest',
      entityId: idStr(leave),
      actor,
      recipients,
      emailDetails: [
        { label: 'Leave Code', value: leave.leaveCode || '—' },
        { label: 'Applicant', value: leave.applicantName },
        { label: 'Category', value: leave.category },
        { label: 'Dates', value: rangeStr },
        { label: 'Cancelled By', value: actorName },
        ...(hadAttendanceSync ? [{ label: 'Attendance Sync', value: 'Reverted' }] : []),
      ],
      metadata: {
        leaveId: idStr(leave),
        leaveCode: leave.leaveCode,
        hadAttendanceSync,
      },
    });
  } catch (err) {
    console.error('notifyLeaveCancelled error:', err.message);
  }
}
