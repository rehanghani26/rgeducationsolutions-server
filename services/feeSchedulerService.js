import { checkFallback } from '../config/db.js';
import FeeInvoice from '../models/FeeInvoice.js';
import { FallbackDb } from './dbFallback.js';
import { isSchedulerDatabaseUnavailable, runSchoolScheduledJob } from './schedulerSettingsService.js';
import { writeProcurement } from './procurementStore.js';
import { dispatchFeeAlertSafe } from './financeOperationsService.js';
import { FINANCE_COLLECTIONS } from './financeBillingService.js';
import { normalizeGlobalPolicies, readPaymentSettings } from './paymentConfigService.js';
import { emailPeriods } from './schoolEmailService.js';
import { loadVerifiedEmailSet } from './emailVerificationService.js';
import { normalizeEmail } from '../utils/commonUtil.js';
import {
  computeLateFineAmount,
  idOf,
  recomputeInvoiceRollup,
  roundMoney,
} from './financeHelpers.js';

export async function reconcileSchoolOverdueAndReminders(schoolId, { now = new Date() } = {}) {
  const cleanSchool = String(schoolId || '').trim().toUpperCase();
  if (!cleanSchool) return;

  const settings = await readPaymentSettings({ schoolId: cleanSchool });
  const policies = normalizeGlobalPolicies(settings);
  const dayKey = emailPeriods(now).day;

  const reminderList = await writeProcurement({ schoolId: cleanSchool }, FINANCE_COLLECTIONS, async (store) => {
    const reminders = [];
    const activeSession = await store.one('academicSessions', { isCurrent: true });
    if (!activeSession) return reminders;
    const sessionId = idOf(activeSession);

    const [invoices, plans, classStructures, students] = await Promise.all([
      store.find('feeInvoices', { sessionId }),
      store.find('studentFeePlans', { sessionId }),
      store.find('classFeeStructures', { sessionId }),
      store.find('students'),
    ]);
    // Load the current session's invoices and their student and class fee rules.

    const planByStudent = new Map(plans.map((p) => [String(p.studentId), p]));
    const structByClass = new Map(classStructures.map((cs) => [cs.className, cs]));
    const studentById = new Map(students.map((s) => [idOf(s), s]));

    for (const inv of invoices) {
      if (['voided', 'paid', 'pending_clearance'].includes(inv.status) || Number(inv.balanceDue || 0) <= 0) {
        continue;
      }

      const plan = planByStudent.get(String(inv.studentId));
      const classStruct = structByClass.get(inv.className);
      const fineAllowed = !plan?.fineFrozenUntil || new Date(plan.fineFrozenUntil) <= now;
      let updatedInv = { ...inv, items: (inv.items || []).map((i) => ({ ...i })) };
      let changed = false;

      if (fineAllowed) {
        const fineAmt = computeLateFineAmount(updatedInv, policies, classStruct?.lateFineOverride, now);
        const existingIdx = updatedInv.items.findIndex(
          (i) => !i.isVoided && i.itemKey === 'fine:LATE_FINE'
        );
        if (fineAmt > 0) {
          if (existingIdx >= 0 && Number(updatedInv.items[existingIdx].paidAmount || 0) === 0) {
            if (Number(updatedInv.items[existingIdx].baseAmount || 0) < fineAmt) {
              updatedInv.items[existingIdx].baseAmount = fineAmt;
              changed = true;
            }
          } else if (existingIdx < 0) {
            updatedInv.items.push({
              itemKey: 'fine:LATE_FINE',
              feeHeadCode: 'LATE_FINE',
              feeHeadName: 'Late Payment Fine',
              category: 'fine',
              accountingType: 'fine',
              sourceModule: 'custom',
              sourceRefId: 'scheduled_fine',
              description: 'Overdue late payment fine',
              baseAmount: fineAmt,
              discountAmount: 0,
              taxAmount: 0,
              taxRate: 0,
              fineAmount: 0,
              netAmount: fineAmt,
              paidAmount: 0,
              waivedAmount: 0,
              balanceDue: fineAmt,
              isRefundable: false,
              isDiscountable: false,
              allowPartialPayment: false,
              allocationPriority: 2,
            });
            changed = true;
          }
        }
      }
      // Increase or add a late fine only when the fee rules and student plan allow it.

      const rolled = recomputeInvoiceRollup(updatedInv);
      if (changed || rolled.status !== inv.status) {
        await store.update('feeInvoices', idOf(inv), { ...rolled, fineLastAssessedAt: now });
      }
      // Recalculate the invoice balance and status after applying the fine.

      if (policies.enableAutoReminder && rolled.dueDate) {
        const diffDays = Math.round(
          (new Date(rolled.dueDate).setUTCHours(0, 0, 0, 0) - new Date(now).setUTCHours(0, 0, 0, 0)) /
            (24 * 60 * 60 * 1000)
        );
        const beforeTriggers = policies.reminderScheduleDaysBefore || [7, 3, 1];
        const overdueTriggers = policies.overdueEscalationDays || [1, 7, 15, 30];

        const shouldNotifyBefore = diffDays > 0 && beforeTriggers.includes(diffDays);
        const shouldNotifyOverdue = diffDays < 0 && overdueTriggers.includes(Math.abs(diffDays));

        if ((shouldNotifyBefore || shouldNotifyOverdue) && rolled.lastReminderDay !== dayKey) {
          const student = studentById.get(String(rolled.studentId));
          if (student) {
            // Reserve today's reminder before sending to prevent duplicates on repeated runs.
            await store.update('feeInvoices', idOf(inv), {
              lastReminderDay: dayKey,
            });
            reminders.push({
              student,
              invoice: rolled,
              isOverdue: shouldNotifyOverdue,
              diffDays,
            });
          }
        }
      }
    }
    return reminders;
  });
  // Return reminders from the transaction so a transaction retry cannot duplicate the list.

  const cur = policies.currencySymbol || '₹';
  const candidateEmails = reminderList.flatMap((item) => [
    item.student?.isEmailVerified ? item.student?.email : '',
    item.student?.parentEmail || '',
  ]);
  const verifiedEmails = await loadVerifiedEmailSet(cleanSchool, candidateEmails);

  for (const item of reminderList) {
    const studentEmail = normalizeEmail(item.student?.email);
    const parentEmail = normalizeEmail(item.student?.parentEmail);
    const recipients = [
      {
        userId: item.student.user,
        profileId: idOf(item.student),
        ...(item.student.isEmailVerified === true && verifiedEmails.has(studentEmail) ? { email: studentEmail } : {}),
        phone: item.student.contactNumber,
      },
      ...(parentEmail && verifiedEmails.has(parentEmail)
        ? [{ email: parentEmail, phone: item.student.parentContact }]
        : item.student.parentContact
          ? [{ phone: item.student.parentContact }]
          : []),
    ];
    const dispatched = await dispatchFeeAlertSafe({
      schoolId: cleanSchool,
      sessionId: item.invoice.sessionId,
      eventKey: item.isOverdue ? 'fees.overdue_alert' : 'fees.due_reminder',
      priority: item.isOverdue ? 'high' : 'normal',
      title: item.isOverdue
        ? `Overdue Fee Alert — ${item.invoice.invoiceNumber}`
        : `Upcoming Fee Due in ${item.diffDays} day(s) — ${item.invoice.invoiceNumber}`,
      message: `${item.student.name} has ${cur}${roundMoney(item.invoice.balanceDue)} balance on ${item.invoice.title}.`,
      actionUrl: `/students/${idOf(item.student)}?tab=fees`,
      entityId: idOf(item.invoice),
      recipients,
    });
    if (!dispatched) {
      await writeProcurement({ schoolId: cleanSchool }, ['feeInvoices'], async (store) => {
        const invoice = await store.get('feeInvoices', idOf(item.invoice));
        if (invoice?.lastReminderDay === dayKey) {
          await store.update('feeInvoices', idOf(invoice), { lastReminderDay: '' });
        }
      });
      console.warn(`Fee reminder dispatch incomplete for ${cleanSchool} invoice ${idOf(item.invoice)}; will retry on next scheduled run.`);
    }
    // Leave already-dispatched invoices reserved and allow the scheduler interval to finish cleanly without a 30s retry storm.
  }
}
export async function runFeeSchedulerTick({ now = new Date() } = {}) {
  if (isSchedulerDatabaseUnavailable()) return;
  try {
    const schoolIds = new Set();
    if (checkFallback()) {
      const invs = FallbackDb.find('feeInvoices');
      for (const inv of invs) {
        if (!['voided', 'paid'].includes(inv.status)) {
          schoolIds.add(String(inv.schoolId || 'IQRA_P01001').trim().toUpperCase());
        }
      }
    } else {
      const open = await FeeInvoice.distinct('schoolId', { status: { $in: ['unpaid', 'partial', 'overdue'] } });
      for (const schoolId of open) {
        if (schoolId) schoolIds.add(String(schoolId).trim().toUpperCase());
      }
    }

    for (const sid of schoolIds) {
      await runSchoolScheduledJob(sid, 'fees', now, () =>
        reconcileSchoolOverdueAndReminders(sid, { now })
      );
    }
    // Only run fee assessment and reminder work when the school's configured interval is due.
  } catch (err) {
    console.error('runFeeSchedulerTick error:', err.message);
  }
}
