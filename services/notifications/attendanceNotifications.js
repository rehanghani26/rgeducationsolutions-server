import {
  dispatchNotification,
  getTenantNotificationSettings,
} from '../notificationService.js';
import {
  resolveSchoolLeaders,
  resolveStudentRecipients,
  resolveTeacherRecipients,
} from './recipientResolver.js';

const idStr = (val) => String(val?._id || val?.id || val || '').trim();

const normalizeStatus = (raw) =>
  String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');

const ALERT_STATUSES = new Set(['absent', 'late']);

const statusLabel = (s) => (s === 'late' ? 'Late' : 'Absent');

/**
 * Triggers modular attendance notifications when attendance is created or updated.
 * Only notifies on 'absent' or 'late' statuses (and only for changed entries during updates).
 */
export async function notifyAttendanceRecorded({
  schoolId,
  sessionId = null,
  actor = null,
  record,
  previousRecord = null,
}) {
  try {
    if (!record) return;

    const settings = await getTenantNotificationSettings(schoolId);
    const modCfg = settings.notificationModuleSettings?.attendance || {};
    if (modCfg.enabled === false) return;

    const type = String(record.type || 'student').toLowerCase();
    const members = record.students || record.records || record.attendance || [];
    if (!Array.isArray(members) || members.length === 0) return;

    const prevStatusById = new Map();
    if (previousRecord) {
      const prevMembers =
        previousRecord.students || previousRecord.records || previousRecord.attendance || [];
      for (const item of prevMembers) {
        const mid = idStr(item.studentId || item.memberId || item.id || item._id);
        if (mid) prevStatusById.set(mid, normalizeStatus(item.status));
      }
    }

    const flagged = members.filter((item) => {
      const st = normalizeStatus(item.status);
      if (!ALERT_STATUSES.has(st)) return false;
      if (!previousRecord) return true;
      const mid = idStr(item.studentId || item.memberId || item.id || item._id);
      const prev = prevStatusById.get(mid);
      return prev !== st;
    });

    if (flagged.length === 0) return;

    const dateLabel =
      record.attendanceDateKey ||
      (record.date ? new Date(record.date).toISOString().split('T')[0] : new Date().toISOString().split('T')[0]);
    const classOrDept =
      record.classSection ||
      [record.className, record.sectionName].filter(Boolean).join(' - ') ||
      (type === 'teacher' ? 'Teaching Staff' : 'Class');
    const actorName = actor?.name || actor?.username || record.takenBy?.name || 'Teacher';

    if (type === 'student') {
      if (modCfg.studentAbsentOrLate === false) return;

      const studentIds = flagged.map((m) => idStr(m.studentId || m.memberId || m.id || m._id));
      const resolvedMap = await resolveStudentRecipients(settings.schoolId, studentIds);

      for (const item of flagged) {
        const sid = idStr(item.studentId || item.memberId || item.id || item._id);
        const st = normalizeStatus(item.status);
        const label = statusLabel(st);
        const resolved = resolvedMap.get(sid);
        const studentName = item.name || resolved?.studentRecipient?.name || 'Student';
        const remarksPart = item.remarks ? ` Remarks: ${item.remarks}.` : '';

        // 1. Student In-App + Push + Student Email
        if (resolved?.studentRecipient) {
          await dispatchNotification({
            schoolId: settings.schoolId,
            sessionId,
            module: 'attendance',
            eventKey: st === 'late' ? 'attendance.student.late' : 'attendance.student.absent',
            type: 'attendance',
            priority: st === 'absent' ? 'high' : 'normal',
            title: `Attendance Alert: Marked ${label}`,
            message: `${studentName}, you were marked ${label} for ${classOrDept} on ${dateLabel} (by ${actorName}).${remarksPart}`,
            actionUrl: '/attendance',
            entityType: 'Attendance',
            entityId: idStr(record),
            actor,
            recipients: [resolved.studentRecipient],
            emailDetails: [
              { label: 'Student', value: studentName },
              { label: 'Class / Section', value: classOrDept },
              { label: 'Date', value: dateLabel },
              { label: 'Status', value: label },
              { label: 'Recorded By', value: actorName },
              ...(item.remarks ? [{ label: 'Remarks', value: item.remarks }] : []),
            ],
            metadata: {
              attendanceId: idStr(record),
              date: dateLabel,
              status: st,
              className: record.className || '',
              sectionName: record.sectionName || '',
              studentId: sid,
            },
          });
        }

        // 2. Parent External Email + AWS SNS SMS (parent portal login is disabled)
        if (settings.notifyParentOnAbsence !== false && resolved?.parentRecipient) {
          const parentEmail =
            resolved.parentRecipient.email &&
            resolved.parentRecipient.email.toLowerCase() !==
              String(resolved.studentRecipient?.email || '').toLowerCase()
              ? resolved.parentRecipient.email
              : '';
          const parentPhone = resolved.parentRecipient.phone || '';

          if (parentEmail || parentPhone) {
            await dispatchNotification({
              schoolId: settings.schoolId,
              sessionId,
              module: 'attendance',
              eventKey: st === 'late' ? 'attendance.student.late' : 'attendance.student.absent',
              type: 'attendance',
              priority: st === 'absent' ? 'high' : 'normal',
              title: `Parent Alert: ${studentName} Marked ${label}`,
              message: `Dear ${resolved.parentRecipient.name}, your ward ${studentName} (${classOrDept}) was marked ${label} on ${dateLabel}.${remarksPart}`,
              actionUrl: '/attendance',
              entityType: 'Attendance',
              entityId: idStr(record),
              actor,
              recipients: [
                {
                  ...resolved.parentRecipient,
                  email: parentEmail,
                  phone: parentPhone,
                },
              ],
              channelsOverride: { inApp: false, push: false },
              emailDetails: [
                { label: 'Student', value: studentName },
                { label: 'Class / Section', value: classOrDept },
                { label: 'Date', value: dateLabel },
                { label: 'Attendance Status', value: label },
                ...(item.remarks ? [{ label: 'Remarks', value: item.remarks }] : []),
              ],
            });
          }
        }
      }
      return;
    }

    // Staff / Teacher attendance
    if (type === 'teacher') {
      if (modCfg.staffAbsentOrLate === false) return;

      const teacherIds = flagged.map((m) => idStr(m.studentId || m.memberId || m.id || m._id));
      const resolvedMap = await resolveTeacherRecipients(settings.schoolId, teacherIds);

      for (const item of flagged) {
        const tid = idStr(item.studentId || item.memberId || item.id || item._id);
        const st = normalizeStatus(item.status);
        const label = statusLabel(st);
        const resolved = resolvedMap.get(tid);
        const staffName = item.name || resolved?.recipient?.name || 'Staff Member';
        const remarksPart = item.remarks ? ` Remarks: ${item.remarks}.` : '';

        if (resolved?.recipient) {
          await dispatchNotification({
            schoolId: settings.schoolId,
            sessionId,
            module: 'attendance',
            eventKey: st === 'late' ? 'attendance.staff.late' : 'attendance.staff.absent',
            type: 'attendance',
            priority: st === 'absent' ? 'high' : 'normal',
            title: `Staff Attendance Alert: Marked ${label}`,
            message: `${staffName}, your attendance for ${dateLabel} (${classOrDept}) was recorded as ${label} by ${actorName}.${remarksPart}`,
            actionUrl: '/attendance',
            entityType: 'Attendance',
            entityId: idStr(record),
            actor,
            recipients: [resolved.recipient],
            emailDetails: [
              { label: 'Staff Member', value: staffName },
              { label: 'Department', value: record.sectionName || 'All Departments' },
              { label: 'Date', value: dateLabel },
              { label: 'Status', value: label },
              { label: 'Recorded By', value: actorName },
            ],
            metadata: {
              attendanceId: idStr(record),
              date: dateLabel,
              status: st,
              staffId: tid,
            },
          });
        }
      }

      // Leadership summary alert for staff absences/late marks
      const actorId = idStr(actor?._id || actor?.id);
      const leaders = await resolveSchoolLeaders(
        settings.schoolId,
        ['super-admin', 'school-admin', 'principal', 'director'],
        actorId ? [actorId] : []
      );
      if (leaders.length > 0) {
        const summaryNames = flagged
          .slice(0, 6)
          .map((m) => `${m.name || 'Staff'} (${statusLabel(normalizeStatus(m.status))})`)
          .join(', ');
        const extra = flagged.length > 6 ? ` +${flagged.length - 6} more` : '';

        await dispatchNotification({
          schoolId: settings.schoolId,
          sessionId,
          module: 'attendance',
          eventKey: 'attendance.staff.summary',
          type: 'attendance',
          priority: 'normal',
          title: `Staff Attendance Alert (${dateLabel})`,
          message: `${flagged.length} staff member(s) marked Absent/Late on ${dateLabel}: ${summaryNames}${extra}.`,
          actionUrl: '/attendance',
          entityType: 'Attendance',
          entityId: idStr(record),
          actor,
          recipients: leaders,
          emailDetails: [
            { label: 'Department', value: record.sectionName || 'All Departments' },
            { label: 'Date', value: dateLabel },
            { label: 'Affected Staff', value: `${summaryNames}${extra}` },
            { label: 'Recorded By', value: actorName },
          ],
          metadata: {
            attendanceId: idStr(record),
            date: dateLabel,
            flaggedCount: flagged.length,
          },
        });
      }
    }
  } catch (err) {
    console.error('notifyAttendanceRecorded error:', err.message);
  }
}
