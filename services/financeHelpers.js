import crypto from 'crypto';
import mongoose from 'mongoose';
import { gradeByValue } from '../utils/academicClass.js';
import { getAcademicScope } from '../utils/academicScope.js';
import { getSchool } from './procurementStore.js';

export const idOf = (value) => String(value?._id || value?.id || value || '');

export const roundMoney = (val) => {
  const num = Number(val);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
};

export function cleanText(value, max = 200) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, max);
}

export function nonNegativeMoney(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return roundMoney(n);
}

export function buildSequenceNumber(prefix = 'INV', existingDocs = [], field = 'invoiceNumber') {
  const year = new Date().getFullYear();
  const safePrefix = String(prefix || 'INV').toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  const regex = new RegExp(`^${safePrefix}-${year}-(\\d+)$`);
  let maxSeq = 0;
  for (const doc of existingDocs || []) {
    const val = String(doc?.[field] || '');
    const m = val.match(regex);
    if (m) {
      maxSeq = Math.max(maxSeq, Number(m[1]) || 0);
    }
  }
  const next = maxSeq + 1;
  return `${safePrefix}-${year}-${String(next).padStart(4, '0')}`;
}

export function createReceiptVerificationToken() {
  return crypto.randomBytes(16).toString('hex');
}

export function monthKeyFromDate(date) {
  const d = new Date(date);
  if (!Number.isFinite(d.getTime())) return '';
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export function listSessionMonths(startDate, endDate) {
  const start = new Date(startDate || new Date(new Date().getFullYear(), 3, 1));
  const end = new Date(endDate || new Date(start.getFullYear() + 1, 2, 31));
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end < start) {
    return [];
  }
  const months = [];
  let cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
  const last = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1));
  let guard = 0;
  while (cursor <= last && guard < 24) {
    const year = cursor.getUTCFullYear();
    const monthNum = cursor.getUTCMonth() + 1;
    const daysInMonth = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
    const label = cursor.toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
    months.push({
      key: `${year}-${String(monthNum).padStart(2, '0')}`,
      year,
      monthNum,
      daysInMonth,
      label,
      index: months.length,
    });
    cursor = new Date(Date.UTC(year, cursor.getUTCMonth() + 1, 1));
    guard += 1;
  }
  return months;
}

export function dueDateForMonth(year, monthNum, dayOfMonth = 10) {
  const daysInMonth = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
  const clampedDay = Math.min(Math.max(1, Number(dayOfMonth) || 10), daysInMonth);
  return new Date(Date.UTC(year, monthNum - 1, clampedDay, 12, 0, 0));
}

export function prorateMonthlyAmount(baseMonthly, {
  policy = 'half_month_cutoff',
  year,
  monthNum,
  joinDate = null,
  leaveDate = null,
}) {
  const monthly = roundMoney(baseMonthly);
  if (monthly <= 0) return 0;

  const monthStart = new Date(Date.UTC(year, monthNum - 1, 1));
  const daysInMonth = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
  const monthEnd = new Date(Date.UTC(year, monthNum - 1, daysInMonth, 23, 59, 59, 999));

  const join = joinDate ? new Date(joinDate) : null;
  const leave = leaveDate ? new Date(leaveDate) : null;

  if (join && join > monthEnd) return 0;
  if (leave && leave < monthStart) return 0;

  const startDay = join && join > monthStart ? join.getUTCDate() : 1;
  const endDay = leave && leave < monthEnd ? leave.getUTCDate() : daysInMonth;

  if (endDay < startDay) return 0;
  if (startDay === 1 && endDay === daysInMonth) return monthly;

  if (policy === 'full_month') return monthly;

  if (policy === 'exact_days') {
    const activeDays = endDay - startDay + 1;
    return roundMoney((monthly * activeDays) / daysInMonth);
  }

  // Default: half_month_cutoff
  if (startDay > 1 && endDay === daysInMonth) {
    return roundMoney(startDay <= 15 ? monthly : monthly * 0.5);
  }
  if (startDay === 1 && endDay < daysInMonth) {
    return roundMoney(endDay <= 15 ? monthly * 0.5 : monthly);
  }
  const activeDays = endDay - startDay + 1;
  return roundMoney(activeDays <= 15 ? monthly * 0.5 : monthly);
}

export function resolveInvoiceStatus(invoice) {
  if (invoice.status === 'voided' || invoice.voidedAt) return 'voided';
  const balance = roundMoney(invoice.balanceDue);
  const pendingClearance = roundMoney(invoice.pendingClearanceAmount);
  const paid = roundMoney(invoice.paidAmount);
  if (balance <= 0.01 && pendingClearance <= 0.01) return 'paid';
  if (balance <= 0.01 && pendingClearance > 0.01) return 'pending_clearance';
  const graceMs = Number(invoice.graceDays || 0) * 24 * 60 * 60 * 1000;
  const due = new Date(invoice.dueDate);
  if (Number.isFinite(due.getTime()) && Date.now() > due.getTime() + graceMs) {
    return 'overdue';
  }
  if (paid > 0 || pendingClearance > 0) return 'partial';
  return 'unpaid';
}

export function recomputeInvoiceItem(item) {
  const base = roundMoney(item.baseAmount || 0);
  const discount = Math.min(base, roundMoney(item.discountAmount || 0));
  const taxRate = Number(item.taxRate || 0);
  const taxable = Math.max(0, base - discount);
  const computedTax =
    taxRate > 0 ? roundMoney((taxable * taxRate) / 100) : roundMoney(item.taxAmount || 0);
  const fine = roundMoney(item.fineAmount || 0);
  const net = roundMoney(taxable + computedTax + fine);
  const paid = roundMoney(item.paidAmount || 0);
  const waived = roundMoney(item.waivedAmount || 0);
  const balanceDue = item.isVoided ? 0 : roundMoney(Math.max(0, net - paid - waived));
  return {
    ...item,
    baseAmount: base,
    discountAmount: discount,
    taxAmount: computedTax,
    fineAmount: fine,
    netAmount: net,
    paidAmount: paid,
    waivedAmount: waived,
    balanceDue,
  };
}

export function recomputeInvoiceRollup(invoice, { preserveStatusIfVoided = true } = {}) {
  const activeItems = (invoice.items || []).map(recomputeInvoiceItem);
  const live = activeItems.filter((it) => !it.isVoided);

  const subtotal = roundMoney(live.reduce((s, it) => s + Number(it.baseAmount || 0), 0));
  const totalDiscount = roundMoney(live.reduce((s, it) => s + Number(it.discountAmount || 0), 0));
  const totalTax = roundMoney(live.reduce((s, it) => s + Number(it.taxAmount || 0), 0));
  const totalFine = roundMoney(live.reduce((s, it) => s + Number(it.fineAmount || 0), 0));
  const grandTotal = roundMoney(live.reduce((s, it) => s + Number(it.netAmount || 0), 0));
  const paidAmount = roundMoney(live.reduce((s, it) => s + Number(it.paidAmount || 0), 0));
  const waivedAmount = roundMoney(live.reduce((s, it) => s + Number(it.waivedAmount || 0), 0));
  const balanceDue = roundMoney(
    live.reduce((s, it) => s + Math.max(0, Number(it.balanceDue || 0)), 0)
  );

  const next = {
    ...invoice,
    items: activeItems,
    subtotal,
    totalDiscount,
    totalTax,
    totalFine,
    grandTotal,
    paidAmount,
    waivedAmount,
    balanceDue,
  };

  if (preserveStatusIfVoided && next.status === 'voided') {
    next.balanceDue = 0;
    return next;
  }
  if (!live.length && activeItems.length > 0 && activeItems.every((i) => i.isVoided)) {
    next.status = 'voided';
    next.balanceDue = 0;
    return next;
  }

  next.status = resolveInvoiceStatus(next);
  return next;
}

export function computeLateFineAmount(invoice, globalPolicies = {}, classOverride = null, now = new Date()) {
  if (!invoice || invoice.status === 'voided' || invoice.status === 'paid') return 0;
  const effectivePolicy = classOverride?.enabled ? classOverride.policy : globalPolicies.lateFeePolicy;
  if (!effectivePolicy || effectivePolicy === 'None') return 0;

  const due = new Date(invoice.dueDate);
  if (!Number.isFinite(due.getTime())) return 0;

  const graceDays = Number(invoice.graceDays ?? globalPolicies.invoiceGraceDays ?? 7);
  const cutoff = due.getTime() + graceDays * 24 * 60 * 60 * 1000;
  if (now.getTime() <= cutoff) return 0;

  const overdueDays = Math.max(1, Math.floor((now.getTime() - cutoff) / (24 * 60 * 60 * 1000)));
  const overduePrincipal = roundMoney(
    (invoice.items || [])
      .filter((it) => !it.isVoided && it.accountingType !== 'fine' && Number(it.balanceDue) > 0)
      .reduce((sum, it) => sum + Number(it.balanceDue || 0), 0)
  );
  if (overduePrincipal <= 0) return 0;

  let rawFine = 0;
  const configuredAmount = Number(
    classOverride?.enabled ? classOverride.amount : globalPolicies.lateFeeAmount ?? 0
  );

  switch (effectivePolicy) {
    case 'Flat Fee':
      rawFine = configuredAmount;
      break;
    case 'Percentage': {
      const pct = Number(
        classOverride?.enabled
          ? classOverride.amount
          : globalPolicies.lateFeesPercentage ?? globalPolicies.lateFeeAmount ?? 0
      );
      rawFine = (overduePrincipal * pct) / 100;
      break;
    }
    case 'Per Day':
      rawFine = configuredAmount * overdueDays;
      break;
    case 'Slab Based': {
      const slabs = Array.isArray(globalPolicies.lateFeeSlabs) ? globalPolicies.lateFeeSlabs : [];
      const matched = slabs.find(
        (s) => overdueDays >= Number(s.fromDay || 1) && (s.toDay == null || overdueDays <= Number(s.toDay))
      );
      if (matched) {
        rawFine =
          matched.type === 'percentage'
            ? (overduePrincipal * Number(matched.amount || 0)) / 100
            : Number(matched.amount || 0);
      } else {
        rawFine = configuredAmount;
      }
      break;
    }
    default:
      rawFine = 0;
  }

  const maxCap = Number(
    classOverride?.enabled
      ? classOverride.maxCapAmount ?? globalPolicies.lateFeeMaxCap ?? 1000
      : globalPolicies.lateFeeMaxCap ?? 1000
  );
  const maxPct = Number(globalPolicies.lateFeeMaxPercentage ?? 25);

  let capped = Math.max(0, rawFine);
  if (maxCap > 0) capped = Math.min(capped, maxCap);
  if (maxPct > 0) capped = Math.min(capped, (overduePrincipal * maxPct) / 100);
  return roundMoney(capped);
}

const DEFAULT_ALLOC_ORDER = ['arrears', 'fine', 'school', 'hostel', 'transport', 'other'];

export function bucketForInvoiceItem(item, invoiceType = 'regular') {
  if (item.sourceModule === 'arrears' || invoiceType === 'arrears') return 'arrears';
  if (item.accountingType === 'fine' || item.sourceModule === 'cheque_bounce' || item.category === 'fine') {
    return 'fine';
  }
  if (item.sourceModule === 'hostel' || item.category === 'hostel') return 'hostel';
  if (item.sourceModule === 'transport' || item.category === 'transport') return 'transport';
  if (
    item.sourceModule === 'class_structure' ||
    ['academic', 'admission', 'exam'].includes(item.category)
  ) {
    return 'school';
  }
  return 'other';
}

export function allocatePaymentAmount(
  invoices = [],
  totalToApply = 0,
  {
    selectedInvoiceIds = [],
    selectedItemKeys = [],
    allocationOrder = DEFAULT_ALLOC_ORDER,
  } = {}
) {
  let remaining = roundMoney(totalToApply);
  const orderMap = new Map(
    (allocationOrder?.length ? allocationOrder : DEFAULT_ALLOC_ORDER).map((b, idx) => [b, idx])
  );
  const invSet = selectedInvoiceIds?.length ? new Set(selectedInvoiceIds.map(String)) : null;
  const itemKeySet = selectedItemKeys?.length ? new Set(selectedItemKeys.map(String)) : null;

  const candidates = [];
  for (const inv of invoices) {
    if (!inv || inv.status === 'voided' || Number(inv.balanceDue || 0) <= 0) continue;
    const invId = idOf(inv);
    if (invSet && !invSet.has(invId)) continue;

    for (const item of inv.items || []) {
      if (item.isVoided || Number(item.balanceDue || 0) <= 0) continue;
      const itemId = idOf(item) || item.itemKey;
      if (itemKeySet && !itemKeySet.has(String(item.itemKey)) && !itemKeySet.has(String(itemId))) {
        continue;
      }
      const bucket = bucketForInvoiceItem(item, inv.invoiceType);
      candidates.push({
        inv,
        invId,
        item,
        itemId,
        bucketOrder: orderMap.has(bucket) ? orderMap.get(bucket) : 99,
        dueTime: new Date(inv.dueDate || 0).getTime(),
        priority: Number(item.allocationPriority || 50),
      });
    }
  }

  candidates.sort(
    (a, b) =>
      a.bucketOrder - b.bucketOrder ||
      a.dueTime - b.dueTime ||
      a.priority - b.priority
  );

  const allocations = [];
  const touchedInvoices = new Map();

  for (const c of candidates) {
    if (remaining <= 0.009) break;
    const due = roundMoney(c.item.balanceDue);
    if (due <= 0) continue;
    if (c.item.allowPartialPayment === false && remaining + 0.009 < due) {
      continue;
    }
    const applyAmt = roundMoney(Math.min(remaining, due));
    if (applyAmt <= 0) continue;

    remaining = roundMoney(remaining - applyAmt);
    const invCopy = touchedInvoices.get(c.invId) || {
      ...c.inv,
      items: (c.inv.items || []).map((i) => ({ ...i })),
    };
    const targetItem = invCopy.items.find(
      (i) => (idOf(i) || i.itemKey) === c.itemId || i.itemKey === c.item.itemKey
    );
    if (targetItem) {
      targetItem.paidAmount = roundMoney(Number(targetItem.paidAmount || 0) + applyAmt);
    }
    touchedInvoices.set(c.invId, invCopy);

    allocations.push({
      invoiceId: c.invId,
      invoiceNumber: c.inv.invoiceNumber || '',
      itemId: String(c.itemId),
      itemKey: c.item.itemKey || '',
      feeHeadId: c.item.feeHeadId || null,
      feeHeadCode: c.item.feeHeadCode || '',
      feeHeadName: c.item.feeHeadName || '',
      category: c.item.category || 'custom',
      accountingType: c.item.accountingType || 'revenue',
      sourceModule: c.item.sourceModule || 'custom',
      sourceRefId: c.item.sourceRefId || '',
      amountApplied: applyAmt,
    });
  }

  return {
    allocations,
    updatedInvoices: Array.from(touchedInvoices.values()).map((inv) => recomputeInvoiceRollup(inv)),
    excessCredit: Math.max(0, remaining),
  };
}

export async function syncLegacyFeeProjection(store, sessionId, student, { invoices, payments } = {}) {
  if (!student || !sessionId) return null;
  const studentId = idOf(student);
  const allInvoices =
    invoices ||
    (await store.find('feeInvoices', { sessionId, studentId })).filter((i) => i.status !== 'voided');
  const allPayments =
    payments ||
    (await store.find('feePayments', { sessionId, studentId })).filter(
      (p) => p.clearanceStatus === 'cleared'
    );

  const amountPaid = roundMoney(allInvoices.reduce((s, i) => s + Number(i.paidAmount || 0), 0));
  const amountPending = roundMoney(allInvoices.reduce((s, i) => s + Number(i.balanceDue || 0), 0));

  const openDueDates = allInvoices
    .filter((i) => Number(i.balanceDue || 0) > 0 && i.dueDate)
    .map((i) => new Date(i.dueDate))
    .filter((d) => Number.isFinite(d.getTime()))
    .sort((a, b) => a - b);

  const latestDueDate =
    openDueDates[0] ||
    allInvoices
      .map((i) => new Date(i.dueDate))
      .filter((d) => Number.isFinite(d.getTime()))
      .sort((a, b) => b - a)[0] ||
    new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

  const status =
    amountPending <= 0.01 && allInvoices.length > 0
      ? 'paid'
      : amountPaid > 0
        ? 'partial'
        : 'unpaid';

  const recentTx = [...allPayments]
    .sort((a, b) => new Date(b.paymentDate || b.createdAt || 0) - new Date(a.paymentDate || a.createdAt || 0))
    .slice(0, 25)
    .map((p) => ({
      date: p.paymentDate || p.createdAt || new Date(),
      amount: Number(p.totalAmount || 0),
      method: ['Cash', 'Cheque', 'Online', 'Bank Transfer'].includes(p.tenders?.[0]?.method)
        ? p.tenders[0].method
        : 'Online',
      reference: p.receiptNumber || p.gatewayOrderId || '',
    }));

  const scope = getAcademicScope();
  const rawClass = student.className || student.class || '';
  const classMatchesCurriculum =
    !scope?.grades?.length || Boolean(gradeByValue(scope.grades, rawClass));
  const existing = await store.one('fees', { sessionId, studentId });
  const payload = {
    studentId,
    ...(classMatchesCurriculum && rawClass ? { className: rawClass } : {}),
    amountPaid,
    amountPending,
    status,
    dueDate: latestDueDate,
    transactions: recentTx,
  };

  if (existing) {
    return store.update('fees', idOf(existing), payload);
  }
  return store.create('fees', { ...payload, sessionId });
}

export function isValidObjectId(val) {
  return mongoose.isObjectIdOrHexString(String(val || ''));
}

export function resolveSchoolId(req) {
  return getSchool(req);
}
