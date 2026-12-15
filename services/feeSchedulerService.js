import { checkFallback } from '../config/db.js';
import FeeInvoice from '../models/FeeInvoice.js';
import Setting from '../models/Setting.js';
import tenantContext from '../utils/tenantContext.js';
import { FallbackDb } from './dbFallback.js';
import { writeProcurement } from './procurementStore.js';
import { dispatchFeeAlertSafe } from './financeOperationsService.js';
import { FINANCE_COLLECTIONS } from './financeBillingService.js';
import { normalizeGlobalPolicies } from './paymentConfigService.js';
import {
  computeLateFineAmount,
  idOf,
  recomputeInvoiceRollup,
  roundMoney,
} from './financeHelpers.js';

const mongoUnavailable = () =>
  checkFallback() && Boolean(process.env.MONGODB_URI?.trim());

export async function reconcileSchoolOverdueAndReminders(schoolId, { now = new Date() } = {}) {
  const cleanSchool = String(schoolId || '').trim().toUpperCase();
  if (!cleanSchool) return;

  const settings = checkFallback()
    ? FallbackDb.getSettings() || {}
    : (await Setting.findOne({ schoolId: cleanSchool }).lean()) || {};
  const policies = normalizeGlobalPolicies(settings);

  const reminderList = [];

  await writeProcurement({ schoolId: cleanSchool }, FINANCE_COLLECTIONS, async (store) => {
    const activeSession = await store.one('academicSessions', { isCurrent: true });
    if (!activeSession) return;
    const sessionId = idOf(activeSession);

    const [invoices, plans, classStructures, students] = await Promise.all([
      store.find('feeInvoices', { sessionId }),
      store.find('studentFeePlans', { sessionId }),
      store.find('classFeeStructures', { sessionId }),
      store.find('students'),
    ]);

    const planByStudent = new Map(plans.map((p) => [String(p.studentId), p]));
    const structByClass = new Map(classStructures.map((cs) => [cs.className, cs]));
    const studentById = new Map(students.map((s) => [idOf(s), s]));
    const dayKey = now.toISOString().slice(0, 10);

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

      const rolled = recomputeInvoiceRollup(updatedInv);
      if (changed || rolled.status !== inv.status) {
        await store.update('feeInvoices', idOf(inv), { ...rolled, fineLastAssessedAt: now });
      }

      if (policies.enableAutoReminder && rolled.dueDate) {
        const diffDays = Math.round(
          (new Date(rolled.dueDate).setUTCHours(0, 0, 0, 0) - new Date(now).setUTCHours(0, 0, 0, 0)) /
            (24 * 60 * 60 * 1000)
        );
        const beforeTriggers = policies.reminderScheduleDaysBefore || [7, 3, 1];
        const overdueTriggers = policies.overdueEscalationDays || [1, 7, 15, 30];

        const shouldNotifyBefore = diffDays > 0 && beforeTriggers.includes(diffDays);
        const shouldNotifyOverdue = diffDays < 0 && overdueTriggers.includes(Math.abs(diffDays));

        if ((shouldNotifyBefore || shouldNotifyOverdue) && rolled.metadata?.lastReminderDay !== dayKey) {
          const student = studentById.get(String(rolled.studentId));
          if (student) {
            reminderList.push({
              student,
              invoice: rolled,
              isOverdue: shouldNotifyOverdue,
              diffDays,
            });
          }
        }
      }
    }
  });

  const cur = policies.currencySymbol || '₹';
  for (const item of reminderList) {
    const recipients = [
      { userId: item.student.user, profileId: idOf(item.student), email: item.student.email, phone: item.student.contactNumber },
      { email: item.student.parentEmail, phone: item.student.parentContact },
    ];
    await dispatchFeeAlertSafe({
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
  }
}

export async function runFeeSchedulerTick({ now = new Date() } = {}) {
  if (mongoUnavailable()) return;
  try {
    const schoolIds = new Set();
    if (checkFallback()) {
      const invs = FallbackDb.findAll ? FallbackDb.findAll('feeInvoices') : FallbackDb.find('feeInvoices') || [];
      for (const inv of invs) {
        if (!['voided', 'paid'].includes(inv.status)) {
          schoolIds.add(String(inv.schoolId || 'IQRA_P01001').trim().toUpperCase());
        }
      }
    } else {
      const open = await FeeInvoice.find({ status: { $in: ['unpaid', 'partial', 'overdue'] } })
        .setOptions({ skipTenantFilter: true })
        .select('schoolId')
        .lean()
        .catch(() => []);
      for (const row of open) {
        if (row?.schoolId) schoolIds.add(String(row.schoolId).trim().toUpperCase());
      }
    }

    for (const sid of schoolIds) {
      await tenantContext
        .run({ schoolId: sid }, async () => {
          await reconcileSchoolOverdueAndReminders(sid, { now });
        })
        .catch((err) => {
          console.error(`Fee scheduler error for ${sid}:`, err.message);
        });
    }
  } catch (err) {
    console.error('runFeeSchedulerTick error:', err.message);
  }
}

let feeSchedulerTimer = null;

export function startFeeSchedulerJob() {
  if (feeSchedulerTimer) return feeSchedulerTimer;
  // Run once 15s after boot and every 6 hours cleanly
  const initial = setTimeout(() => {
    void runFeeSchedulerTick();
  }, 15000);
  if (typeof initial.unref === 'function') initial.unref();

  feeSchedulerTimer = setInterval(() => {
    void runFeeSchedulerTick();
  }, 6 * 60 * 60 * 1000);
  if (typeof feeSchedulerTimer.unref === 'function') feeSchedulerTimer.unref();
  return feeSchedulerTimer;
}
