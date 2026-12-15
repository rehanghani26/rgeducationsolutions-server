import { randomUUID } from 'crypto';
import mongoose from 'mongoose';
import { checkFallback } from '../config/db.js';
import Setting from '../models/Setting.js';
import { normalizeClassName } from '../utils/academicClass.js';
import { academicError, getAcademicScope } from '../utils/academicScope.js';
import { getSchool, readProcurement, writeProcurement } from './procurementStore.js';
import { schoolAddress } from './schoolSettingsService.js';
import { activeAcademicSession } from './academicSessionService.js';
import {
  ensureSystemFeeHeads,
  normalizeGlobalPolicies,
  resolveTransportFare,
} from './paymentConfigService.js';
import {
  buildSequenceNumber,
  cleanText,
  computeLateFineAmount,
  dueDateForMonth,
  idOf,
  listSessionMonths,
  monthKeyFromDate,
  nonNegativeMoney,
  prorateMonthlyAmount,
  recomputeInvoiceRollup,
  roundMoney,
  syncLegacyFeeProjection,
} from './financeHelpers.js';

export const FINANCE_COLLECTIONS = [
  'academicSessions',
  'students',
  'studentSessionHistories',
  'feeHeads',
  'classFeeStructures',
  'transportFeeConfigs',
  'hostelFeeConfigs',
  'feeConcessionMasters',
  'studentFeePlans',
  'feeInvoices',
  'feePayments',
  'feeGatewayOrders',
  'feeRefunds',
  'financeLedgerEntries',
  'fees',
  'hostels',
  'hostelRooms',
  'hostelAllocations',
  'transportAllocations',
  'transportRoutes',
  'transportRuns',
  'transportVehicles',
  'library',
  'inventoryIssuances',
];

async function readSettingsDoc(req) {
  const schoolId = getSchool(req);
  if (checkFallback()) {
    const { FallbackDb } = await import('./dbFallback.js');
    return FallbackDb.getSettings() || {};
  }
  return (await Setting.findOne({ schoolId }).lean()) || {};
}

export async function resolveBillingSession(store, sessionIdArg = '') {
  const scope = getAcademicScope();
  const targetId = cleanText(sessionIdArg, 80) || scope?.sessionId;
  const session = targetId
    ? await store.get('academicSessions', targetId)
    : await activeAcademicSession(store);
  if (!session) {
    throw academicError(
      targetId ? 'Academic session not found.' : 'Configure and activate an academic session first.',
      404
    );
  }
  return session;
}

function periodMonthsForFrequency(frequency, sessionMonths, applicableMonths = []) {
  if (!sessionMonths.length) return [];
  if (frequency === 'one_time' || frequency === 'annual') {
    return [sessionMonths[0]];
  }
  if (frequency === 'half_yearly') {
    const mid = Math.floor(sessionMonths.length / 2);
    return mid > 0 && mid < sessionMonths.length
      ? [sessionMonths[0], sessionMonths[mid]]
      : [sessionMonths[0]];
  }
  if (frequency === 'quarterly') {
    return sessionMonths.filter((_, idx) => idx % 3 === 0);
  }
  if (frequency === 'bi_monthly') {
    return sessionMonths.filter((_, idx) => idx % 2 === 0);
  }
  // monthly
  const allowedSet = Array.isArray(applicableMonths) && applicableMonths.length
    ? new Set(applicableMonths.map(Number))
    : null;
  return allowedSet ? sessionMonths.filter((m) => allowedSet.has(m.monthNum)) : sessionMonths;
}

function isStudentEligibleForClassItem(item, student, isHosteller) {
  const admScope = item.admissionScope || 'all';
  const isNew = String(student.admissionType || 'New Admission').toLowerCase().includes('new');
  if (admScope === 'new_only' && !isNew) return false;
  if (admScope === 'existing_only' && isNew) return false;

  const scholarScope = item.scholarScope || 'all';
  if (scholarScope === 'hosteller_only' && !isHosteller) return false;
  if (scholarScope === 'day_scholar_only' && isHosteller) return false;

  const streamReq = cleanText(item.streamOrCategory, 60).toLowerCase();
  if (streamReq) {
    const stuCat = cleanText(student.studentCategory, 60).toLowerCase();
    const stuStream = cleanText(student.stream, 60).toLowerCase();
    if (![stuCat, stuStream].some((val) => val && (val === streamReq || val.includes(streamReq)))) {
      return false;
    }
  }
  return true;
}

async function detectAndAttachAutoConcessions(store, sessionId, student, plan, masters = []) {
  const activeMasters = (masters || []).filter((m) => m.isActive !== false && m.autoRule && m.autoRule !== 'none');
  if (!activeMasters.length) return plan.concessions || [];

  const existing = [...(plan.concessions || [])];
  const hasCode = (code) => existing.some((c) => c.code === code);
  const stuId = idOf(student);

  // 1. RTE / EWS match
  const stuCat = cleanText(student.studentCategory, 60).toLowerCase();
  if (/rte|ews/i.test(stuCat)) {
    for (const m of activeMasters.filter((c) => c.autoRule === 'rte_ews')) {
      if (!hasCode(m.code)) {
        existing.push({
          id: randomUUID(),
          concessionId: idOf(m),
          name: m.name,
          code: m.code,
          type: m.type,
          value: m.value,
          maxAnnualCap: m.maxAnnualCap,
          applicableCategories: m.applicableCategories || [],
          applicableFeeHeadCodes: m.applicableFeeHeadCodes || [],
          excludeDeposit: m.excludeDeposit !== false,
          autoRule: m.autoRule,
          status: m.requiresApproval ? 'pending' : 'approved',
          reason: `Auto-applied (${student.studentCategory})`,
          appliedByName: 'System Auto-Rule',
        });
      }
    }
  }

  // 2. Sibling auto-detection
  const needsSiblingCheck = activeMasters.some((m) =>
    ['sibling_2nd', 'sibling_3rd_plus'].includes(m.autoRule)
  );
  if (needsSiblingCheck) {
    const allStudents = await store.find('students');
    const pId = student.parentId ? String(student.parentId) : '';
    const pPhone = cleanText(student.parentContact || student.contactNumber, 30).replace(/\D/g, '').slice(-10);
    const fName = cleanText(student.fatherName, 80).toLowerCase();

    const siblings = allStudents
      .filter((s) => !['hold', 'transferred', 'inactive'].includes(s.status))
      .filter((s) => {
        if (pId && s.parentId && String(s.parentId) === pId) return true;
        const sPhone = cleanText(s.parentContact || s.contactNumber, 30).replace(/\D/g, '').slice(-10);
        const sFather = cleanText(s.fatherName, 80).toLowerCase();
        return Boolean(pPhone && sPhone && pPhone === sPhone && (!fName || !sFather || fName === sFather));
      })
      .sort(
        (a, b) =>
          new Date(a.admissionDate || a.createdAt || 0) - new Date(b.admissionDate || b.createdAt || 0) ||
          idOf(a).localeCompare(idOf(b))
      );

    const siblingIndex = siblings.findIndex((s) => idOf(s) === stuId);
    const ruleNeeded =
      siblingIndex === 1 ? 'sibling_2nd' : siblingIndex >= 2 ? 'sibling_3rd_plus' : null;
    if (ruleNeeded) {
      for (const m of activeMasters.filter((c) => c.autoRule === ruleNeeded)) {
        if (!hasCode(m.code)) {
          existing.push({
            id: randomUUID(),
            concessionId: idOf(m),
            name: m.name,
            code: m.code,
            type: m.type,
            value: m.value,
            maxAnnualCap: m.maxAnnualCap,
            applicableCategories: m.applicableCategories || [],
            applicableFeeHeadCodes: m.applicableFeeHeadCodes || [],
            excludeDeposit: m.excludeDeposit !== false,
            autoRule: m.autoRule,
            status: m.requiresApproval ? 'pending' : 'approved',
            reason: `Auto-detected sibling #${siblingIndex + 1}`,
            appliedByName: 'System Auto-Rule',
          });
        }
      }
    }
  }

  return existing;
}

function buildDesiredClassItems(
  classStructure,
  student,
  sessionMonths,
  headsByCode,
  globalPolicies,
  { isHosteller, joinDate, stopAtDate }
) {
  if (!classStructure?.items?.length) return [];
  const items = [];
  const consolidation = globalPolicies.invoiceConsolidationMode || 'consolidated_period';
  const defaultDueDay = classStructure.dueDayOfMonth ?? 10;

  for (const cfgItem of classStructure.items) {
    if (!isStudentEligibleForClassItem(cfgItem, student, isHosteller)) continue;
    const head = headsByCode.get(String(cfgItem.feeHeadCode || '').toUpperCase()) || {};
    const baseAmt = roundMoney(cfgItem.amount || 0);
    if (baseAmt <= 0) continue;

    if (cfgItem.frequency === 'custom') {
      const dates = Array.isArray(cfgItem.customDueDates) && cfgItem.customDueDates.length
        ? cfgItem.customDueDates
        : [dueDateForMonth(sessionMonths[0]?.year || new Date().getFullYear(), sessionMonths[0]?.monthNum || 4, defaultDueDay)];
      dates.forEach((dtStr, idx) => {
        const dt = new Date(dtStr);
        const dueDate = Number.isFinite(dt.getTime()) ? dt : new Date();
        if (stopAtDate && dueDate > stopAtDate) return;
        const periodKey = `CUSTOM-${monthKeyFromDate(dueDate) || idx + 1}`;
        items.push({
          bucketKey: `${periodKey}::${consolidation === 'consolidated_period' ? 'regular' : 'school'}`,
          periodKey,
          periodLabel: dueDate.toLocaleString('en-US', { month: 'short', year: 'numeric' }),
          invoiceType: consolidation === 'consolidated_period' ? 'regular' : 'school',
          dueDate,
          graceDays: classStructure.graceDays ?? globalPolicies.invoiceGraceDays ?? 7,
          itemKey: `class:${cfgItem.feeHeadCode}:${periodKey}:${idx}`,
          feeHeadId: cfgItem.feeHeadId || idOf(head) || null,
          feeHeadCode: cfgItem.feeHeadCode,
          feeHeadName: cfgItem.feeHeadName,
          category: cfgItem.category || head.category || 'academic',
          accountingType: head.accountingType || (cfgItem.isRefundable ? 'liability_deposit' : 'revenue'),
          sourceModule: 'class_structure',
          sourceRefId: idOf(classStructure),
          description: `${cfgItem.feeHeadName} (Custom Schedule)`,
          baseAmount: baseAmt,
          taxRate: Number(cfgItem.taxRate ?? head.taxRate ?? 0),
          isRefundable: Boolean(cfgItem.isRefundable ?? head.isRefundable),
          isDiscountable:
            head.accountingType === 'liability_deposit' || cfgItem.isRefundable
              ? false
              : head.isDiscountable !== false,
          allowPartialPayment:
            head.accountingType === 'liability_deposit'
              ? false
              : head.allowPartialPayment ?? globalPolicies.allowPartialPayment !== false,
          isOptional: cfgItem.isMandatory === false,
          allocationPriority: Number(head.allocationPriority || 20),
        });
      });
      continue;
    }

    const activeMonths = periodMonthsForFrequency(
      cfgItem.frequency,
      sessionMonths,
      cfgItem.applicableMonths
    );

    for (const m of activeMonths) {
      const mEnd = new Date(Date.UTC(m.year, m.monthNum - 1, m.daysInMonth, 23, 59, 59, 999));
      const mStart = new Date(Date.UTC(m.year, m.monthNum - 1, 1));
      if (cfgItem.frequency === 'monthly' && joinDate && mEnd < joinDate) continue;
      if (cfgItem.frequency === 'monthly' && stopAtDate && mStart > stopAtDate) continue;

      const isSingle = ['one_time', 'annual'].includes(cfgItem.frequency);
      const periodKey = isSingle && m.index === 0 ? m.key : m.key;
      const dueDate = dueDateForMonth(m.year, m.monthNum, cfgItem.dueDayOfMonth || defaultDueDay);

      items.push({
        bucketKey: `${periodKey}::${consolidation === 'consolidated_period' ? 'regular' : 'school'}`,
        periodKey,
        periodLabel: m.label,
        invoiceType: consolidation === 'consolidated_period' ? 'regular' : 'school',
        dueDate,
        graceDays: classStructure.graceDays ?? globalPolicies.invoiceGraceDays ?? 7,
        itemKey: `class:${cfgItem.feeHeadCode}:${cfgItem.frequency}:${periodKey}`,
        feeHeadId: cfgItem.feeHeadId || idOf(head) || null,
        feeHeadCode: cfgItem.feeHeadCode,
        feeHeadName: cfgItem.feeHeadName,
        category: cfgItem.category || head.category || 'academic',
        accountingType: head.accountingType || (cfgItem.isRefundable ? 'liability_deposit' : 'revenue'),
        sourceModule: 'class_structure',
        sourceRefId: idOf(classStructure),
        description: `${cfgItem.feeHeadName} — ${m.label}`,
        baseAmount: baseAmt,
        taxRate: Number(cfgItem.taxRate ?? head.taxRate ?? 0),
        isRefundable: Boolean(cfgItem.isRefundable ?? head.isRefundable),
        isDiscountable:
          head.accountingType === 'liability_deposit' || cfgItem.isRefundable
            ? false
            : head.isDiscountable !== false,
        allowPartialPayment:
          head.accountingType === 'liability_deposit'
            ? false
            : head.allowPartialPayment ?? globalPolicies.allowPartialPayment !== false,
        isOptional: cfgItem.isMandatory === false,
        allocationPriority: Number(head.allocationPriority || 20),
      });
    }
  }
  return items;
}

function buildDesiredHostelItems(
  hostelAllocations,
  hostelConfigs,
  sessionMonths,
  headsByCode,
  globalPolicies,
  { stopAtDate, existingInvoices }
) {
  if (!hostelAllocations.length || !hostelConfigs.length) return [];
  const configByHostelId = new Map(hostelConfigs.map((hc) => [String(hc.hostelId), hc]));
  const items = [];
  const consolidation = globalPolicies.invoiceConsolidationMode || 'consolidated_period';

  const alreadyHasHeadCode = (code) =>
    existingInvoices.some(
      (inv) =>
        inv.status !== 'voided' &&
        (inv.items || []).some((it) => !it.isVoided && it.feeHeadCode === code && it.sourceModule === 'hostel')
    );

  let depositAdded = alreadyHasHeadCode('HOSTEL_DEPOSIT');
  let kitAdded = alreadyHasHeadCode('HOSTEL_KIT');

  const rentHead = headsByCode.get('HOSTEL_RENT') || {};
  const messHead = headsByCode.get('HOSTEL_MESS') || {};
  const depHead = headsByCode.get('HOSTEL_DEPOSIT') || {};

  // Process chronologically; if multiple active/ended allocations touch same month, accumulate cleanly
  const monthlyBucket = new Map();

  for (const alloc of hostelAllocations) {
    const hc = configByHostelId.get(String(alloc.hostelId));
    if (!hc) continue;

    const tariff =
      (hc.roomTypeTariffs || []).find(
        (t) => String(t.roomType || '').toLowerCase() === String(alloc.roomType || '').toLowerCase()
      ) || hc.roomTypeTariffs?.[0];
    const roomOverride = (hc.roomOverrides || []).find(
      (ro) => String(ro.roomId) === String(alloc.roomId)
    );

    const monthlyRent = Number(
      roomOverride?.monthlyRoomRent > 0 ? roomOverride.monthlyRoomRent : tariff?.monthlyRoomRent || 0
    );
    const monthlyMess = Number(
      roomOverride?.monthlyMessFee > 0 ? roomOverride.monthlyMessFee : tariff?.monthlyMessFee || 0
    );
    const monthlyExtras = Number(tariff?.monthlyLaundryFee || 0) + Number(tariff?.monthlyUtilityFee || 0);
    const policy = hc.prorationPolicy || globalPolicies.hostelProrationPolicy || 'half_month_cutoff';

    const allocJoin = alloc.assignedAt || alloc.createdAt;
    const allocLeave = alloc.endedAt || stopAtDate || null;

    if (!depositAdded) {
      const depositAmt = roundMoney(
        tariff?.cautionDepositOverride != null ? tariff.cautionDepositOverride : hc.cautionDeposit || 0
      );
      if (depositAmt > 0 && sessionMonths[0]) {
        const m0 = sessionMonths[0];
        items.push({
          bucketKey: `${m0.key}::${consolidation === 'consolidated_period' ? 'regular' : 'hostel'}`,
          periodKey: m0.key,
          periodLabel: m0.label,
          invoiceType: consolidation === 'consolidated_period' ? 'regular' : 'hostel',
          dueDate: dueDateForMonth(m0.year, m0.monthNum, hc.dueDayOfMonth || 10),
          graceDays: globalPolicies.invoiceGraceDays ?? 7,
          itemKey: `hostel:HOSTEL_DEPOSIT`,
          feeHeadId: idOf(depHead) || null,
          feeHeadCode: 'HOSTEL_DEPOSIT',
          feeHeadName: depHead.name || 'Hostel Security Deposit',
          category: 'deposit',
          accountingType: 'liability_deposit',
          sourceModule: 'hostel',
          sourceRefId: idOf(alloc),
          description: `${alloc.hostelName || 'Hostel'} Security Deposit (${alloc.roomType || 'Room'})`,
          baseAmount: depositAmt,
          taxRate: 0,
          isRefundable: true,
          isDiscountable: false,
          allowPartialPayment: false,
          isOptional: false,
          allocationPriority: Number(depHead.allocationPriority || 85),
        });
        depositAdded = true;
      }
    }

    if (!kitAdded && Number(hc.admissionKitFee || 0) > 0 && sessionMonths[0]) {
      const m0 = sessionMonths[0];
      items.push({
        bucketKey: `${m0.key}::${consolidation === 'consolidated_period' ? 'regular' : 'hostel'}`,
        periodKey: m0.key,
        periodLabel: m0.label,
        invoiceType: consolidation === 'consolidated_period' ? 'regular' : 'hostel',
        dueDate: dueDateForMonth(m0.year, m0.monthNum, hc.dueDayOfMonth || 10),
        graceDays: globalPolicies.invoiceGraceDays ?? 7,
        itemKey: `hostel:HOSTEL_KIT`,
        feeHeadCode: 'HOSTEL_KIT',
        feeHeadName: 'Hostel Bedding & Admission Kit',
        category: 'hostel',
        accountingType: 'revenue',
        sourceModule: 'hostel',
        sourceRefId: idOf(alloc),
        description: `${alloc.hostelName || 'Hostel'} Admission Kit`,
        baseAmount: roundMoney(hc.admissionKitFee),
        taxRate: 0,
        isRefundable: false,
        isDiscountable: false,
        allowPartialPayment: true,
        isOptional: false,
        allocationPriority: 38,
      });
      kitAdded = true;
    }

    const activeMonths = periodMonthsForFrequency(
      (hc.billingCycle || 'Monthly').toLowerCase().replace('-', '_').replace('bi_annual', 'half_yearly'),
      sessionMonths
    );
    const activePeriodKeys = new Set(activeMonths.map((m) => m.key));

    for (const m of sessionMonths) {
      const rentPortion = prorateMonthlyAmount(monthlyRent + monthlyExtras, {
        policy,
        year: m.year,
        monthNum: m.monthNum,
        joinDate: allocJoin,
        leaveDate: allocLeave,
      });
      const messPortion = prorateMonthlyAmount(monthlyMess, {
        policy,
        year: m.year,
        monthNum: m.monthNum,
        joinDate: allocJoin,
        leaveDate: allocLeave,
      });
      if (rentPortion <= 0 && messPortion <= 0) continue;

      const bucketMonth = activePeriodKeys.has(m.key)
        ? m
        : activeMonths.filter((am) => am.index <= m.index).at(-1) || m;

      const prev = monthlyBucket.get(bucketMonth.key) || {
        m: bucketMonth,
        hc,
        alloc,
        rent: 0,
        mess: 0,
      };
      prev.rent = roundMoney(prev.rent + rentPortion);
      prev.mess = roundMoney(prev.mess + messPortion);
      prev.alloc = alloc;
      prev.hc = hc;
      monthlyBucket.set(bucketMonth.key, prev);
    }
  }

  for (const entry of monthlyBucket.values()) {
    const { m, hc, alloc, rent, mess } = entry;
    const dueDate = dueDateForMonth(m.year, m.monthNum, hc.dueDayOfMonth || 10);
    const roomDesc = `${alloc.hostelName || 'Hostel'} (${alloc.roomType || 'Normal'} · Room ${alloc.room || ''})`;

    if (rent > 0) {
      items.push({
        bucketKey: `${m.key}::${consolidation === 'consolidated_period' ? 'regular' : 'hostel'}`,
        periodKey: m.key,
        periodLabel: m.label,
        invoiceType: consolidation === 'consolidated_period' ? 'regular' : 'hostel',
        dueDate,
        graceDays: globalPolicies.invoiceGraceDays ?? 7,
        itemKey: `hostel:HOSTEL_RENT:${m.key}`,
        feeHeadId: idOf(rentHead) || null,
        feeHeadCode: 'HOSTEL_RENT',
        feeHeadName: rentHead.name || 'Hostel Room & Boarding Fee',
        category: 'hostel',
        accountingType: 'revenue',
        sourceModule: 'hostel',
        sourceRefId: idOf(alloc),
        description: `${roomDesc} — ${m.label}`,
        baseAmount: rent,
        taxRate: Number(rentHead.taxRate || 0),
        isRefundable: false,
        isDiscountable: rentHead.isDiscountable !== false,
        allowPartialPayment: true,
        isOptional: false,
        allocationPriority: Number(rentHead.allocationPriority || 35),
      });
    }

    if (mess > 0) {
      items.push({
        bucketKey: `${m.key}::${consolidation === 'consolidated_period' ? 'regular' : 'hostel'}`,
        periodKey: m.key,
        periodLabel: m.label,
        invoiceType: consolidation === 'consolidated_period' ? 'regular' : 'hostel',
        dueDate,
        graceDays: globalPolicies.invoiceGraceDays ?? 7,
        itemKey: `hostel:HOSTEL_MESS:${m.key}`,
        feeHeadId: idOf(messHead) || null,
        feeHeadCode: 'HOSTEL_MESS',
        feeHeadName: messHead.name || 'Hostel Mess & Dining Fee',
        category: 'hostel',
        accountingType: 'revenue',
        sourceModule: 'hostel',
        sourceRefId: idOf(alloc),
        description: `Hostel Mess (${alloc.hostelName || 'Hostel'}) — ${m.label}`,
        baseAmount: mess,
        taxRate: Number(messHead.taxRate || 0),
        isRefundable: false,
        isDiscountable: Boolean(messHead.isDiscountable),
        allowPartialPayment: true,
        isOptional: false,
        allocationPriority: Number(messHead.allocationPriority || 36),
      });
    }
  }

  return items;
}

function buildDesiredTransportItems(
  transportAllocations,
  transportConfig,
  runs,
  routes,
  vehicles,
  campusLocation,
  sessionMonths,
  headsByCode,
  globalPolicies,
  { stopAtDate, existingInvoices }
) {
  if (!transportAllocations.length || !transportConfig) return [];
  const items = [];
  const runsById = new Map(runs.map((r) => [idOf(r), r]));
  const routesById = new Map(routes.map((r) => [idOf(r), r]));
  const vehiclesById = new Map(vehicles.map((v) => [idOf(v), v]));

  const primaryAlloc = transportAllocations[0];
  const assignedRuns = transportAllocations
    .map((a) => ({ alloc: a, run: runsById.get(String(a.runId)) }))
    .filter((x) => x.run);

  if (!assignedRuns.length) return [];

  const hasShared = assignedRuns.some((x) => x.run.sharedStops);
  const dirs = new Set(assignedRuns.map((x) => x.run.direction));
  const direction = hasShared || (dirs.has('pickup') && dirs.has('dropoff')) ? 'round_trip' : 'one_way';

  const primaryRun = assignedRuns[0].run;
  const route = routesById.get(String(primaryRun.routeId)) || null;
  const vehicle = vehiclesById.get(String(primaryRun.vehicleId)) || null;
  const stopId = assignedRuns.find((x) => x.alloc.stopId)?.alloc.stopId || '';

  const resolution = resolveTransportFare(transportConfig, {
    route,
    stopId,
    vehicle,
    direction,
    campusLocation,
  });

  if (resolution.blocked) return [];

  const consolidation = globalPolicies.invoiceConsolidationMode || 'consolidated_period';
  const transportHead = headsByCode.get('TRANSPORT_FEE') || headsByCode.get('TRANSPORT') || {};
  const policy = transportConfig.prorationPolicy || globalPolicies.transportProrationPolicy || 'half_month_cutoff';
  const exemptSet = new Set((transportConfig.exemptMonths || []).map(Number));
  const joinDate = primaryAlloc.createdAt || null;

  const alreadyHasDeposit = existingInvoices.some(
    (inv) =>
      inv.status !== 'voided' &&
      (inv.items || []).some(
        (it) => !it.isVoided && it.feeHeadCode === 'TRANSPORT_DEPOSIT' && it.sourceModule === 'transport'
      )
  );
  if (!alreadyHasDeposit && Number(transportConfig.cautionDeposit || 0) > 0 && sessionMonths[0]) {
    const m0 = sessionMonths[0];
    const depHead = headsByCode.get('TRANSPORT_DEPOSIT') || {};
    items.push({
      bucketKey: `${m0.key}::${consolidation === 'consolidated_period' ? 'regular' : 'transport'}`,
      periodKey: m0.key,
      periodLabel: m0.label,
      invoiceType: consolidation === 'consolidated_period' ? 'regular' : 'transport',
      dueDate: dueDateForMonth(m0.year, m0.monthNum, transportConfig.dueDayOfMonth || 10),
      graceDays: globalPolicies.invoiceGraceDays ?? 7,
      itemKey: `transport:TRANSPORT_DEPOSIT`,
      feeHeadId: idOf(depHead) || null,
      feeHeadCode: 'TRANSPORT_DEPOSIT',
      feeHeadName: depHead.name || 'Transport Caution Deposit',
      category: 'deposit',
      accountingType: 'liability_deposit',
      sourceModule: 'transport',
      sourceRefId: idOf(primaryAlloc),
      description: 'Refundable Transport Caution Deposit',
      baseAmount: roundMoney(transportConfig.cautionDeposit),
      taxRate: 0,
      isRefundable: true,
      isDiscountable: false,
      allowPartialPayment: false,
      isOptional: false,
      allocationPriority: Number(depHead.allocationPriority || 82),
    });
  }

  for (const m of sessionMonths) {
    if (exemptSet.has(m.monthNum)) continue;
    const mEnd = new Date(Date.UTC(m.year, m.monthNum - 1, m.daysInMonth, 23, 59, 59, 999));
    const mStart = new Date(Date.UTC(m.year, m.monthNum - 1, 1));
    if (joinDate && mEnd < new Date(joinDate)) continue;
    if (stopAtDate && mStart > new Date(stopAtDate)) continue;

    const amt = prorateMonthlyAmount(resolution.finalMonthlyFare, {
      policy,
      year: m.year,
      monthNum: m.monthNum,
      joinDate,
      leaveDate: stopAtDate,
    });
    if (amt <= 0) continue;

    const routeLabel = [route?.name, resolution.stopLabel, vehicle?.vehicleType]
      .filter(Boolean)
      .join(' · ');

    items.push({
      bucketKey: `${m.key}::${consolidation === 'consolidated_period' ? 'regular' : 'transport'}`,
      periodKey: m.key,
      periodLabel: m.label,
      invoiceType: consolidation === 'consolidated_period' ? 'regular' : 'transport',
      dueDate: dueDateForMonth(m.year, m.monthNum, transportConfig.dueDayOfMonth || 10),
      graceDays: globalPolicies.invoiceGraceDays ?? 7,
      itemKey: `transport:TRANSPORT_FEE:${m.key}`,
      feeHeadId: idOf(transportHead) || null,
      feeHeadCode: transportHead.code || 'TRANSPORT_FEE',
      feeHeadName: transportHead.name || 'Transport & Bus Fee',
      category: 'transport',
      accountingType: 'revenue',
      sourceModule: 'transport',
      sourceRefId: idOf(primaryAlloc),
      description: `${routeLabel || 'Bus Transport'} (${direction === 'one_way' ? '1-Way' : 'Round-Trip'}) — ${m.label}`,
      baseAmount: amt,
      taxRate: Number(transportHead.taxRate || 0),
      isRefundable: Boolean(transportHead.isRefundable),
      isDiscountable: Boolean(transportHead.isDiscountable),
      allowPartialPayment: transportHead.allowPartialPayment !== false,
      isOptional: false,
      allocationPriority: Number(transportHead.allocationPriority || 30),
    });
  }

  return items;
}

function buildDesiredRuleAndOptInItems(
  feeHeads,
  student,
  plan,
  sessionMonths,
  globalPolicies,
  { isHosteller, studentClass, stopAtDate }
) {
  const items = [];
  if (!sessionMonths.length || stopAtDate) return items;
  const consolidation = globalPolicies.invoiceConsolidationMode || 'consolidated_period';
  const m0 = sessionMonths[0];

  const isNew = String(student.admissionType || 'New Admission').toLowerCase().includes('new');
  const sType = isHosteller ? 'Hosteller' : 'Day Scholar';

  for (const head of feeHeads || []) {
    if (head.isActive === false || head.assignmentMode !== 'rule_based') continue;
    if (['hostel', 'transport'].includes(head.category)) continue;
    const amt = roundMoney(head.defaultAmount || 0);
    if (amt <= 0) continue;

    const rules = head.defaultTargetRules || {};
    if (rules.classNames?.length && !rules.classNames.includes(studentClass)) continue;
    if (rules.studentTypes?.length && !rules.studentTypes.includes(sType)) continue;
    if (rules.admissionTypes?.length) {
      const wantsNew = rules.admissionTypes.some((t) => String(t).toLowerCase().includes('new'));
      const wantsOld = rules.admissionTypes.some((t) => !String(t).toLowerCase().includes('new'));
      if (isNew && !wantsNew) continue;
      if (!isNew && !wantsOld) continue;
    }
    if (rules.genders?.length && !rules.genders.includes(student.gender)) continue;
    if (rules.studentCategories?.length && !rules.studentCategories.includes(student.studentCategory)) continue;

    const freq = head.defaultFrequency === 'on_demand' ? 'one_time' : head.defaultFrequency || 'one_time';
    const months = periodMonthsForFrequency(freq, sessionMonths);
    for (const m of months) {
      items.push({
        bucketKey: `${m.key}::${consolidation === 'consolidated_period' ? 'regular' : 'custom'}`,
        periodKey: m.key,
        periodLabel: m.label,
        invoiceType: consolidation === 'consolidated_period' ? 'regular' : 'custom',
        dueDate: dueDateForMonth(m.year, m.monthNum, 10),
        graceDays: globalPolicies.invoiceGraceDays ?? 7,
        itemKey: `rule:${head.code}:${m.key}`,
        feeHeadId: idOf(head),
        feeHeadCode: head.code,
        feeHeadName: head.name,
        category: head.category || 'custom',
        accountingType: head.accountingType || 'revenue',
        sourceModule: 'custom',
        sourceRefId: idOf(head),
        description: `${head.name} (${m.label})`,
        baseAmount: amt,
        taxRate: Number(head.taxRate || 0),
        isRefundable: Boolean(head.isRefundable),
        isDiscountable: head.accountingType === 'liability_deposit' ? false : head.isDiscountable !== false,
        allowPartialPayment: head.allowPartialPayment !== false,
        isOptional: Boolean(head.isOptional),
        allocationPriority: Number(head.allocationPriority || 50),
      });
    }
  }

  for (const opt of plan.optionalOptIns || []) {
    const head = (feeHeads || []).find(
      (h) => idOf(h) === String(opt.feeHeadId) || h.code === opt.feeHeadCode
    );
    const amt = roundMoney(opt.amount ?? head?.defaultAmount ?? 0);
    if (amt <= 0) continue;
    items.push({
      bucketKey: `${m0.key}::${consolidation === 'consolidated_period' ? 'regular' : 'custom'}`,
      periodKey: m0.key,
      periodLabel: m0.label,
      invoiceType: consolidation === 'consolidated_period' ? 'regular' : 'custom',
      dueDate: dueDateForMonth(m0.year, m0.monthNum, 10),
      graceDays: globalPolicies.invoiceGraceDays ?? 7,
      itemKey: `optin:${opt.feeHeadCode}`,
      feeHeadId: idOf(head) || opt.feeHeadId || null,
      feeHeadCode: opt.feeHeadCode,
      feeHeadName: opt.feeHeadName || head?.name || opt.feeHeadCode,
      category: head?.category || 'custom',
      accountingType: head?.accountingType || 'revenue',
      sourceModule: 'opt_in',
      sourceRefId: idOf(head) || opt.feeHeadCode,
      description: `${opt.feeHeadName || opt.feeHeadCode} (Student Opt-In)`,
      baseAmount: amt,
      taxRate: Number(head?.taxRate || 0),
      isRefundable: Boolean(head?.isRefundable),
      isDiscountable: head?.isDiscountable !== false,
      allowPartialPayment: head?.allowPartialPayment !== false,
      isOptional: true,
      allocationPriority: Number(head?.allocationPriority || 60),
    });
  }

  return items;
}

export function applyConcessionsToInvoices(invoices = [], concessions = []) {
  const approved = (concessions || []).filter((c) => c.status === 'approved');
  const remainingCap = new Map();
  for (const c of approved) {
    remainingCap.set(c.id, c.maxAnnualCap != null ? Number(c.maxAnnualCap) : Infinity);
  }

  return invoices.map((inv) => {
    if (inv.status === 'voided') return inv;
    const nextItems = (inv.items || []).map((rawItem) => {
      if (
        rawItem.isVoided ||
        rawItem.accountingType === 'liability_deposit' ||
        rawItem.accountingType === 'fine' ||
        rawItem.isRefundable ||
        rawItem.isDiscountable === false
      ) {
        return rawItem;
      }
      const base = Number(rawItem.baseAmount || 0);
      const lockedFloor = roundMoney(Number(rawItem.paidAmount || 0) + Number(rawItem.waivedAmount || 0));
      let totalDiscount = 0;

      for (const c of approved) {
        if (c.excludeDeposit !== false && rawItem.isRefundable) continue;
        if (
          Array.isArray(c.applicableCategories) &&
          c.applicableCategories.length &&
          !c.applicableCategories.includes(rawItem.category)
        ) {
          continue;
        }
        if (
          Array.isArray(c.applicableFeeHeadCodes) &&
          c.applicableFeeHeadCodes.length &&
          !c.applicableFeeHeadCodes.includes(rawItem.feeHeadCode)
        ) {
          continue;
        }
        const availCap = remainingCap.get(c.id) ?? Infinity;
        if (availCap <= 0) continue;

        const rawOff =
          c.type === 'percentage'
            ? (base * Number(c.value || 0)) / 100
            : Number(c.value || 0);
        const usable = Math.min(rawOff, availCap, Math.max(0, base - totalDiscount));
        if (usable > 0) {
          totalDiscount = roundMoney(totalDiscount + usable);
          if (Number.isFinite(availCap)) {
            remainingCap.set(c.id, roundMoney(availCap - usable));
          }
        }
      }

      const maxAllowedDiscount = Math.max(0, base - lockedFloor);
      const finalDiscount = Math.min(totalDiscount, maxAllowedDiscount);
      return { ...rawItem, discountAmount: roundMoney(finalDiscount) };
    });

    return recomputeInvoiceRollup({ ...inv, items: nextItems });
  });
}

export async function syncStudentLedgerInStore(
  store,
  reqOrCtx,
  studentId,
  { session: explicitSession = null, settingsDoc = null, now = new Date() } = {}
) {
  const session = explicitSession || (await resolveBillingSession(store));
  const sessionId = idOf(session);
  const student = await store.get('students', studentId);
  if (!student) throw academicError('Student not found.', 404);

  const settings = settingsDoc || (await readSettingsDoc(reqOrCtx));
  const globalPolicies = normalizeGlobalPolicies(settings);
  const campusLocation = schoolAddress(settings);

  const [
    enrollment,
    feeHeads,
    classStructures,
    transportConfigs,
    hostelConfigs,
    hostelAllocations,
    transportAllocations,
    transportRuns,
    transportRoutes,
    transportVehicles,
    concessionMasters,
    existingPlans,
    existingInvoicesRaw,
    allSessionInvoices,
  ] = await Promise.all([
    store.one('studentSessionHistories', { sessionId, studentId: idOf(student) }),
    ensureSystemFeeHeads(reqOrCtx),
    store.find('classFeeStructures', { sessionId }),
    store.find('transportFeeConfigs', { sessionId }),
    store.find('hostelFeeConfigs', { sessionId }),
    store.find('hostelAllocations', { sessionId, studentId: idOf(student) }),
    store.find('transportAllocations', { sessionId, studentId: idOf(student) }),
    store.find('transportRuns', { sessionId }),
    store.find('transportRoutes'),
    store.find('transportVehicles'),
    store.find('feeConcessionMasters', { sessionId }),
    store.find('studentFeePlans', { sessionId, studentId: idOf(student) }),
    store.find('feeInvoices', { sessionId, studentId: idOf(student) }),
    store.find('feeInvoices', { sessionId }),
  ]);

  const studentClass = normalizeClassName(
    enrollment?.className || student.class || student.className
  );
  const classStructure =
    classStructures.find((cs) => cs.className === studentClass && cs.isActive !== false) || null;
  const transportConfig = transportConfigs[0] || null;
  const isHosteller =
    String(student.studentType || '').toLowerCase() === 'hosteller' ||
    hostelAllocations.some((a) => a.active);
  const isUnavailable = ['hold', 'transferred', 'Passout', 'Pass Out', 'graduated'].includes(
    student.status
  );
  const stopAtDate = isUnavailable ? student.updatedAt || now : null;
  const joinDate = student.joiningDate || student.admissionDate || null;

  let plan = existingPlans[0] || null;
  if (!plan) {
    plan = await store.create('studentFeePlans', {
      sessionId,
      sessionName: session.sessionName,
      studentId: idOf(student),
      studentName: student.name,
      admissionNumber: student.admissionNumber,
      className: studentClass || '',
      sectionName: enrollment?.sectionName || student.section || '',
      admissionType: student.admissionType || 'New Admission',
      studentType: isHosteller ? 'Hosteller' : student.studentType || 'Day Scholar',
      classStructureId: classStructure ? idOf(classStructure) : null,
      concessions: [],
      optionalOptIns: [],
      creditBalance: 0,
      depositHeld: 0,
      depositRefunded: 0,
      lastSyncedAt: now,
    });
  }

  const nextConcessions = await detectAndAttachAutoConcessions(
    store,
    sessionId,
    student,
    plan,
    concessionMasters
  );

  const sessionMonths = listSessionMonths(session.startDate, session.endDate);
  const headsByCode = new Map(
    (feeHeads || []).map((h) => [String(h.code || '').toUpperCase(), h])
  );

  const desiredLines = [
    ...buildDesiredClassItems(classStructure, student, sessionMonths, headsByCode, globalPolicies, {
      isHosteller,
      joinDate: joinDate ? new Date(joinDate) : null,
      stopAtDate: stopAtDate ? new Date(stopAtDate) : null,
    }),
    ...buildDesiredHostelItems(
      hostelAllocations,
      hostelConfigs,
      sessionMonths,
      headsByCode,
      globalPolicies,
      { stopAtDate, existingInvoices: existingInvoicesRaw }
    ),
    ...buildDesiredTransportItems(
      transportAllocations.filter((a) => !a.endedAt),
      transportConfig,
      transportRuns,
      transportRoutes,
      transportVehicles,
      campusLocation,
      sessionMonths,
      headsByCode,
      globalPolicies,
      { stopAtDate, existingInvoices: existingInvoicesRaw }
    ),
    ...buildDesiredRuleAndOptInItems(
      feeHeads,
      student,
      plan,
      sessionMonths,
      globalPolicies,
      { isHosteller, studentClass, stopAtDate }
    ),
  ];

  const desiredByKey = new Map(desiredLines.map((line) => [line.itemKey, line]));
  const workingInvoices = existingInvoicesRaw.map((inv) => ({
    ...inv,
    items: (inv.items || []).map((it) => ({ ...it })),
  }));

  let extraWalletCredit = 0;
  const managedAutoSources = new Set(['class_structure', 'hostel', 'transport', 'opt_in']);

  // 1. Differential update or void stale auto-generated items in existing invoices
  const existingKeySet = new Set();
  for (const inv of workingInvoices) {
    if (inv.status === 'voided') continue;
    for (let i = 0; i < inv.items.length; i += 1) {
      const it = inv.items[i];
      if (!it.itemKey) continue;
      existingKeySet.add(it.itemKey);

      const desired = desiredByKey.get(it.itemKey);
      if (desired && !it.isVoided) {
        if (Number(it.paidAmount || 0) === 0 && Number(it.waivedAmount || 0) === 0 && !it.isManualEdit) {
          inv.items[i] = {
            ...it,
            feeHeadName: desired.feeHeadName,
            baseAmount: desired.baseAmount,
            taxRate: desired.taxRate,
            description: desired.description,
            isRefundable: desired.isRefundable,
            isDiscountable: desired.isDiscountable,
            allowPartialPayment: desired.allowPartialPayment,
            allocationPriority: desired.allocationPriority,
          };
        }
      } else if (
        !desired &&
        !it.isVoided &&
        !it.isManualEdit &&
        managedAutoSources.has(it.sourceModule)
      ) {
        // One-time deposits stay unless explicitly refunded
        if (it.accountingType === 'liability_deposit' && Number(it.paidAmount || 0) > 0) {
          continue;
        }
        if (Number(it.paidAmount || 0) === 0 && Number(it.waivedAmount || 0) === 0) {
          inv.items[i] = { ...it, isVoided: true };
        } else if (['hostel', 'transport'].includes(it.sourceModule) && Number(it.paidAmount || 0) > 0) {
          // Student left hostel/transport after prepaying this future/cancelled month -> convert prepaid portion into credit wallet
          extraWalletCredit = roundMoney(extraWalletCredit + Number(it.paidAmount || 0));
          inv.items[i] = {
            ...it,
            isVoided: true,
            description: `${it.description} [Prepaid transferred to credit wallet]`,
          };
        }
      }
    }
  }

  // 2. Group new desired items into matching bucket invoices or create new invoices
  const newLinesByBucket = new Map();
  for (const line of desiredLines) {
    if (existingKeySet.has(line.itemKey)) continue;
    const list = newLinesByBucket.get(line.bucketKey) || [];
    list.push(line);
    newLinesByBucket.set(line.bucketKey, list);
  }

  const allNumberDocs = [...allSessionInvoices, ...workingInvoices];
  for (const [bucketKey, lines] of newLinesByBucket.entries()) {
    const sample = lines[0];
    const targetInv = workingInvoices.find(
      (inv) =>
        inv.status !== 'voided' &&
        inv.billingPeriodKey === sample.periodKey &&
        inv.invoiceType === sample.invoiceType &&
        !inv.voidedAt
    );

    const newItemDocs = lines.map((l) => ({
      itemKey: l.itemKey,
      feeHeadId: l.feeHeadId || null,
      feeHeadCode: l.feeHeadCode,
      feeHeadName: l.feeHeadName,
      category: l.category,
      accountingType: l.accountingType,
      sourceModule: l.sourceModule,
      sourceRefId: l.sourceRefId || '',
      description: l.description,
      baseAmount: l.baseAmount,
      discountAmount: 0,
      taxAmount: 0,
      taxRate: l.taxRate || 0,
      fineAmount: 0,
      netAmount: l.baseAmount,
      paidAmount: 0,
      waivedAmount: 0,
      balanceDue: l.baseAmount,
      isRefundable: Boolean(l.isRefundable),
      isDiscountable: Boolean(l.isDiscountable),
      allowPartialPayment: l.allowPartialPayment !== false,
      isOptional: Boolean(l.isOptional),
      allocationPriority: l.allocationPriority || 50,
    }));

    if (targetInv) {
      targetInv.items.push(...newItemDocs);
    } else {
      const invNumber = buildSequenceNumber(globalPolicies.invoicePrefix || 'INV', allNumberDocs, 'invoiceNumber');
      const createdShell = {
        invoiceNumber: invNumber,
        sessionId,
        sessionName: session.sessionName,
        studentId: idOf(student),
        studentName: student.name,
        admissionNumber: student.admissionNumber,
        className: studentClass || '',
        sectionName: enrollment?.sectionName || student.section || '',
        planId: idOf(plan),
        invoiceType: sample.invoiceType,
        billingPeriodKey: sample.periodKey,
        title: `${sample.periodLabel} Fee Challan`,
        issueDate: now,
        dueDate: sample.dueDate,
        graceDays: sample.graceDays,
        items: newItemDocs,
        status: 'unpaid',
      };
      allNumberDocs.push(createdShell);
      workingInvoices.push(createdShell);
    }
  }

  // 3. Apply Concessions + Recompute Fines & Persist
  const discountedInvoices = applyConcessionsToInvoices(workingInvoices, nextConcessions);
  const fineAllowed = !plan.fineFrozenUntil || new Date(plan.fineFrozenUntil) <= now;
  const persistedInvoices = [];

  for (const rawInv of discountedInvoices) {
    let inv = recomputeInvoiceRollup(rawInv);

    if (
      fineAllowed &&
      inv.status !== 'voided' &&
      inv.status !== 'paid' &&
      inv.status !== 'pending_clearance'
    ) {
      const fineTargetAmt = computeLateFineAmount(
        inv,
        globalPolicies,
        classStructure?.lateFineOverride,
        now
      );
      const existingFineItemIdx = (inv.items || []).findIndex(
        (it) => !it.isVoided && it.itemKey === 'fine:LATE_FINE'
      );
      if (fineTargetAmt > 0) {
        if (existingFineItemIdx >= 0) {
          const prevFine = inv.items[existingFineItemIdx];
          if (
            Number(prevFine.paidAmount || 0) === 0 &&
            Number(prevFine.waivedAmount || 0) === 0 &&
            Number(prevFine.baseAmount || 0) < fineTargetAmt
          ) {
            inv.items[existingFineItemIdx] = { ...prevFine, baseAmount: fineTargetAmt };
          }
        } else {
          const lateHead = headsByCode.get('LATE_FINE') || {};
          inv.items.push({
            itemKey: 'fine:LATE_FINE',
            feeHeadId: idOf(lateHead) || null,
            feeHeadCode: 'LATE_FINE',
            feeHeadName: lateHead.name || 'Late Payment Fine',
            category: 'fine',
            accountingType: 'fine',
            sourceModule: 'custom',
            sourceRefId: 'auto_late_fine',
            description: 'Overdue late payment surcharge',
            baseAmount: fineTargetAmt,
            discountAmount: 0,
            taxAmount: 0,
            taxRate: 0,
            fineAmount: 0,
            netAmount: fineTargetAmt,
            paidAmount: 0,
            waivedAmount: 0,
            balanceDue: fineTargetAmt,
            isRefundable: false,
            isDiscountable: false,
            allowPartialPayment: false,
            isOptional: false,
            allocationPriority: 2,
          });
        }
        inv.fineLastAssessedAt = now;
        inv = recomputeInvoiceRollup(inv);
      }
    }

    if (inv._id || inv.id) {
      persistedInvoices.push(await store.update('feeInvoices', idOf(inv), inv));
    } else if (inv.items.length > 0) {
      persistedInvoices.push(await store.create('feeInvoices', inv));
    }
  }

  const depositPaidTotal = roundMoney(
    persistedInvoices
      .filter((i) => i.status !== 'voided')
      .flatMap((i) => i.items || [])
      .filter((it) => !it.isVoided && it.accountingType === 'liability_deposit')
      .reduce((s, it) => s + Number(it.paidAmount || 0), 0)
  );

  const updatedPlan = await store.update('studentFeePlans', idOf(plan), {
    className: studentClass || plan.className,
    sectionName: enrollment?.sectionName || student.section || plan.sectionName,
    admissionType: student.admissionType || plan.admissionType,
    studentType: isHosteller ? 'Hosteller' : student.studentType || 'Day Scholar',
    classStructureId: classStructure ? idOf(classStructure) : null,
    concessions: nextConcessions,
    creditBalance: roundMoney(Number(plan.creditBalance || 0) + extraWalletCredit),
    depositHeld: Math.max(0, roundMoney(depositPaidTotal - Number(plan.depositRefunded || 0))),
    lastSyncedAt: now,
  });

  await syncLegacyFeeProjection(store, sessionId, student, { invoices: persistedInvoices });
  return { plan: updatedPlan, invoices: persistedInvoices, globalPolicies, session };
}

export async function syncStudentFees(req, studentId, opts = {}) {
  return writeProcurement(req, FINANCE_COLLECTIONS, async (store) => {
    const scope = getAcademicScope();
    if (scope?.readOnly) {
      const session = await resolveBillingSession(store, opts.sessionId);
      const invoices = await store.find('feeInvoices', { sessionId: idOf(session), studentId });
      const plan = await store.one('studentFeePlans', { sessionId: idOf(session), studentId });
      return { plan, invoices, session };
    }
    return syncStudentLedgerInStore(store, req, studentId, opts);
  });
}

export async function syncStudentFeesSafely(req, studentId, opts = {}) {
  if (!studentId) return null;
  try {
    return await syncStudentFees(req, String(studentId), opts);
  } catch (err) {
    if (err?.statusCode !== 404 && err?.statusCode !== 409) {
      console.warn(`syncStudentFeesSafely non-blocking notice (${studentId}):`, err.message);
    }
    return null;
  }
}

export async function syncAllClassOrSessionFees(req, { className = '', sessionId = '' } = {}) {
  const settingsDoc = await readSettingsDoc(req);
  return writeProcurement(req, FINANCE_COLLECTIONS, async (store) => {
    const session = await resolveBillingSession(store, sessionId);
    const sid = idOf(session);
    const enrollments = await store.find('studentSessionHistories', {
      sessionId: sid,
      status: 'active',
    });
    const normTarget = className ? normalizeClassName(className) : '';
    const filteredEnrollments = normTarget
      ? enrollments.filter((e) => normalizeClassName(e.className) === normTarget)
      : enrollments;

    const synced = [];
    for (const enr of filteredEnrollments) {
      const res = await syncStudentLedgerInStore(store, req, String(enr.studentId), {
        session,
        settingsDoc,
      });
      synced.push({ studentId: String(enr.studentId), invoicesCount: res.invoices.length });
    }
    return { sessionName: session.sessionName, count: synced.length, synced };
  });
}

export async function addCustomFeeCharge(req, body = {}) {
  const {
    studentId,
    studentIds = [],
    className = '',
    feeHeadId,
    feeHeadCode,
    title,
    amount,
    dueDate,
    description = '',
    category = 'custom',
    accountingType = 'revenue',
    taxRate = 0,
    isRefundable = false,
    isDiscountable = true,
    allowPartialPayment = true,
    sourceModule = 'custom',
    sourceRefId = '',
  } = body;

  const settingsDoc = await readSettingsDoc(req);
  const globalPolicies = normalizeGlobalPolicies(settingsDoc);

  return writeProcurement(req, FINANCE_COLLECTIONS, async (store) => {
    const session = await resolveBillingSession(store, body.sessionId);
    const sessionId = idOf(session);
    const feeHeads = await ensureSystemFeeHeads(req);
    const pickedHead =
      feeHeads.find(
        (h) =>
          (feeHeadId && idOf(h) === String(feeHeadId)) ||
          (feeHeadCode && h.code === String(feeHeadCode).toUpperCase())
      ) || null;

    const unitAmount = nonNegativeMoney(amount ?? pickedHead?.defaultAmount, -1);
    if (unitAmount <= 0) throw academicError('Enter a valid fee amount greater than zero.');

    const resolvedName = cleanText(title || pickedHead?.name, 120);
    if (!resolvedName) throw academicError('Enter a fee head or charge title.');

    const resolvedCode = cleanText(
      pickedHead?.code || resolvedName.toUpperCase().replace(/[^A-Z0-9]+/g, '_'),
      40
    );

    const targets = new Set();
    if (studentId) targets.add(String(studentId));
    if (Array.isArray(studentIds)) studentIds.forEach((id) => id && targets.add(String(id)));
    if (className) {
      const normCls = normalizeClassName(className);
      const enrs = await store.find('studentSessionHistories', { sessionId, status: 'active' });
      enrs
        .filter((e) => normalizeClassName(e.className) === normCls)
        .forEach((e) => targets.add(String(e.studentId)));
    }
    if (!targets.size) throw academicError('Select at least one student or target class.');

    const parsedDue = dueDate ? new Date(dueDate) : new Date(Date.now() + 15 * 24 * 60 * 60 * 1000);
    const safeDue = Number.isFinite(parsedDue.getTime()) ? parsedDue : new Date();
    const existingAll = await store.find('feeInvoices', { sessionId });

    const createdInvoices = [];
    for (const tid of targets) {
      const student = await store.get('students', tid);
      if (!student) continue;
      const plan =
        (await store.one('studentFeePlans', { sessionId, studentId: tid })) ||
        (await syncStudentLedgerInStore(store, req, tid, { session, settingsDoc })).plan;

      const invNumber = buildSequenceNumber(
        globalPolicies.invoicePrefix || 'INV',
        [...existingAll, ...createdInvoices],
        'invoiceNumber'
      );
      const itemKey = `${sourceModule}:${resolvedCode}:${randomUUID().slice(0, 8)}`;
      const effType = pickedHead?.accountingType || accountingType;
      const effTax = Number(taxRate ?? pickedHead?.taxRate ?? 0);

      const invPayload = recomputeInvoiceRollup({
        invoiceNumber: invNumber,
        sessionId,
        sessionName: session.sessionName,
        studentId: tid,
        studentName: student.name,
        admissionNumber: student.admissionNumber,
        className: student.class || student.className || '',
        sectionName: student.section || '',
        planId: idOf(plan),
        invoiceType: sourceModule === 'library' || sourceModule === 'inventory' ? 'supplementary' : 'custom',
        billingPeriodKey: monthKeyFromDate(safeDue) || 'CUSTOM',
        title: resolvedName,
        issueDate: new Date(),
        dueDate: safeDue,
        graceDays: globalPolicies.invoiceGraceDays ?? 7,
        items: [
          {
            itemKey,
            feeHeadId: pickedHead ? idOf(pickedHead) : null,
            feeHeadCode: resolvedCode,
            feeHeadName: resolvedName,
            category: pickedHead?.category || category,
            accountingType: effType,
            sourceModule,
            sourceRefId: cleanText(sourceRefId, 100),
            description: cleanText(description, 250) || resolvedName,
            baseAmount: unitAmount,
            discountAmount: 0,
            taxAmount: 0,
            taxRate: effTax,
            fineAmount: 0,
            netAmount: unitAmount,
            paidAmount: 0,
            waivedAmount: 0,
            balanceDue: unitAmount,
            isRefundable: Boolean(pickedHead?.isRefundable ?? isRefundable),
            isDiscountable:
              effType === 'liability_deposit' || effType === 'fine'
                ? false
                : Boolean(pickedHead?.isDiscountable ?? isDiscountable),
            allowPartialPayment:
              effType === 'liability_deposit' || effType === 'fine'
                ? false
                : Boolean(pickedHead?.allowPartialPayment ?? allowPartialPayment),
            isOptional: Boolean(pickedHead?.isOptional),
            allocationPriority: Number(pickedHead?.allocationPriority || 50),
            isManualEdit: true,
          },
        ],
        notes: cleanText(description, 400),
      });

      const created = await store.create('feeInvoices', invPayload);
      createdInvoices.push(created);
      await syncLegacyFeeProjection(store, sessionId, student);
    }

    return { count: createdInvoices.length, invoices: createdInvoices };
  });
}

export async function postLibraryFineToFees(req, loanId) {
  const settingsDoc = await readSettingsDoc(req);
  const globalPolicies = normalizeGlobalPolicies(settingsDoc);
  return writeProcurement(req, FINANCE_COLLECTIONS, async (store) => {
    const loan = await store.get('library', loanId);
    if (!loan) throw academicError('Library loan record not found.', 404);
    if (String(loan.borrowerType || 'student') !== 'student' || !loan.studentId) {
      throw academicError('Only student library fines can be transferred to Student Fees.', 400);
    }
    const fineRemaining = roundMoney(
      Math.max(0, Number(loan.fine || 0) - Number(loan.finePaid || 0) - Number(loan.fineWaived || 0))
    );
    if (fineRemaining <= 0 || ['paid', 'waived'].includes(loan.fineStatus)) {
      throw academicError('This library loan has no unpaid fine remaining.', 400);
    }

    const session = await resolveBillingSession(store, loan.sessionId);
    const sessionId = idOf(session);
    const existing = (await store.find('feeInvoices', { sessionId, studentId: String(loan.studentId) }))
      .find(
        (inv) =>
          inv.status !== 'voided' &&
          (inv.items || []).some(
            (it) => !it.isVoided && it.sourceModule === 'library' && it.sourceRefId === idOf(loan)
          )
      );
    if (existing) {
      throw academicError('This library fine is already posted to the student fee ledger.', 409);
    }

    const student = await store.get('students', String(loan.studentId));
    if (!student) throw academicError('Student not found.', 404);
    const feeHeads = await ensureSystemFeeHeads(req);
    const libHead = feeHeads.find((h) => h.code === 'LIBRARY_FINE') || {};
    const existingAll = await store.find('feeInvoices', { sessionId });

    const inv = await store.create(
      'feeInvoices',
      recomputeInvoiceRollup({
        invoiceNumber: buildSequenceNumber(globalPolicies.invoicePrefix || 'INV', existingAll, 'invoiceNumber'),
        sessionId,
        sessionName: session.sessionName,
        studentId: idOf(student),
        studentName: student.name,
        admissionNumber: student.admissionNumber,
        className: student.class || '',
        sectionName: student.section || '',
        invoiceType: 'supplementary',
        billingPeriodKey: monthKeyFromDate(new Date()),
        title: `Library Fine — ${loan.bookTitle || 'Book Loan'}`,
        issueDate: new Date(),
        dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        graceDays: 0,
        items: [
          {
            itemKey: `library:${idOf(loan)}`,
            feeHeadId: idOf(libHead) || null,
            feeHeadCode: 'LIBRARY_FINE',
            feeHeadName: libHead.name || 'Library Overdue / Lost Book Fine',
            category: 'library',
            accountingType: 'fine',
            sourceModule: 'library',
            sourceRefId: idOf(loan),
            description: `${loan.bookTitle || 'Library Book'} (${loan.status === 'lost' ? 'Lost copy' : 'Overdue fine'})`,
            baseAmount: fineRemaining,
            discountAmount: 0,
            taxAmount: 0,
            taxRate: 0,
            fineAmount: 0,
            netAmount: fineRemaining,
            paidAmount: 0,
            waivedAmount: 0,
            balanceDue: fineRemaining,
            isRefundable: false,
            isDiscountable: false,
            allowPartialPayment: false,
            allocationPriority: Number(libHead.allocationPriority || 6),
            isManualEdit: true,
          },
        ],
      })
    );
    await syncLegacyFeeProjection(store, sessionId, student);
    return { invoice: inv };
  });
}

export async function postInventoryIssuanceToFees(req, issuanceId) {
  const settingsDoc = await readSettingsDoc(req);
  const globalPolicies = normalizeGlobalPolicies(settingsDoc);
  return writeProcurement(req, FINANCE_COLLECTIONS, async (store) => {
    const issuance = await store.get('inventoryIssuances', issuanceId);
    if (!issuance) throw academicError('Inventory issuance record not found.', 404);
    if (issuance.recipientType !== 'student' || !issuance.studentId) {
      throw academicError('Only student inventory issuances can be billed to Student Fees.', 400);
    }
    if (issuance.billingType !== 'billable' || Number(issuance.totalAmount || 0) <= 0) {
      throw academicError('This issuance is complimentary or has zero billable amount.', 400);
    }
    const session = await resolveBillingSession(store, issuance.sessionId);
    const sessionId = idOf(session);
    const student = await store.get('students', String(issuance.studentId));
    if (!student) throw academicError('Student not found.', 404);

    const existing = (await store.find('feeInvoices', { sessionId, studentId: idOf(student) }))
      .find(
        (inv) =>
          inv.status !== 'voided' &&
          (inv.items || []).some(
            (it) => !it.isVoided && it.sourceModule === 'inventory' && it.sourceRefId === idOf(issuance)
          )
      );
    if (existing) throw academicError('This issuance is already billed in Student Fees.', 409);

    const feeHeads = await ensureSystemFeeHeads(req);
    const invHead = feeHeads.find((h) => h.code === 'INVENTORY_BILL') || {};
    const existingAll = await store.find('feeInvoices', { sessionId });
    const amt = roundMoney(issuance.totalAmount);

    const inv = await store.create(
      'feeInvoices',
      recomputeInvoiceRollup({
        invoiceNumber: buildSequenceNumber(globalPolicies.invoicePrefix || 'INV', existingAll, 'invoiceNumber'),
        sessionId,
        sessionName: session.sessionName,
        studentId: idOf(student),
        studentName: student.name,
        admissionNumber: student.admissionNumber,
        className: student.class || '',
        sectionName: student.section || '',
        invoiceType: 'supplementary',
        billingPeriodKey: monthKeyFromDate(new Date()),
        title: `Store Bill — ${issuance.issuanceNumber || 'Student Issue'}`,
        issueDate: new Date(),
        dueDate: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000),
        graceDays: globalPolicies.invoiceGraceDays ?? 7,
        items: [
          {
            itemKey: `inventory:${idOf(issuance)}`,
            feeHeadId: idOf(invHead) || null,
            feeHeadCode: 'INVENTORY_BILL',
            feeHeadName: invHead.name || 'Uniform, Books & Store Billables',
            category: 'inventory',
            accountingType: 'revenue',
            sourceModule: 'inventory',
            sourceRefId: idOf(issuance),
            description: `Issuance #${issuance.issuanceNumber || idOf(issuance)}`,
            baseAmount: amt,
            discountAmount: 0,
            taxAmount: 0,
            taxRate: Number(invHead.taxRate || 0),
            fineAmount: 0,
            netAmount: amt,
            paidAmount: 0,
            waivedAmount: 0,
            balanceDue: amt,
            isRefundable: false,
            isDiscountable: false,
            allowPartialPayment: true,
            allocationPriority: Number(invHead.allocationPriority || 40),
            isManualEdit: true,
          },
        ],
      })
    );
    await syncLegacyFeeProjection(store, sessionId, student);
    return { invoice: inv };
  });
}

export async function applyStudentConcession(req, studentId, body = {}) {
  const settingsDoc = await readSettingsDoc(req);
  return writeProcurement(req, FINANCE_COLLECTIONS, async (store) => {
    const session = await resolveBillingSession(store, body.sessionId);
    const sessionId = idOf(session);
    const synced = await syncStudentLedgerInStore(store, req, studentId, { session, settingsDoc });

    let payload = null;
    if (body.concessionId) {
      const master = await store.get('feeConcessionMasters', body.concessionId);
      if (!master) throw academicError('Concession template not found.', 404);
      payload = {
        id: randomUUID(),
        concessionId: idOf(master),
        name: master.name,
        code: master.code,
        type: master.type,
        value: master.value,
        maxAnnualCap: master.maxAnnualCap,
        applicableCategories: master.applicableCategories || [],
        applicableFeeHeadCodes: master.applicableFeeHeadCodes || [],
        excludeDeposit: master.excludeDeposit !== false,
        autoRule: master.autoRule || 'none',
        status: 'approved',
        reason: cleanText(body.reason || master.description, 250),
        appliedBy: req.user?._id || req.user?.id || null,
        appliedByName: req.user?.name || req.user?.username || 'Administrator',
        approvedBy: req.user?._id || req.user?.id || null,
        appliedAt: new Date(),
      };
    } else {
      const name = cleanText(body.name, 100);
      const type = body.type === 'fixed' ? 'fixed' : 'percentage';
      const value = nonNegativeMoney(body.value, -1);
      if (!name || value <= 0) throw academicError('Provide a valid concession name and value.');
      if (type === 'percentage' && value > 100) {
        throw academicError('Percentage concession cannot exceed 100%.');
      }
      payload = {
        id: randomUUID(),
        concessionId: null,
        name,
        code: name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 30),
        type,
        value,
        maxAnnualCap: body.maxAnnualCap != null && body.maxAnnualCap !== '' ? Number(body.maxAnnualCap) : null,
        applicableCategories: Array.isArray(body.applicableCategories) ? body.applicableCategories : [],
        applicableFeeHeadCodes: Array.isArray(body.applicableFeeHeadCodes) ? body.applicableFeeHeadCodes : [],
        excludeDeposit: true,
        autoRule: 'none',
        status: 'approved',
        reason: cleanText(body.reason, 250),
        appliedBy: req.user?._id || req.user?.id || null,
        appliedByName: req.user?.name || req.user?.username || 'Administrator',
        approvedBy: req.user?._id || req.user?.id || null,
        appliedAt: new Date(),
      };
    }

    const updatedConcessions = [...(synced.plan.concessions || []), payload];
    const updatedPlan = await store.update('studentFeePlans', idOf(synced.plan), {
      concessions: updatedConcessions,
    });
    const discounted = applyConcessionsToInvoices(synced.invoices, updatedConcessions);
    const savedInvs = [];
    for (const inv of discounted) {
      savedInvs.push(await store.update('feeInvoices', idOf(inv), inv));
    }
    const student = await store.get('students', studentId);
    await syncLegacyFeeProjection(store, sessionId, student, { invoices: savedInvs });
    return { plan: updatedPlan, invoices: savedInvs };
  });
}

export async function removeStudentConcession(req, studentId, concessionEntryId) {
  const settingsDoc = await readSettingsDoc(req);
  return writeProcurement(req, FINANCE_COLLECTIONS, async (store) => {
    const session = await resolveBillingSession(store);
    const sessionId = idOf(session);
    const plan = await store.one('studentFeePlans', { sessionId, studentId });
    if (!plan) throw academicError('Student fee plan not found.', 404);
    const nextConcessions = (plan.concessions || []).filter((c) => c.id !== concessionEntryId);
    const updatedPlan = await store.update('studentFeePlans', idOf(plan), {
      concessions: nextConcessions,
    });
    const invoices = await store.find('feeInvoices', { sessionId, studentId });
    const recomputed = applyConcessionsToInvoices(invoices, nextConcessions);
    const savedInvs = [];
    for (const inv of recomputed) {
      savedInvs.push(await store.update('feeInvoices', idOf(inv), inv));
    }
    const student = await store.get('students', studentId);
    await syncLegacyFeeProjection(store, sessionId, student, { invoices: savedInvs });
    return { plan: updatedPlan, invoices: savedInvs };
  });
}

export async function waiveInvoiceBalance(req, invoiceId, { amount, reason = '', itemKey = '' } = {}) {
  const waiveAmt = nonNegativeMoney(amount, -1);
  if (waiveAmt <= 0) throw academicError('Enter a valid waiver amount greater than zero.');
  const cleanReason = cleanText(reason, 250);
  if (!cleanReason) throw academicError('Enter a clear waiver justification reason.');

  return writeProcurement(req, FINANCE_COLLECTIONS, async (store) => {
    const inv = await store.get('feeInvoices', invoiceId);
    if (!inv || inv.status === 'voided') throw academicError('Invoice not found or voided.', 404);
    let remaining = waiveAmt;
    const items = (inv.items || []).map((it) => {
      if (remaining <= 0 || it.isVoided || Number(it.balanceDue || 0) <= 0) return it;
      if (itemKey && it.itemKey !== itemKey) return it;
      const apply = Math.min(remaining, Number(it.balanceDue || 0));
      remaining = roundMoney(remaining - apply);
      return {
        ...it,
        waivedAmount: roundMoney(Number(it.waivedAmount || 0) + apply),
      };
    });
    if (remaining >= waiveAmt) throw academicError('No matching unpaid balance found to waive.');
    const updatedInv = await store.update(
      'feeInvoices',
      idOf(inv),
      recomputeInvoiceRollup({
        ...inv,
        items,
        notes: [inv.notes, `Waiver: ${cleanReason}`].filter(Boolean).join(' | ').slice(0, 500),
      })
    );
    const student = await store.get('students', String(inv.studentId));
    if (student) await syncLegacyFeeProjection(store, String(inv.sessionId), student);
    return { invoice: updatedInv };
  });
}

export async function toggleOptionalOptIn(req, studentId, { feeHeadId, feeHeadCode, optIn = true } = {}) {
  const settingsDoc = await readSettingsDoc(req);
  return writeProcurement(req, FINANCE_COLLECTIONS, async (store) => {
    const session = await resolveBillingSession(store);
    const sessionId = idOf(session);
    const heads = await ensureSystemFeeHeads(req);
    const head = heads.find(
      (h) =>
        (feeHeadId && idOf(h) === String(feeHeadId)) ||
        (feeHeadCode && h.code === String(feeHeadCode).toUpperCase())
    );
    if (!head) throw academicError('Optional fee head not found.', 404);

    let synced = await syncStudentLedgerInStore(store, req, studentId, { session, settingsDoc });
    const currentOptIns = synced.plan.optionalOptIns || [];
    const nextOptIns = optIn
      ? currentOptIns.some((o) => o.feeHeadCode === head.code)
        ? currentOptIns
        : [
            ...currentOptIns,
            {
              feeHeadId: idOf(head),
              feeHeadCode: head.code,
              feeHeadName: head.name,
              amount: head.defaultAmount || 0,
              optedAt: new Date(),
            },
          ]
      : currentOptIns.filter((o) => o.feeHeadCode !== head.code);

    await store.update('studentFeePlans', idOf(synced.plan), { optionalOptIns: nextOptIns });
    return syncStudentLedgerInStore(store, req, studentId, { session, settingsDoc });
  });
}

export async function applyHostelMessRebate(req, studentId, { days, reason = '' } = {}) {
  const absentDays = Number(days);
  if (!Number.isInteger(absentDays) || absentDays < 1 || absentDays > 90) {
    throw academicError('Enter valid approved leave days (1–90).');
  }
  const settingsDoc = await readSettingsDoc(req);
  return writeProcurement(req, FINANCE_COLLECTIONS, async (store) => {
    const session = await resolveBillingSession(store);
    const sessionId = idOf(session);
    const alloc = await store.one('hostelAllocations', { sessionId, studentId, active: true });
    if (!alloc) throw academicError('Student does not have an active hostel allocation.', 404);
    const hc = await store.one('hostelFeeConfigs', { sessionId, hostelId: String(alloc.hostelId) });
    if (!hc || !hc.messRebateEnabled) {
      throw academicError('Mess rebate is disabled for this hostel in Payment Configuration.', 400);
    }
    if (absentDays < Number(hc.messRebateMinDays || 7)) {
      throw academicError(
        `Minimum ${hc.messRebateMinDays || 7} consecutive approved leave days are required for mess rebate.`
      );
    }
    const rebateAmt = roundMoney(absentDays * Number(hc.messRebatePerDay || 0));
    if (rebateAmt <= 0) {
      throw academicError('Configure a positive Rebate Credit Per Absent Day in Hostel Payment Configuration.');
    }

    const invoices = await store.find('feeInvoices', { sessionId, studentId });
    let remaining = rebateAmt;
    let appliedOnInvoices = 0;
    for (const inv of invoices.sort((a, b) => new Date(a.dueDate) - new Date(b.dueDate))) {
      if (remaining <= 0 || inv.status === 'voided' || Number(inv.balanceDue || 0) <= 0) continue;
      let changed = false;
      const items = (inv.items || []).map((it) => {
        if (remaining <= 0 || it.isVoided || it.feeHeadCode !== 'HOSTEL_MESS' || Number(it.balanceDue) <= 0) {
          return it;
        }
        const credit = Math.min(remaining, Number(it.balanceDue));
        remaining = roundMoney(remaining - credit);
        changed = true;
        return {
          ...it,
          waivedAmount: roundMoney(Number(it.waivedAmount || 0) + credit),
        };
      });
      if (changed) {
        appliedOnInvoices = roundMoney(appliedOnInvoices + (rebateAmt - remaining));
        await store.update(
          'feeInvoices',
          idOf(inv),
          recomputeInvoiceRollup({
            ...inv,
            items,
            notes: [inv.notes, `Mess Rebate (${absentDays}d): ${cleanText(reason, 120)}`]
              .filter(Boolean)
              .join(' | ')
              .slice(0, 500),
          })
        );
      }
    }

    const plan = await store.one('studentFeePlans', { sessionId, studentId });
    if (remaining > 0 && plan) {
      await store.update('studentFeePlans', idOf(plan), {
        creditBalance: roundMoney(Number(plan.creditBalance || 0) + remaining),
      });
    }
    const student = await store.get('students', studentId);
    if (student) await syncLegacyFeeProjection(store, sessionId, student);
    return { rebateAmount: rebateAmt, appliedToInvoices: roundMoney(rebateAmt - remaining), addedToWallet: remaining };
  });
}

export async function checkStudentNoDuesClearance(req, studentId) {
  const store = readProcurement(req);
  const settingsDoc = await readSettingsDoc(req);
  const globalPolicies = normalizeGlobalPolicies(settingsDoc);
  const session = await resolveBillingSession(store).catch(() => null);
  const sessionId = session ? idOf(session) : null;

  const invoices = sessionId
    ? await store.find('feeInvoices', { sessionId, studentId: String(studentId) })
    : [];
  const activeInvoices = invoices.filter((i) => i.status !== 'voided');
  const unpaidBalance = roundMoney(activeInvoices.reduce((s, i) => s + Number(i.balanceDue || 0), 0));
  const pendingCheques = roundMoney(
    activeInvoices.reduce((s, i) => s + Number(i.pendingClearanceAmount || 0), 0)
  );
  const plan = sessionId
    ? await store.one('studentFeePlans', { sessionId, studentId: String(studentId) })
    : null;

  const loans = await store.find('library', { studentId: String(studentId) });
  const unreturnedBooks = loans.filter((l) => !l.returnDate && l.status !== 'returned' && l.status !== 'lost');
  const unpaidLibraryFines = roundMoney(
    loans.reduce(
      (s, l) => s + Math.max(0, Number(l.fine || 0) - Number(l.finePaid || 0) - Number(l.fineWaived || 0)),
      0
    )
  );
  const activeHostel = sessionId
    ? await store.find('hostelAllocations', { sessionId, studentId: String(studentId), active: true })
    : [];
  const activeTransport = sessionId
    ? await store.find('transportAllocations', { sessionId, studentId: String(studentId) })
    : [];

  const blockers = [];
  if (globalPolicies.blockTcOnUnpaidFees && unpaidBalance > 0.01) {
    blockers.push(`Unpaid fees balance of ${globalPolicies.currencySymbol}${unpaidBalance}`);
  }
  if (pendingCheques > 0.01) {
    blockers.push(`Pending cheque realization of ${globalPolicies.currencySymbol}${pendingCheques}`);
  }
  if (unreturnedBooks.length > 0) {
    blockers.push(`${unreturnedBooks.length} unreturned library book(s)`);
  }
  if (unpaidLibraryFines > 0.01) {
    blockers.push(`Unpaid library fine of ${globalPolicies.currencySymbol}${unpaidLibraryFines}`);
  }

  return {
    cleared: blockers.length === 0,
    blockTcOnUnpaidFees: Boolean(globalPolicies.blockTcOnUnpaidFees),
    blockExamAdmitOnUnpaidFees: Boolean(globalPolicies.blockExamAdmitOnUnpaidFees),
    unpaidBalance,
    pendingCheques,
    unreturnedBooksCount: unreturnedBooks.length,
    unpaidLibraryFines,
    activeHostelCount: activeHostel.length,
    activeTransportCount: activeTransport.length,
    depositHeld: Number(plan?.depositHeld || 0),
    creditBalance: Number(plan?.creditBalance || 0),
    blockers,
  };
}

export async function carryForwardSessionBalancesInStore(store, sourceSession, targetSession, { studentIds = [] } = {}) {
  const sourceId = idOf(sourceSession);
  const targetId = idOf(targetSession);
  const sourceInvoices = await store.find('feeInvoices', { sessionId: sourceId });
  const sourcePlans = await store.find('studentFeePlans', { sessionId: sourceId });

  const planByStudent = new Map(sourcePlans.map((p) => [String(p.studentId), p]));
  const openByStudent = new Map();
  for (const inv of sourceInvoices) {
    if (inv.status === 'voided' || Number(inv.balanceDue || 0) <= 0) continue;
    const list = openByStudent.get(String(inv.studentId)) || [];
    list.push(inv);
    openByStudent.set(String(inv.studentId), list);
  }

  const allTargetStudents = new Set([
    ...studentIds.map(String),
    ...planByStudent.keys(),
    ...openByStudent.keys(),
  ]);

  let carriedCount = 0;
  const targetExistingInvoices = await store.find('feeInvoices', { sessionId: targetId });

  for (const sid of allTargetStudents) {
    const srcPlan = planByStudent.get(sid);
    const openInvs = openByStudent.get(sid) || [];
    const totalArrears = roundMoney(openInvs.reduce((s, i) => s + Number(i.balanceDue || 0), 0));
    const carryCredit = roundMoney(Number(srcPlan?.creditBalance || 0));
    const carryDeposit = roundMoney(Number(srcPlan?.depositHeld || 0));
    if (totalArrears <= 0 && carryCredit <= 0 && carryDeposit <= 0) continue;

    const student = await store.get('students', sid);
    if (!student) continue;

    let tgtPlan = await store.one('studentFeePlans', { sessionId: targetId, studentId: sid });
    if (!tgtPlan) {
      tgtPlan = await store.create('studentFeePlans', {
        sessionId: targetId,
        sessionName: targetSession.sessionName,
        studentId: sid,
        studentName: student.name,
        admissionNumber: student.admissionNumber,
        className: student.class || '',
        sectionName: student.section || '',
        admissionType: 'Promoted',
        studentType: srcPlan?.studentType || student.studentType || 'Day Scholar',
        concessions: [],
        optionalOptIns: [],
        creditBalance: carryCredit,
        depositHeld: carryDeposit,
      });
    } else if (carryCredit > 0 || carryDeposit > 0) {
      await store.update('studentFeePlans', idOf(tgtPlan), {
        creditBalance: roundMoney(Number(tgtPlan.creditBalance || 0) + carryCredit),
        depositHeld: roundMoney(Number(tgtPlan.depositHeld || 0) + carryDeposit),
      });
    }

    if (totalArrears > 0) {
      const alreadyCarried = (await store.find('feeInvoices', { sessionId: targetId, studentId: sid })).some(
        (i) => String(i.sourceSessionId) === sourceId && i.invoiceType === 'arrears'
      );
      if (!alreadyCarried) {
        const invNumber = buildSequenceNumber('ARR', targetExistingInvoices, 'invoiceNumber');
        const arrearsInv = await store.create(
          'feeInvoices',
          recomputeInvoiceRollup({
            invoiceNumber: invNumber,
            sessionId: targetId,
            sessionName: targetSession.sessionName,
            studentId: sid,
            studentName: student.name,
            admissionNumber: student.admissionNumber,
            className: student.class || '',
            sectionName: student.section || '',
            planId: idOf(tgtPlan),
            invoiceType: 'arrears',
            billingPeriodKey: `ARR-${sourceSession.sessionName || sourceId}`,
            title: `Previous Session Arrears (${sourceSession.sessionName || 'Prior Session'})`,
            issueDate: new Date(),
            dueDate: new Date(Date.now() + 15 * 24 * 60 * 60 * 1000),
            graceDays: 0,
            sourceSessionId: sourceId,
            items: [
              {
                itemKey: `arrears:${sourceId}`,
                feeHeadCode: 'ARREARS',
                feeHeadName: `Prior Session Arrears (${sourceSession.sessionName || ''})`,
                category: 'academic',
                accountingType: 'revenue',
                sourceModule: 'arrears',
                sourceRefId: sourceId,
                description: `Unpaid net balance carried from ${sourceSession.sessionName || 'previous session'}`,
                baseAmount: totalArrears,
                discountAmount: 0,
                taxAmount: 0,
                taxRate: 0,
                fineAmount: 0,
                netAmount: totalArrears,
                paidAmount: 0,
                waivedAmount: 0,
                balanceDue: totalArrears,
                isRefundable: false,
                isDiscountable: false,
                allowPartialPayment: true,
                allocationPriority: 1,
                isManualEdit: true,
              },
            ],
          })
        );
        targetExistingInvoices.push(arrearsInv);
      }
    }
    await syncLegacyFeeProjection(store, targetId, student);
    carriedCount += 1;
  }

  return { carriedCount };
}
