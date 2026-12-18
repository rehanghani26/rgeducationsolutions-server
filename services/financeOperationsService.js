import { checkFallback } from '../config/db.js';
import FeePayment from '../models/FeePayment.js';
import { normalizeClassName } from '../utils/academicClass.js';
import { academicError, getAcademicScope } from '../utils/academicScope.js';
import { logActivity } from '../utils/activityLogger.js';
import { normalizeRole } from './roleAccessService.js';
import { getSchool, readProcurement, writeProcurement } from './procurementStore.js';
import { dispatchNotification } from './notificationService.js';
import { ensureSystemFeeHeads, normalizeGlobalPolicies, readPaymentSettings, resolveTransportFare } from './paymentConfigService.js';
import { schoolAddress } from './schoolSettingsService.js';
import {
  FINANCE_COLLECTIONS,
  resolveBillingSession,
  syncStudentLedgerInStore,
} from './financeBillingService.js';
import {
  allocatePaymentAmount,
  buildSequenceNumber,
  cleanText,
  createReceiptVerificationToken,
  idOf,
  monthKeyFromDate,
  nonNegativeMoney,
  recomputeInvoiceRollup,
  roundMoney,
  syncLegacyFeeProjection,
} from './financeHelpers.js';

export async function resolveAuthorizedStudentId(req, requestedStudentId = '') {
  const role = normalizeRole(req.user?.role);
  const store = readProcurement(req);
  const uid = String(req.user?._id || req.user?.id || '');
  const pid = String(req.user?.profileId || '');

  if (role === 'student') {
    const own =
      (pid ? await store.get('students', pid) : null) ||
      (uid ? (await store.get('students', uid)) || (await store.one('students', { user: uid })) : null);
    if (!own) throw academicError('Student profile not found for this account.', 404);
    const ownId = idOf(own);
    if (requestedStudentId && String(requestedStudentId) !== ownId) {
      throw academicError('Students can only access their own fee records.', 403);
    }
    return ownId;
  }

  if (role === 'parent') {
    const parent =
      (pid ? await store.get('parents', pid) : null) ||
      (uid ? await store.one('parents', { user: uid }) : null);
    const childIds = new Set((parent?.children || []).map(String));
    if (parent) {
      const linked = await store.find('students', { parentId: idOf(parent) });
      linked.forEach((s) => childIds.add(idOf(s)));
    }
    if (!childIds.size) throw academicError('No linked child records found for this parent account.', 404);
    const target = requestedStudentId ? String(requestedStudentId) : Array.from(childIds)[0];
    if (!childIds.has(target)) {
      throw academicError('Parents can only access fees for their linked children.', 403);
    }
    return target;
  }

  if (!requestedStudentId) throw academicError('Student ID is required.', 400);
  return String(requestedStudentId);
}

export async function listSelfChildrenFeeSummaries(req) {
  const role = normalizeRole(req.user?.role);
  const store = readProcurement(req);
  const uid = String(req.user?._id || req.user?.id || '');
  const pid = String(req.user?.profileId || '');
  const childIds = new Set();

  if (role === 'student') {
    const own =
      (pid ? await store.get('students', pid) : null) ||
      (uid ? (await store.get('students', uid)) || (await store.one('students', { user: uid })) : null);
    if (own) childIds.add(idOf(own));
  } else if (role === 'parent') {
    const parent =
      (pid ? await store.get('parents', pid) : null) ||
      (uid ? await store.one('parents', { user: uid }) : null);
    (parent?.children || []).forEach((c) => childIds.add(String(c)));
    if (parent) {
      const linked = await store.find('students', { parentId: idOf(parent) });
      linked.forEach((s) => childIds.add(idOf(s)));
    }
  }

  const results = [];
  for (const sid of childIds) {
    results.push(await getStudentFeeLedger(req, sid));
  }
  return results;
}

async function resolveStudentNotifyRecipients(store, student) {
  const recipients = [];
  if (!student) return recipients;
  recipients.push({
    userId: student.user || null,
    profileId: idOf(student),
    email: student.email || '',
    phone: student.contactNumber || '',
  });
  let parent = null;
  if (student.parentId) {
    parent = await store.get('parents', String(student.parentId)).catch(() => null);
  }
  if (parent || student.parentEmail || student.parentContact) {
    recipients.push({
      userId: parent?.user || null,
      email: parent?.email || student.parentEmail || '',
      phone: parent?.phone || student.parentContact || '',
    });
  }
  return recipients;
}

export async function dispatchFeeAlertSafe({
  schoolId,
  sessionId,
  eventKey,
  priority = 'normal',
  title,
  message,
  actionUrl = '/fees',
  entityType = 'fee_payment',
  entityId = '',
  actor = null,
  recipients = [],
  emailDetails = [],
  metadata = {},
}) {
  try {
    return await dispatchNotification({
      schoolId,
      sessionId,
      module: 'fees',
      eventKey,
      priority,
      title,
      message,
      actionUrl,
      entityType,
      entityId,
      actor,
      recipients,
      emailDetails,
      metadata,
    });
  } catch (err) {
    console.warn('dispatchFeeAlertSafe warning:', err.message);
    return null;
  }
}

export async function getStudentFeeLedger(req, rawStudentId, { sessionId: explicitSid } = {}) {
  const studentId = await resolveAuthorizedStudentId(req, rawStudentId);
  const scope = getAcademicScope();
  const store = readProcurement(req);
  const session = await resolveBillingSession(store, explicitSid);
  const sessionId = idOf(session);

  if (!scope?.readOnly && session.isCurrent) {
    await writeProcurement(req, FINANCE_COLLECTIONS, async (wStore) =>
      syncStudentLedgerInStore(wStore, req, studentId, { session })
    );
  }

  const readStore = readProcurement(req);
  const settings = await readPaymentSettings(req);
  const globalPolicies = normalizeGlobalPolicies(settings);

  const [
    student,
    enrollment,
    plan,
    invoices,
    payments,
    paymentRequests,
    refunds,
    feeHeads,
    concessionMasters,
    classStructures,
    hostelAllocations,
    hostelConfigs,
    transportAllocations,
    transportConfigList,
    transportRuns,
    transportRoutes,
    transportVehicles,
    libraryLoans,
  ] = await Promise.all([
    readStore.get('students', studentId),
    readStore.one('studentSessionHistories', { sessionId, studentId }),
    readStore.one('studentFeePlans', { sessionId, studentId }),
    readStore.find('feeInvoices', { sessionId, studentId }),
    readStore.find('feePayments', { sessionId, studentId }),
    readStore.find('feePaymentRequests', { sessionId, studentId }),
    readStore.find('feeRefunds', { sessionId, studentId }),
    ensureSystemFeeHeads(req),
    readStore.find('feeConcessionMasters', { sessionId }),
    readStore.find('classFeeStructures', { sessionId }),
    readStore.find('hostelAllocations', { sessionId, studentId }),
    readStore.find('hostelFeeConfigs', { sessionId }),
    readStore.find('transportAllocations', { sessionId, studentId }),
    readStore.find('transportFeeConfigs', { sessionId }),
    readStore.find('transportRuns', { sessionId }),
    readStore.find('transportRoutes'),
    readStore.find('transportVehicles'),
    readStore.find('library', { studentId }),
  ]);

  if (!student) throw academicError('Student not found.', 404);

  const activeInvoices = invoices
    .filter((i) => i.status !== 'voided')
    .sort((a, b) => new Date(a.dueDate || 0) - new Date(b.dueDate || 0));

  const totals = {
    subtotal: roundMoney(activeInvoices.reduce((s, i) => s + Number(i.subtotal || 0), 0)),
    discount: roundMoney(activeInvoices.reduce((s, i) => s + Number(i.totalDiscount || 0), 0)),
    tax: roundMoney(activeInvoices.reduce((s, i) => s + Number(i.totalTax || 0), 0)),
    fine: roundMoney(activeInvoices.reduce((s, i) => s + Number(i.totalFine || 0), 0)),
    grandTotal: roundMoney(activeInvoices.reduce((s, i) => s + Number(i.grandTotal || 0), 0)),
    paidAmount: roundMoney(activeInvoices.reduce((s, i) => s + Number(i.paidAmount || 0), 0)),
    waivedAmount: roundMoney(activeInvoices.reduce((s, i) => s + Number(i.waivedAmount || 0), 0)),
    pendingClearanceAmount: roundMoney(
      activeInvoices.reduce((s, i) => s + Number(i.pendingClearanceAmount || 0), 0)
    ),
    balanceDue: roundMoney(activeInvoices.reduce((s, i) => s + Number(i.balanceDue || 0), 0)),
    creditBalance: roundMoney(Number(plan?.creditBalance || 0)),
    depositHeld: roundMoney(Number(plan?.depositHeld || 0)),
  };

  const activeHostel = hostelAllocations.find((a) => a.active) || null;
  const activeHostelConfig = activeHostel
    ? hostelConfigs.find((hc) => String(hc.hostelId) === String(activeHostel.hostelId)) || null
    : null;

  const activeTransportAllocs = transportAllocations.filter((a) => !a.endedAt);
  let transportSummary = null;
  if (activeTransportAllocs.length && transportConfigList[0]) {
    const runsById = new Map(transportRuns.map((r) => [idOf(r), r]));
    const routesById = new Map(transportRoutes.map((r) => [idOf(r), r]));
    const vehiclesById = new Map(transportVehicles.map((v) => [idOf(v), v]));
    const firstRun = runsById.get(String(activeTransportAllocs[0].runId));
    const dirs = new Set(
      activeTransportAllocs.map((a) => runsById.get(String(a.runId))?.direction).filter(Boolean)
    );
    const hasShared = activeTransportAllocs.some(
      (a) => runsById.get(String(a.runId))?.sharedStops
    );
    const direction = hasShared || (dirs.has('pickup') && dirs.has('dropoff')) ? 'round_trip' : 'one_way';
    const route = firstRun ? routesById.get(String(firstRun.routeId)) : null;
    const vehicle = firstRun ? vehiclesById.get(String(firstRun.vehicleId)) : null;
    const stopId = activeTransportAllocs.find((a) => a.stopId)?.stopId || '';
    const fare = resolveTransportFare(transportConfigList[0], {
      route,
      stopId,
      vehicle,
      direction,
      campusLocation: schoolAddress(settings),
    });
    transportSummary = {
      routeName: route?.name || '',
      stopLabel: fare.stopLabel || '',
      vehicleName: vehicle?.name || '',
      vehicleType: vehicle?.vehicleType || '',
      direction,
      monthlyFare: fare.finalMonthlyFare,
      sourceLabel: fare.baseSourceLabel,
    };
  }

  const unpaidLibraryLoans = libraryLoans
    .map((l) => ({
      _id: idOf(l),
      bookTitle: l.bookTitle || 'Book',
      status: l.status,
      fine: Number(l.fine || 0),
      fineRemaining: roundMoney(
        Math.max(0, Number(l.fine || 0) - Number(l.finePaid || 0) - Number(l.fineWaived || 0))
      ),
      alreadyBilled: activeInvoices.some((inv) =>
        (inv.items || []).some(
          (it) => !it.isVoided && it.sourceModule === 'library' && it.sourceRefId === idOf(l)
        )
      ),
    }))
    .filter((l) => l.status === 'issued' || l.fineRemaining > 0);

  const studentClass = normalizeClassName(enrollment?.className || student.class || student.className);
  const classStructure = classStructures.find((cs) => cs.className === studentClass) || null;

  return {
    session: {
      _id: sessionId,
      sessionName: session.sessionName,
      isCurrent: Boolean(session.isCurrent),
      readOnly: !session.isCurrent,
    },
    student: {
      _id: idOf(student),
      name: student.name,
      admissionNumber: student.admissionNumber,
      rollNumber: student.rollNumber,
      className: studentClass || student.className || student.class || '',
      sectionName: enrollment?.sectionName || student.section || '',
      admissionType: student.admissionType || 'New Admission',
      studentType: plan?.studentType || student.studentType || 'Day Scholar',
      studentCategory: student.studentCategory || 'General',
      status: student.status || 'active',
      contactNumber: student.contactNumber || '',
      email: student.email || '',
      parentName: student.parentName || '',
      parentContact: student.parentContact || '',
      parentEmail: student.parentEmail || '',
    },
    globalPolicies,
    classStructure,
    hostelSummary: activeHostel
      ? {
          hostelName: activeHostel.hostelName,
          block: activeHostel.block,
          room: activeHostel.room,
          bed: activeHostel.bed,
          roomType: activeHostel.roomType,
          configured: Boolean(activeHostelConfig),
          messRebateEnabled: Boolean(activeHostelConfig?.messRebateEnabled),
        }
      : null,
    transportSummary,
    unpaidLibraryLoans,
    plan,
    totals,
    invoices: invoices.sort((a, b) => new Date(a.dueDate || 0) - new Date(b.dueDate || 0)),
    payments: payments.sort(
      (a, b) => new Date(b.paymentDate || b.createdAt || 0) - new Date(a.paymentDate || a.createdAt || 0)
    ),
    paymentRequests: paymentRequests.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)),
    refunds: refunds.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)),
    optionalHeads: feeHeads.filter((h) => h.isActive !== false && (h.isOptional || h.assignmentMode === 'opt_in')),
    feeHeads: feeHeads.filter((h) => h.isActive !== false),
    concessionMasters: concessionMasters.filter((m) => m.isActive !== false),
    clearance: {
      cleared:
        (!globalPolicies.blockTcOnUnpaidFees || totals.balanceDue <= 0.01) &&
        totals.pendingClearanceAmount <= 0.01 &&
        !unpaidLibraryLoans.some((l) => l.status === 'issued' || l.fineRemaining > 0),
      unpaidFees: totals.balanceDue,
      pendingCheques: totals.pendingClearanceAmount,
      libraryIssuesCount: unpaidLibraryLoans.length,
    },
  };
}

export async function syncLibraryItemsFromAllocations(store, allocations = []) {
  for (const alloc of allocations) {
    if (alloc.sourceModule !== 'library' || !alloc.sourceRefId) continue;
    const loan = await store.get('library', alloc.sourceRefId);
    if (!loan) continue;
    const nextPaid = roundMoney(Number(loan.finePaid || 0) + Number(alloc.amountApplied || 0));
    const remaining = Math.max(0, Number(loan.fine || 0) - nextPaid - Number(loan.fineWaived || 0));
    await store.update('library', idOf(loan), {
      finePaid: nextPaid,
      fineStatus: remaining <= 0.01 ? 'paid' : 'partial',
      finePaidAt: new Date(),
    });
  }
}

export async function applyReceiptInStore(
  store,
  req,
  {
    session,
    studentId,
    tenders = [],
    useWalletCredit = false,
    selectedInvoiceIds = [],
    selectedItemKeys = [],
    idempotencyKey = '',
    notes = '',
  }
) {
  const sessionId = idOf(session);
  const cleanIdem = cleanText(idempotencyKey, 120);
  if (cleanIdem) {
    const existing = await store.one('feePayments', { idempotencyKey: cleanIdem });
    if (existing) {
      return { payment: existing, duplicate: true };
    }
  }

  const settings = await readPaymentSettings(req);
  const globalPolicies = normalizeGlobalPolicies(settings);

  // Always make sure ledger exists cleanly
  const student = await store.get('students', studentId);
  if (!student) throw academicError('Student not found.', 404);

  let plan = await store.one('studentFeePlans', { sessionId, studentId });
  if (!plan) {
    const synced = await syncStudentLedgerInStore(store, req, studentId, { session, settingsDoc: settings });
    plan = synced.plan;
  }

  const invoices = (await store.find('feeInvoices', { sessionId, studentId }))
    .filter((i) => i.status !== 'voided')
    .map((i) => ({ ...i, items: (i.items || []).map((it) => ({ ...it })) }));
  const available = invoices.filter((invoice) => !invoice.pendingClearanceAmount);
  if (available.length !== invoices.length && (!globalPolicies.allowPartialPayment ||
      !available.some((invoice) => invoice.balanceDue > 0) ||
      invoices.some((invoice) => invoice.pendingClearanceAmount && selectedInvoiceIds.includes(idOf(invoice))))) {
    throw academicError('Clear or bounce the pending cheque before collecting these dues.', 409);
  }

  const validTenders = (Array.isArray(tenders) ? tenders : [])
    .map((t) => ({
      method: t.method || 'Cash',
      amount: nonNegativeMoney(t.amount, 0),
      reference: cleanText(t.reference, 100),
      bankName: cleanText(t.bankName, 80),
      chequeNumber: cleanText(t.chequeNumber, 40),
      chequeDate: t.chequeDate ? new Date(t.chequeDate) : null,
      upiId: cleanText(t.upiId, 80),
    }))
    .filter((t) => t.amount > 0);

  let walletUsed = 0;
  const tenderCashTotal = roundMoney(validTenders.reduce((s, t) => s + t.amount, 0));
  if (useWalletCredit && Number(plan?.creditBalance || 0) > 0) {
    const unpaidSum = roundMoney(available.reduce((s, i) => s + Number(i.balanceDue || 0), 0));
    const neededAfterCash = Math.max(0, roundMoney(unpaidSum - tenderCashTotal));
    walletUsed = roundMoney(Math.min(Number(plan.creditBalance || 0), neededAfterCash));
    if (walletUsed > 0) {
      validTenders.push({
        method: 'Wallet Credit',
        amount: walletUsed,
        reference: 'CREDIT-WALLET',
      });
    }
  }

  const totalCollected = roundMoney(tenderCashTotal + walletUsed);
  if (totalCollected <= 0) {
    throw academicError('Enter a valid payment amount greater than zero.');
  }

  const hasCheque = validTenders.some((t) => t.method === 'Cheque');
  if (hasCheque && validTenders.length > 1) {
    throw academicError('Record Cheque tenders on a separate receipt from instant cash/UPI tenders so realization tracks accurately.');
  }

  const totalUnpaid = roundMoney(invoices.reduce((s, i) => s + Number(i.balanceDue || 0), 0));
  if (!globalPolicies.allowPartialPayment && totalCollected + 0.01 < totalUnpaid) {
    throw academicError(
      `Partial payments are disabled in Payment Configuration. Minimum payable due is ${globalPolicies.currencySymbol}${totalUnpaid}.`
    );
  }

  const { allocations, updatedInvoices, excessCredit } = allocatePaymentAmount(
    available,
    totalCollected,
    {
      selectedInvoiceIds,
      selectedItemKeys,
      allocationOrder: globalPolicies.paymentAllocationOrder,
    }
  );

  const existingPayments = await store.find('feePayments', {});
  const receiptNumber = buildSequenceNumber(
    globalPolicies.receiptPrefix || 'RCPT',
    existingPayments,
    'receiptNumber'
  );
  const clearanceStatus = hasCheque ? 'pending_clearance' : 'cleared';

  if (clearanceStatus === 'pending_clearance') {
    const pendingByInv = new Map();
    for (const al of allocations) {
      pendingByInv.set(
        al.invoiceId,
        roundMoney((pendingByInv.get(al.invoiceId) || 0) + Number(al.amountApplied || 0))
      );
    }
    for (const inv of invoices) {
      const pAmt = pendingByInv.get(idOf(inv)) || 0;
      if (pAmt <= 0) continue;
      await store.update(
        'feeInvoices',
        idOf(inv),
        recomputeInvoiceRollup({
          ...inv,
          pendingClearanceAmount: roundMoney(Number(inv.pendingClearanceAmount || 0) + pAmt),
        })
      );
    }
  } else {
    for (const uInv of updatedInvoices) {
      await store.update('feeInvoices', idOf(uInv), uInv);
    }
    await syncLibraryItemsFromAllocations(store, allocations);
  }

  const nextCredit = roundMoney(
    Math.max(0, Number(plan.creditBalance || 0) - walletUsed) +
      (clearanceStatus === 'cleared' ? excessCredit : 0)
  );

  const freshInvoices = (await store.find('feeInvoices', { sessionId, studentId }))
    .filter((i) => i.status !== 'voided');
  const depositHeld = roundMoney(
    freshInvoices
      .flatMap((i) => i.items || [])
      .filter((it) => !it.isVoided && it.accountingType === 'liability_deposit')
      .reduce((s, it) => s + Number(it.paidAmount || 0), 0)
  );

  await store.update('studentFeePlans', idOf(plan), {
    creditBalance: nextCredit,
    depositHeld: Math.max(0, roundMoney(depositHeld - Number(plan.depositRefunded || 0))),
  });

  const actorUser = req.user || {};
  const paymentDoc = await store.create('feePayments', {
    receiptNumber,
    sessionId,
    sessionName: session.sessionName,
    studentId,
    studentName: student.name,
    admissionNumber: student.admissionNumber,
    className: student.className || student.class || '',
    sectionName: student.sectionName || student.section || '',
    ...(cleanIdem ? { idempotencyKey: cleanIdem } : {}),
    paymentDate: new Date(),
    tenders: validTenders,
    totalAmount: totalCollected,
    clearanceStatus,
    ...(clearanceStatus === 'cleared' ? { clearedAt: new Date() } : {}),
    allocations,
    walletCredited: clearanceStatus === 'cleared' ? excessCredit : 0,
    walletUsed,
    collectedBy: actorUser._id || actorUser.id || null,
    collectedByName: actorUser.name || actorUser.username || student.name || 'System',
    verificationToken: createReceiptVerificationToken(),
    notes: cleanText(notes, 400),
  });

  if (clearanceStatus === 'cleared' && tenderCashTotal > 0) {
    const existingEntries = await store.find('financeLedgerEntries', {});
    const primaryMethod = validTenders[0]?.method || 'Cash';
    await store.create('financeLedgerEntries', {
      entryNumber: buildSequenceNumber('FIN', existingEntries, 'entryNumber'),
      sessionId,
      entryDate: new Date(),
      direction: 'inflow',
      sourceModule: 'fees',
      sourceId: idOf(paymentDoc),
      category: 'Student Fees',
      accountingType: 'revenue',
      amount: tenderCashTotal,
      paymentMethod: primaryMethod,
      reference: receiptNumber,
      studentId,
      description: `${student.name} (${student.admissionNumber}) — Receipt #${receiptNumber}`,
      createdBy: actorUser._id || actorUser.id || null,
      createdByName: actorUser.name || 'Counter',
    });
  }

  await syncLegacyFeeProjection(store, sessionId, student, { invoices: freshInvoices });

  return {
    payment: paymentDoc,
    duplicate: false,
    globalPolicies,
    student,
    notifyRecipients: await resolveStudentNotifyRecipients(store, student),
  };
}

export async function collectFeePayment(req, body = {}) {
  const {
    studentId: rawStudentId,
    amount,
    method = 'Cash',
    reference = '',
    tenders,
    bankName = '',
    chequeNumber = '',
    chequeDate = null,
    upiId = '',
    useWalletCredit = false,
    selectedInvoiceIds = [],
    selectedItemKeys = [],
    idempotencyKey = '',
    notes = '',
  } = body;

  const studentId = await resolveAuthorizedStudentId(req, rawStudentId);

  const normalizedTenders =
    Array.isArray(tenders) && tenders.length
      ? tenders
      : [{ method, amount: Number(amount || 0), reference, bankName, chequeNumber, chequeDate, upiId }];

  if (String(idempotencyKey).trim().startsWith('request:') ||
      !Array.isArray(selectedInvoiceIds) || !Array.isArray(selectedItemKeys) ||
      normalizedTenders.some((row) => !['Cash', 'Cheque', 'UPI', 'Card', 'Bank Transfer'].includes(row?.method))) {
    throw academicError('Choose a valid counter payment method.');
  }
  const result = await writeProcurement(req, FINANCE_COLLECTIONS, async (store) => {
    await store.lockAcademicSettings();
    const session = await resolveBillingSession(store, body.sessionId);
    assertPaymentSession(session);
    const existing = idempotencyKey && await store.one('feePayments', { idempotencyKey: cleanText(idempotencyKey, 120) });
    if (existing && (String(existing.studentId) !== studentId || String(existing.sessionId) !== idOf(session))) {
      throw academicError('This payment key has already been used.', 409);
    }
    if (!existing) {
      const pending = await store.one('feePaymentRequests', { studentId, sessionId: idOf(session), status: 'pending' });
      if (pending) throw academicError('Review the pending student payment before collecting another payment.', 409);
      const references = new Set();
      for (const tender of normalizedTenders) {
        if (!['UPI', 'Bank Transfer'].includes(tender.method) || !tender.reference) continue;
        const reference = cleanText(tender.reference, 100).toUpperCase();
        if (references.has(reference)) throw academicError('Use each transfer reference only once.', 409);
        references.add(reference);
        await checkPaymentReference(store, tender);
      }
    }
    return applyReceiptInStore(store, req, {
      session,
      studentId,
      tenders: normalizedTenders,
      useWalletCredit,
      selectedInvoiceIds,
      selectedItemKeys,
      idempotencyKey,
      notes,
    });
  });

  await recordReceiptActivity(req, result);
  return result;
}

async function recordReceiptActivity(req, result) {
  if (!result.duplicate) {
    await logActivity({
      userId: req.user?._id || req.user?.id,
      action: 'CREATE',
      module: 'finance',
      recordId: idOf(result.payment),
      details: `Issued fee receipt ${result.payment.receiptNumber} (${result.payment.totalAmount}) for ${result.student.name}`,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    const cur = result.globalPolicies.currencySymbol || '₹';
    await dispatchFeeAlertSafe({
      schoolId: getSchool(req),
      sessionId: result.payment.sessionId,
      eventKey: 'fees.receipt_issued',
      title: `Fee Receipt Issued — ${result.payment.receiptNumber}`,
      message: `${
        result.payment.clearanceStatus === 'pending_clearance'
          ? 'Cheque recorded (subject to clearance)'
          : 'Payment confirmed'
      } of ${cur}${result.payment.totalAmount} for ${result.student.name} (${result.student.admissionNumber}).`,
      actionUrl: '/fees',
      entityId: idOf(result.payment),
      recipients: result.notifyRecipients,
    });
  }

}

function assertPaymentSession(session) {
  const scope = getAcademicScope();
  if (!session.isCurrent || scope?.readOnly || (scope?.sessionId && scope.sessionId !== idOf(session))) {
    throw academicError('Payments require the current academic session.', 409);
  }
}

async function checkPaymentReference(store, tender) {
  const reference = cleanText(tender.reference, 100).toUpperCase();
  if (!reference || !['UPI', 'Bank Transfer'].includes(tender.method)) return;
  const payments = await store.find('feePayments', { clearanceStatus: 'cleared' });
  if (payments.some((payment) => payment.tenders?.some((row) =>
    ['UPI', 'Bank Transfer'].includes(row.method) && row.reference?.trim().toUpperCase() === reference))) {
    throw academicError('This transfer reference is already on a receipt.', 409);
  }
}

async function validateReportedAmount(store, req, report) {
  const { sessionId, studentId, selectedInvoiceIds, amount } = report;
  const invoices = (await store.find('feeInvoices', { sessionId, studentId }))
    .filter((invoice) => invoice.status !== 'voided' && invoice.balanceDue > 0);
  const policies = normalizeGlobalPolicies(await readPaymentSettings(req));
  const total = roundMoney(invoices.reduce((sum, invoice) => sum + invoice.balanceDue, 0));
  if (!policies.allowPartialPayment && amount !== total) {
    throw academicError('The school requires full payment of the outstanding balance.');
  }
  const available = invoices.filter((invoice) => !invoice.pendingClearanceAmount);
  if (selectedInvoiceIds.some((id) => !available.some((invoice) => idOf(invoice) === id))) {
    throw academicError('A selected invoice is unavailable or awaiting cheque clearance.', 409);
  }
  const allocation = allocatePaymentAmount(available, amount, {
    selectedInvoiceIds, allocationOrder: policies.paymentAllocationOrder,
  });
  if (allocation.excessCredit > 0 || !allocation.allocations.length) {
    throw academicError('Check the remaining balance. Some charges require full payment.', 409);
  }
  return [...new Set(allocation.allocations.map(({ invoiceId }) => invoiceId))];
}

export async function submitManualPayment(req, body) {
  if (normalizeRole(req.user.role) !== 'student') throw academicError('Only students may report a payment.', 403);
  const studentId = await resolveAuthorizedStudentId(req, body.studentId);
  const { amount, method, selectedInvoiceIds = [], requestKey } = body;
  const reference = cleanText(body.reference, 100);
  if (!Number.isFinite(amount) || amount <= 0 || amount !== roundMoney(amount) ||
      !['UPI', 'Bank Transfer', 'Cash'].includes(method) || (method !== 'Cash' && !reference) ||
      typeof requestKey !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(requestKey) ||
      !Array.isArray(selectedInvoiceIds) || selectedInvoiceIds.some((id) => typeof id !== 'string' || !id)) {
    throw academicError('Enter a valid amount, payment method and transaction reference.');
  }
  return writeProcurement(req, FINANCE_COLLECTIONS, async (store) => {
    await store.lockAcademicSettings();
    const session = await resolveBillingSession(store, body.sessionId);
    assertPaymentSession(session);
    const sessionId = idOf(session);
    const previous = await store.one('feePaymentRequests', { studentId, requestKey });
    if (previous) {
      if (String(previous.sessionId) !== sessionId || previous.method !== method ||
          previous.amount !== amount || previous.reference !== reference) {
        throw academicError('This submission was already used. Refresh your payment history.', 409);
      }
      return previous;
    }
    if (await store.one('feePaymentRequests', { studentId, sessionId, status: 'pending' })) {
      throw academicError('A payment is already awaiting confirmation.', 409);
    }
    const student = await store.get('students', studentId);
    const report = { studentId, sessionId, method, reference, amount, requestKey, selectedInvoiceIds };
    await checkPaymentReference(store, report);
    const invoiceIds = await validateReportedAmount(store, req, report);
    return store.create('feePaymentRequests', {
      ...report, selectedInvoiceIds: invoiceIds, status: 'pending',
      studentName: student.name, admissionNumber: student.admissionNumber,
    });
  });
}

export async function reviewManualPayment(req, id, body) {
  const { decision } = body;
  const reason = cleanText(body.reason, 400);
  if (!['approved', 'rejected'].includes(decision) || (decision === 'rejected' && !reason)) {
    throw academicError('Confirm receipt or provide a reason for declining.');
  }
  const result = await writeProcurement(req, FINANCE_COLLECTIONS, async (store) => {
    await store.lockAcademicSettings();
    const report = await store.get('feePaymentRequests', id);
    if (!report) throw academicError('Payment request not found.', 404);
    const session = await resolveBillingSession(store, String(report.sessionId));
    assertPaymentSession(session);
    if (report.status === decision) return { report };
    if (report.status !== 'pending') throw academicError('This request has already been reviewed.', 409);
    let receipt;
    if (decision === 'approved') {
      await checkPaymentReference(store, report);
      await validateReportedAmount(store, req, report);
      const { method, amount, reference, selectedInvoiceIds } = report;
      receipt = await applyReceiptInStore(store, req, {
        session, studentId: String(report.studentId), tenders: [{ method, amount, reference }],
        selectedInvoiceIds, idempotencyKey: `request:${idOf(report)}`,
      });
    }
    const reviewed = await store.update('feePaymentRequests', idOf(report), {
      status: decision, reason, reviewedAt: new Date(), reviewedBy: idOf(req.user),
      reviewedByName: req.user.name, receiptNumber: receipt?.payment.receiptNumber,
    });
    return { report: reviewed, receipt };
  });
  if (result.receipt) await recordReceiptActivity(req, result.receipt);
  return result.report;
}

export async function clearOrBounceCheque(req, paymentId, { action, reason = '' } = {}) {
  if (!['clear', 'bounce'].includes(action)) {
    throw academicError('Specify whether to clear or bounce the cheque.');
  }
  const result = await writeProcurement(req, FINANCE_COLLECTIONS, async (store) => {
    const payment = await store.get('feePayments', paymentId);
    if (!payment) throw academicError('Receipt not found.', 404);
    if (payment.clearanceStatus !== 'pending_clearance') {
      throw academicError('Only pending-clearance cheque receipts can be updated.', 409);
    }

    const sessionId = String(payment.sessionId);
    const studentId = String(payment.studentId);
    const student = await store.get('students', studentId);
    const settings = await readPaymentSettings(req);
    const globalPolicies = normalizeGlobalPolicies(settings);

    const invoices = await store.find('feeInvoices', { sessionId, studentId });
    const invById = new Map(invoices.map((i) => [idOf(i), { ...i, items: (i.items || []).map((it) => ({ ...it })) }]));

    if (action === 'clear') {
      const cashTenderSum = roundMoney(
        (payment.tenders || []).filter((t) => t.method !== 'Wallet Credit').reduce((s, t) => s + Number(t.amount || 0), 0)
      );

      for (const al of payment.allocations || []) {
        const inv = invById.get(String(al.invoiceId));
        if (!inv) continue;
        const item = inv.items.find(
          (i) => (idOf(i) || i.itemKey) === al.itemId || i.itemKey === al.itemKey
        );
        if (item) {
          item.paidAmount = roundMoney(Number(item.paidAmount || 0) + Number(al.amountApplied || 0));
        }
        inv.pendingClearanceAmount = Math.max(
          0,
          roundMoney(Number(inv.pendingClearanceAmount || 0) - Number(al.amountApplied || 0))
        );
      }

      for (const inv of invById.values()) {
        await store.update('feeInvoices', idOf(inv), recomputeInvoiceRollup(inv));
      }
      await syncLibraryItemsFromAllocations(store, payment.allocations || []);

      const updatedPay = await store.update('feePayments', idOf(payment), {
        clearanceStatus: 'cleared',
        clearedAt: new Date(),
      });

      const entries = await store.find('financeLedgerEntries', {});
      if (cashTenderSum > 0) {
        await store.create('financeLedgerEntries', {
          entryNumber: buildSequenceNumber('FIN', entries, 'entryNumber'),
          sessionId,
          entryDate: new Date(),
          direction: 'inflow',
          sourceModule: 'fees',
          sourceId: idOf(payment),
          category: 'Student Fees',
          accountingType: 'revenue',
          amount: cashTenderSum,
          paymentMethod: 'Cheque',
          reference: payment.receiptNumber,
          studentId,
          description: `Cheque cleared for Receipt #${payment.receiptNumber}`,
          createdBy: req.user?._id || req.user?.id || null,
          createdByName: req.user?.name || 'Administrator',
        });
      }

      if (student) await syncLegacyFeeProjection(store, sessionId, student);
      return {
        payment: updatedPay,
        student,
        globalPolicies,
        notifyRecipients: await resolveStudentNotifyRecipients(store, student),
      };
    }

    // Bounce: remove pending clearance + restore wallet credit if used + create cheque bounce penalty invoice if configured
    for (const al of payment.allocations || []) {
      const inv = invById.get(String(al.invoiceId));
      if (!inv) continue;
      inv.pendingClearanceAmount = Math.max(
        0,
        roundMoney(Number(inv.pendingClearanceAmount || 0) - Number(al.amountApplied || 0))
      );
      await store.update('feeInvoices', idOf(inv), recomputeInvoiceRollup(inv));
    }

    const plan = await store.one('studentFeePlans', { sessionId, studentId });
    if (plan && Number(payment.walletUsed || 0) > 0) {
      await store.update('studentFeePlans', idOf(plan), {
        creditBalance: roundMoney(Number(plan.creditBalance || 0) + Number(payment.walletUsed || 0)),
      });
    }

    let penaltyInvId = null;
    if (Number(globalPolicies.chequeBouncePenalty || 0) > 0 && student) {
      const feeHeads = await ensureSystemFeeHeads(req);
      const bounceHead = feeHeads.find((h) => h.code === 'CHEQUE_BOUNCE') || {};
      const existingAll = await store.find('feeInvoices', { sessionId });
      const penaltyAmt = roundMoney(globalPolicies.chequeBouncePenalty);
      const penInv = await store.create(
        'feeInvoices',
        recomputeInvoiceRollup({
          invoiceNumber: buildSequenceNumber(globalPolicies.invoicePrefix || 'INV', existingAll, 'invoiceNumber'),
          sessionId,
          sessionName: payment.sessionName || '',
          studentId,
          studentName: student.name,
          admissionNumber: student.admissionNumber,
          className: student.className || student.class || '',
          sectionName: student.section || '',
          invoiceType: 'cheque_bounce_penalty',
          billingPeriodKey: 'BOUNCE',
          title: `Cheque Bounce Penalty (${payment.receiptNumber})`,
          issueDate: new Date(),
          dueDate: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000),
          graceDays: 0,
          items: [
            {
              itemKey: `cheque_bounce:${idOf(payment)}`,
              feeHeadId: idOf(bounceHead) || null,
              feeHeadCode: 'CHEQUE_BOUNCE',
              feeHeadName: bounceHead.name || 'Cheque Bounce Penalty',
              category: 'fine',
              accountingType: 'fine',
              sourceModule: 'cheque_bounce',
              sourceRefId: idOf(payment),
              description: cleanText(reason, 200) || `Cheque bounced for receipt #${payment.receiptNumber}`,
              baseAmount: penaltyAmt,
              discountAmount: 0,
              taxAmount: 0,
              taxRate: 0,
              fineAmount: 0,
              netAmount: penaltyAmt,
              paidAmount: 0,
              waivedAmount: 0,
              balanceDue: penaltyAmt,
              isRefundable: false,
              isDiscountable: false,
              allowPartialPayment: false,
              allocationPriority: 3,
              isManualEdit: true,
            },
          ],
        })
      );
      penaltyInvId = idOf(penInv);
    }

    const updatedPay = await store.update('feePayments', idOf(payment), {
      clearanceStatus: 'bounced',
      bouncedAt: new Date(),
      bounceReason: cleanText(reason, 250) || 'Cheque dishonored by bank',
      bouncePenaltyInvoiceId: penaltyInvId,
    });
    if (student) await syncLegacyFeeProjection(store, sessionId, student);
    return {
      payment: updatedPay,
      student,
      globalPolicies,
      notifyRecipients: await resolveStudentNotifyRecipients(store, student),
    };
  });

  if (action === 'bounce') {
    await dispatchFeeAlertSafe({
      schoolId: getSchool(req),
      sessionId: result.payment.sessionId,
      eventKey: 'fees.cheque_bounced',
      priority: 'urgent',
      title: `Urgent: Cheque Bounced (${result.payment.receiptNumber})`,
      message: `The cheque for ${result.student?.name || 'student'} was dishonored (${result.payment.bounceReason}). Please settle the restored fee dues promptly.`,
      actionUrl: `/students/${result.payment.studentId}?tab=fees`,
      entityId: idOf(result.payment),
      recipients: result.notifyRecipients,
    });
  } else {
    await dispatchFeeAlertSafe({
      schoolId: getSchool(req),
      sessionId: result.payment.sessionId,
      eventKey: 'fees.receipt_issued',
      title: `Cheque Cleared — ${result.payment.receiptNumber}`,
      message: `Cheque payment for ${result.student?.name || 'student'} has cleared and been credited.`,
      actionUrl: `/students/${result.payment.studentId}?tab=fees`,
      entityId: idOf(result.payment),
      recipients: result.notifyRecipients,
    });
  }

  return result;
}

export async function voidFeePayment(req, paymentId, { reason = '' } = {}) {
  const cleanReason = cleanText(reason, 250);
  if (!cleanReason) throw academicError('Provide a clear reason to void this receipt.');

  return writeProcurement(req, FINANCE_COLLECTIONS, async (store) => {
    const payment = await store.get('feePayments', paymentId);
    if (!payment) throw academicError('Receipt not found.', 404);
    if (payment.clearanceStatus === 'voided') {
      throw academicError('Receipt is already voided.', 409);
    }

    const sessionId = String(payment.sessionId);
    const studentId = String(payment.studentId);
    const student = await store.get('students', studentId);
    const invoices = await store.find('feeInvoices', { sessionId, studentId });
    const invById = new Map(
      invoices.map((i) => [idOf(i), { ...i, items: (i.items || []).map((it) => ({ ...it })) }])
    );

    if (payment.clearanceStatus === 'pending_clearance') {
      for (const al of payment.allocations || []) {
        const inv = invById.get(String(al.invoiceId));
        if (!inv) continue;
        inv.pendingClearanceAmount = Math.max(
          0,
          roundMoney(Number(inv.pendingClearanceAmount || 0) - Number(al.amountApplied || 0))
        );
      }
    } else if (payment.clearanceStatus === 'cleared') {
      for (const al of payment.allocations || []) {
        const inv = invById.get(String(al.invoiceId));
        if (!inv) continue;
        const item = inv.items.find(
          (i) => (idOf(i) || i.itemKey) === al.itemId || i.itemKey === al.itemKey
        );
        if (item) {
          item.paidAmount = Math.max(
            0,
            roundMoney(Number(item.paidAmount || 0) - Number(al.amountApplied || 0))
          );
        }
        if (al.sourceModule === 'library' && al.sourceRefId) {
          const loan = await store.get('library', al.sourceRefId);
          if (loan) {
            const nextPaid = Math.max(
              0,
              roundMoney(Number(loan.finePaid || 0) - Number(al.amountApplied || 0))
            );
            const rem = Math.max(0, Number(loan.fine || 0) - nextPaid - Number(loan.fineWaived || 0));
            await store.update('library', idOf(loan), {
              finePaid: nextPaid,
              fineStatus: rem <= 0 ? 'paid' : nextPaid > 0 ? 'partial' : 'unpaid',
            });
          }
        }
      }

      const origCash = roundMoney(
        (payment.tenders || []).filter((t) => t.method !== 'Wallet Credit').reduce((s, t) => s + Number(t.amount || 0), 0)
      );
      if (origCash > 0) {
        const entries = await store.find('financeLedgerEntries', {});
        await store.create('financeLedgerEntries', {
          entryNumber: buildSequenceNumber('FIN', entries, 'entryNumber'),
          sessionId,
          entryDate: new Date(),
          direction: 'outflow',
          sourceModule: 'fees',
          sourceId: idOf(payment),
          category: 'Voided Receipt Reversal',
          accountingType: 'revenue',
          amount: origCash,
          paymentMethod: payment.tenders?.[0]?.method || 'Cash',
          reference: payment.receiptNumber,
          studentId,
          isReversal: true,
          description: `Voided Receipt #${payment.receiptNumber}: ${cleanReason}`,
          createdBy: req.user?._id || req.user?.id || null,
          createdByName: req.user?.name || 'Administrator',
        });
      }
    }

    for (const inv of invById.values()) {
      await store.update('feeInvoices', idOf(inv), recomputeInvoiceRollup(inv));
    }

    const plan = await store.one('studentFeePlans', { sessionId, studentId });
    if (plan) {
      const nextCredit = Math.max(
        0,
        roundMoney(
          Number(plan.creditBalance || 0) -
            Number(payment.walletCredited || 0) +
            Number(payment.walletUsed || 0)
        )
      );
      await store.update('studentFeePlans', idOf(plan), { creditBalance: nextCredit });
    }

    const updatedPay = await store.update('feePayments', idOf(payment), {
      clearanceStatus: 'voided',
      voidedAt: new Date(),
      voidReason: cleanReason,
      voidedBy: req.user?._id || req.user?.id || null,
    });
    if (student) await syncLegacyFeeProjection(store, sessionId, student);
    return { payment: updatedPay };
  });
}

// ─── Refunds, Concessions Master, Institutional Finance & Dashboards ─────────
export async function listConcessionMasters(req) {
  const store = readProcurement(req);
  const session = await resolveBillingSession(store, req.query?.sessionId);
  const items = await store.find('feeConcessionMasters', { sessionId: idOf(session) });
  return { session, concessions: items };
}

export async function saveConcessionMaster(req, id, body = {}) {
  return writeProcurement(req, ['academicSessions', 'feeConcessionMasters'], async (store) => {
    const session = await resolveBillingSession(store, body.sessionId);
    const sessionId = idOf(session);
    const name = cleanText(body.name, 100);
    if (!name) throw academicError('Enter a concession template name.');
    const code = cleanText(body.code || name.toUpperCase().replace(/[^A-Z0-9]+/g, '_'), 40);
    const type = body.type === 'fixed' ? 'fixed' : 'percentage';
    const value = nonNegativeMoney(body.value, -1);
    if (value <= 0) throw academicError('Concession value must exceed zero.');
    if (type === 'percentage' && value > 100) throw academicError('Percentage concession cannot exceed 100%.');

    const payload = {
      sessionId,
      name,
      code,
      type,
      value,
      maxAnnualCap:
        body.maxAnnualCap != null && body.maxAnnualCap !== '' ? Number(body.maxAnnualCap) : null,
      applicableCategories: Array.isArray(body.applicableCategories) ? body.applicableCategories : [],
      applicableFeeHeadCodes: Array.isArray(body.applicableFeeHeadCodes)
        ? body.applicableFeeHeadCodes.map((c) => String(c).toUpperCase())
        : [],
      excludeDeposit: body.excludeDeposit !== false,
      autoRule: body.autoRule || 'none',
      requiresApproval: Boolean(body.requiresApproval),
      description: cleanText(body.description, 300),
      isActive: body.isActive !== false,
      createdBy: req.user?._id || req.user?.id || null,
    };

    if (id) {
      const updated = await store.update('feeConcessionMasters', id, payload);
      return { concession: updated };
    }
    const dup = await store.one('feeConcessionMasters', { sessionId, code });
    if (dup) throw academicError(`Concession code "${code}" already exists in this session.`, 409);
    const created = await store.create('feeConcessionMasters', payload);
    return { concession: created };
  });
}

export async function issueFeeRefund(req, body = {}) {
  const settingsDoc = await readPaymentSettings(req);
  const globalPolicies = normalizeGlobalPolicies(settingsDoc);
  return writeProcurement(req, FINANCE_COLLECTIONS, async (store) => {
    const session = await resolveBillingSession(store, body.sessionId);
    const sessionId = idOf(session);
    const studentId = String(body.studentId || '');
    const student = await store.get('students', studentId);
    if (!student) throw academicError('Student not found.', 404);

    const plan = await store.one('studentFeePlans', { sessionId, studentId });
    const gross = nonNegativeMoney(body.grossAmount ?? body.amount, -1);
    const deduction = nonNegativeMoney(body.deductionAmount, 0);
    if (gross <= 0) throw academicError('Enter a valid gross refund amount.');
    if (deduction > gross) throw academicError('Deduction cannot exceed gross refund amount.');
    const netRefund = roundMoney(gross - deduction);

    const refundType = body.refundType || 'caution_deposit';
    if (refundType === 'caution_deposit' && gross > Number(plan?.depositHeld || 0) + 0.01) {
      throw academicError(
        `Student only has ${globalPolicies.currencySymbol}${plan?.depositHeld || 0} refundable deposit held.`
      );
    }
    if (refundType === 'excess_credit' && netRefund > Number(plan?.creditBalance || 0) + 0.01) {
      throw academicError(
        `Student only has ${globalPolicies.currencySymbol}${plan?.creditBalance || 0} wallet credit available.`
      );
    }

    const existingRefunds = await store.find('feeRefunds', {});
    const refundNumber = buildSequenceNumber('RFD', existingRefunds, 'refundNumber');
    const refund = await store.create('feeRefunds', {
      refundNumber,
      sessionId,
      studentId,
      studentName: student.name,
      admissionNumber: student.admissionNumber,
      refundType,
      grossAmount: gross,
      deductionAmount: deduction,
      deductionReason: cleanText(body.deductionReason, 200),
      netRefundAmount: netRefund,
      method: body.method || 'Bank Transfer',
      reference: cleanText(body.reference, 100),
      status: 'paid',
      requestedBy: req.user?._id || req.user?.id || null,
      requestedByName: req.user?.name || 'Administrator',
      approvedBy: req.user?._id || req.user?.id || null,
      approvedByName: req.user?.name || 'Administrator',
      paidAt: new Date(),
      remarks: cleanText(body.remarks, 350),
    });

    if (plan) {
      await store.update('studentFeePlans', idOf(plan), {
        ...(refundType === 'caution_deposit'
          ? {
              depositHeld: Math.max(0, roundMoney(Number(plan.depositHeld || 0) - gross)),
              depositRefunded: roundMoney(Number(plan.depositRefunded || 0) + gross),
            }
          : {}),
        ...(refundType === 'excess_credit'
          ? { creditBalance: Math.max(0, roundMoney(Number(plan.creditBalance || 0) - netRefund)) }
          : {}),
      });
    }

    if (netRefund > 0) {
      const entries = await store.find('financeLedgerEntries', {});
      await store.create('financeLedgerEntries', {
        entryNumber: buildSequenceNumber('FIN', entries, 'entryNumber'),
        sessionId,
        entryDate: new Date(),
        direction: 'outflow',
        sourceModule: 'fee_refund',
        sourceId: idOf(refund),
        category: refundType === 'caution_deposit' ? 'Security Deposit Refund' : 'Fee Credit Refund',
        accountingType: refundType === 'caution_deposit' ? 'deposit_refund' : 'revenue',
        amount: netRefund,
        paymentMethod: refund.method,
        reference: refundNumber,
        studentId,
        description: `Refund #${refundNumber} to ${student.name} (${refund.remarks || refundType})`,
        createdBy: req.user?._id || req.user?.id || null,
        createdByName: req.user?.name || 'Administrator',
      });
    }

    return {
      refund,
      student,
      globalPolicies,
      notifyRecipients: await resolveStudentNotifyRecipients(store, student),
    };
  });
}

export async function listStudentFeeDirectory(req) {
  const store = readProcurement(req);
  const session = await resolveBillingSession(store, req.query?.sessionId);
  const sessionId = idOf(session);
  const search = cleanText(req.query?.search, 100).toLowerCase();
  const className = req.query?.className ? normalizeClassName(req.query.className) : '';
  const statusFilter = cleanText(req.query?.status, 30).toLowerCase();
  const serviceFilter = cleanText(req.query?.service, 30).toLowerCase();

  const [students, enrollments, plans, invoices, hostelAllocations, transportAllocations] =
    await Promise.all([
      store.find('students'),
      store.find('studentSessionHistories', { sessionId }),
      store.find('studentFeePlans', { sessionId }),
      store.find('feeInvoices', { sessionId }),
      store.find('hostelAllocations', { sessionId, active: true }),
      store.find('transportAllocations', { sessionId }),
    ]);

  const enrByStudent = new Map(enrollments.map((e) => [String(e.studentId), e]));
  const planByStudent = new Map(plans.map((p) => [String(p.studentId), p]));
  const hostelSet = new Set(hostelAllocations.map((a) => String(a.studentId)));
  const transportSet = new Set(transportAllocations.filter((a) => !a.endedAt).map((a) => String(a.studentId)));

  const invByStudent = new Map();
  for (const inv of invoices) {
    if (inv.status === 'voided') continue;
    const sid = String(inv.studentId);
    const list = invByStudent.get(sid) || [];
    list.push(inv);
    invByStudent.set(sid, list);
  }

  let rows = students
    .filter((s) => enrByStudent.has(idOf(s)) || String(s.sessionId) === sessionId || invByStudent.has(idOf(s)))
    .map((s) => {
      const sid = idOf(s);
      const enr = enrByStudent.get(sid);
      const plan = planByStudent.get(sid);
      const stuInvs = invByStudent.get(sid) || [];
      const totalBilled = roundMoney(stuInvs.reduce((sum, i) => sum + Number(i.grandTotal || 0), 0));
      const paidAmount = roundMoney(stuInvs.reduce((sum, i) => sum + Number(i.paidAmount || 0), 0));
      const totalDiscount = roundMoney(stuInvs.reduce((sum, i) => sum + Number(i.totalDiscount || 0), 0));
      const totalFine = roundMoney(stuInvs.reduce((sum, i) => sum + Number(i.totalFine || 0), 0));
      const balanceDue = roundMoney(stuInvs.reduce((sum, i) => sum + Number(i.balanceDue || 0), 0));
      const pendingClearance = roundMoney(
        stuInvs.reduce((sum, i) => sum + Number(i.pendingClearanceAmount || 0), 0)
      );
      const hasOverdue = stuInvs.some((i) => i.status === 'overdue');
      const status =
        stuInvs.length === 0
          ? 'unbilled'
          : balanceDue <= 0.01 && pendingClearance <= 0.01
            ? 'paid'
            : hasOverdue
              ? 'overdue'
              : pendingClearance > 0
                ? 'pending_clearance'
                : paidAmount > 0
                  ? 'partial'
                  : 'unpaid';

      return {
        studentId: sid,
        name: s.name,
        admissionNumber: s.admissionNumber,
        className: enr?.className || s.className || s.class || '',
        sectionName: enr?.sectionName || s.sectionName || s.section || '',
        studentType: plan?.studentType || s.studentType || 'Day Scholar',
        hasHostel: hostelSet.has(sid),
        hasTransport: transportSet.has(sid),
        invoicesCount: stuInvs.length,
        totalBilled,
        totalDiscount,
        totalFine,
        paidAmount,
        pendingClearance,
        balanceDue,
        creditBalance: Number(plan?.creditBalance || 0),
        depositHeld: Number(plan?.depositHeld || 0),
        nextDueDate:
          stuInvs
            .filter((i) => Number(i.balanceDue) > 0 && i.dueDate)
            .sort((a, b) => new Date(a.dueDate) - new Date(b.dueDate))[0]?.dueDate || null,
        status,
        enrollmentStatus: s.status || 'active',
      };
    });

  if (search) {
    rows = rows.filter((r) =>
      [r.name, r.admissionNumber, r.className].some((v) => String(v || '').toLowerCase().includes(search))
    );
  }
  if (className) rows = rows.filter((r) => normalizeClassName(r.className) === className);
  if (statusFilter) rows = rows.filter((r) => r.status === statusFilter);
  if (serviceFilter === 'hostel') rows = rows.filter((r) => r.hasHostel);
  if (serviceFilter === 'transport') rows = rows.filter((r) => r.hasTransport);

  rows.sort((a, b) => b.balanceDue - a.balanceDue || a.name.localeCompare(b.name));
  return { session, students: rows };
}

export async function getFinanceDashboardSummary(req) {
  const store = readProcurement(req);
  const session = await resolveBillingSession(store, req.query?.sessionId);
  const sessionId = idOf(session);
  const settings = await readPaymentSettings(req);
  const globalPolicies = normalizeGlobalPolicies(settings);

  const [invoices, payments, expenses, miscIncomes, ledgerEntries, refunds, plans] =
    await Promise.all([
      store.find('feeInvoices', { sessionId }),
      store.find('feePayments', { sessionId }),
      store.find('expenses', { sessionId }),
      store.find('miscIncomes', { sessionId }),
      store.find('financeLedgerEntries', { sessionId }),
      store.find('feeRefunds', { sessionId }),
      store.find('studentFeePlans', { sessionId }),
    ]);

  const activeInvoices = invoices.filter((i) => i.status !== 'voided');
  const clearedPayments = payments.filter((p) => p.clearanceStatus === 'cleared');
  const pendingCheques = payments.filter((p) => p.clearanceStatus === 'pending_clearance');
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const todayStr = now.toISOString().slice(0, 10);

  const totalReceivable = roundMoney(activeInvoices.reduce((s, i) => s + Number(i.grandTotal || 0), 0));
  const totalCollected = roundMoney(activeInvoices.reduce((s, i) => s + Number(i.paidAmount || 0), 0));
  const totalPending = roundMoney(activeInvoices.reduce((s, i) => s + Number(i.balanceDue || 0), 0));
  const totalDiscount = roundMoney(activeInvoices.reduce((s, i) => s + Number(i.totalDiscount || 0), 0));
  const totalFines = roundMoney(activeInvoices.reduce((s, i) => s + Number(i.totalFine || 0), 0));
  const depositsHeld = roundMoney(plans.reduce((s, p) => s + Number(p.depositHeld || 0), 0));
  const totalExpenses = roundMoney(
    expenses.filter((e) => e.approvalStatus !== 'voided').reduce((s, e) => s + Number(e.amount || 0), 0)
  );
  const totalMiscIncome = roundMoney(miscIncomes.reduce((s, m) => s + Number(m.amount || 0), 0));
  const totalRefunded = roundMoney(
    refunds.filter((r) => r.status === 'paid').reduce((s, r) => s + Number(r.netRefundAmount || 0), 0)
  );

  const collectedThisMonth = roundMoney(
    clearedPayments
      .filter((p) => new Date(p.paymentDate || p.createdAt) >= monthStart)
      .reduce((s, p) => s + Number(p.totalAmount || 0), 0)
  );
  const toDateStr = (val) => {
    const dt = new Date(val);
    return Number.isFinite(dt.getTime()) ? dt.toISOString().slice(0, 10) : '';
  };
  const collectedToday = roundMoney(
    clearedPayments
      .filter((p) => toDateStr(p.paymentDate || p.createdAt) === todayStr)
      .reduce((s, p) => s + Number(p.totalAmount || 0), 0)
  );

  // Overdue aging buckets
  const aging = { '0-30': 0, '31-60': 0, '61-90': 0, '90+': 0 };
  const overdueStudentsMap = new Map();
  for (const inv of activeInvoices) {
    if (inv.status !== 'overdue' || Number(inv.balanceDue || 0) <= 0) continue;
    const dueMs = new Date(inv.dueDate || now).getTime();
    const rawDays = Number.isFinite(dueMs) ? Math.floor((now.getTime() - dueMs) / (24 * 60 * 60 * 1000)) : 1;
    const days = Math.max(1, rawDays);
    const bal = Number(inv.balanceDue || 0);
    if (days <= 30) aging['0-30'] = roundMoney(aging['0-30'] + bal);
    else if (days <= 60) aging['31-60'] = roundMoney(aging['31-60'] + bal);
    else if (days <= 90) aging['61-90'] = roundMoney(aging['61-90'] + bal);
    else aging['90+'] = roundMoney(aging['90+'] + bal);

    const prev = overdueStudentsMap.get(String(inv.studentId)) || {
      studentId: String(inv.studentId),
      name: inv.studentName,
      class: inv.className,
      days: 0,
      amountDue: 0,
    };
    prev.days = Math.max(prev.days, days);
    prev.amountDue = roundMoney(prev.amountDue + bal);
    overdueStudentsMap.set(String(inv.studentId), prev);
  }

  // Monthly collection vs expenses chart (last 6 months)
  const monthlyMap = new Map();
  for (let i = 5; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const label = d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
    monthlyMap.set(key, { key, month: label, collected: 0, expenses: 0 });
  }
  for (const p of clearedPayments) {
    const key = monthKeyFromDate(p.paymentDate || p.createdAt);
    if (monthlyMap.has(key)) {
      monthlyMap.get(key).collected = roundMoney(monthlyMap.get(key).collected + Number(p.totalAmount || 0));
    }
  }
  for (const e of expenses.filter((x) => x.approvalStatus !== 'voided')) {
    const key = monthKeyFromDate(e.date || e.createdAt);
    if (monthlyMap.has(key)) {
      monthlyMap.get(key).expenses = roundMoney(monthlyMap.get(key).expenses + Number(e.amount || 0));
    }
  }

  return {
    session,
    globalPolicies,
    paymentRequests: await store.find('feePaymentRequests', { sessionId }),
    kpis: {
      totalReceivable,
      totalCollected,
      collectedThisMonth,
      collectedToday,
      totalPending,
      totalDiscount,
      totalFines,
      depositsHeld,
      totalExpenses,
      totalMiscIncome,
      totalRefunded,
      netCashPosition: roundMoney(totalCollected + totalMiscIncome - totalExpenses - totalRefunded),
      collectionRate: totalReceivable > 0 ? Math.round((totalCollected / totalReceivable) * 1000) / 10 : 0,
      invoicesCount: activeInvoices.length,
      pendingChequesCount: pendingCheques.length,
      pendingChequesAmount: roundMoney(pendingCheques.reduce((s, p) => s + Number(p.totalAmount || 0), 0)),
    },
    aging,
    monthlyChart: Array.from(monthlyMap.values()),
    overdueAccounts: Array.from(overdueStudentsMap.values())
      .sort((a, b) => b.amountDue - a.amountDue)
      .slice(0, 15),
    recentTransactions: [...ledgerEntries]
      .sort((a, b) => new Date(b.entryDate || b.createdAt || 0) - new Date(a.entryDate || a.createdAt || 0))
      .slice(0, 20),
    pendingCheques,
    recentReceipts: [...payments]
      .sort((a, b) => new Date(b.paymentDate || b.createdAt || 0) - new Date(a.paymentDate || a.createdAt || 0))
      .slice(0, 30),
    refunds,
    miscIncomes,
    expenses: [...expenses].sort((a, b) => new Date(b.date || b.createdAt || 0) - new Date(a.date || a.createdAt || 0)),
  };
}

export async function createEnhancedExpense(req, body = {}) {
  const title = cleanText(body.title, 150);
  const amount = nonNegativeMoney(body.amount, -1);
  if (!title || amount <= 0) throw academicError('Enter a valid expense title and amount greater than zero.');

  return writeProcurement(
    req,
    ['academicSessions', 'expenses', 'financeLedgerEntries', 'budgetAllocations'],
    async (store) => {
      const session = await resolveBillingSession(store, body.sessionId);
      const sessionId = idOf(session);
      const existingExp = await store.find('expenses', {});
      const expenseNumber = buildSequenceNumber('EXP', existingExp, 'expenseNumber');
      const bucket = ['salary', 'schoolRequirements', 'operationalBuffer'].includes(body.budgetBucket)
        ? body.budgetBucket
        : 'none';

      const expense = await store.create('expenses', {
        expenseNumber,
        sessionId,
        title,
        amount,
        category: body.category || 'Others',
        date: body.date ? new Date(body.date) : new Date(),
        refInvoice: cleanText(body.refInvoice, 100),
        paymentMethod: body.paymentMethod || 'Bank Transfer',
        paidTo: cleanText(body.paidTo, 120),
        budgetBucket: bucket,
        approvalStatus: 'approved',
        notes: cleanText(body.notes, 400),
        recordedBy: req.user?._id || req.user?.id || null,
        recordedByName: req.user?.name || 'Administrator',
      });

      if (bucket !== 'none') {
        const budget = await store.one('budgetAllocations', { sessionId });
        if (budget) {
          const field =
            bucket === 'salary'
              ? 'salarySpent'
              : bucket === 'schoolRequirements'
                ? 'schoolRequirementsSpent'
                : 'operationalBufferSpent';
          await store.update('budgetAllocations', idOf(budget), {
            [field]: roundMoney(Number(budget[field] || 0) + amount),
          });
        }
      }

      const entries = await store.find('financeLedgerEntries', {});
      await store.create('financeLedgerEntries', {
        entryNumber: buildSequenceNumber('FIN', entries, 'entryNumber'),
        sessionId,
        entryDate: expense.date,
        direction: 'outflow',
        sourceModule: 'expense',
        sourceId: idOf(expense),
        category: expense.category,
        accountingType: 'expense',
        amount,
        paymentMethod: expense.paymentMethod,
        reference: expense.refInvoice || expenseNumber,
        description: `${title}${expense.paidTo ? ` (${expense.paidTo})` : ''}`,
        createdBy: req.user?._id || req.user?.id || null,
        createdByName: req.user?.name || 'Administrator',
      });

      return { expense };
    }
  );
}

export async function createMiscIncome(req, body = {}) {
  const title = cleanText(body.title, 140);
  const amount = nonNegativeMoney(body.amount, -1);
  if (!title || amount <= 0) throw academicError('Enter a valid income title and amount greater than zero.');

  return writeProcurement(req, ['academicSessions', 'miscIncomes', 'financeLedgerEntries'], async (store) => {
    const session = await resolveBillingSession(store, body.sessionId);
    const sessionId = idOf(session);
    const existing = await store.find('miscIncomes', {});
    const incomeNumber = buildSequenceNumber('INC', existing, 'incomeNumber');

    const income = await store.create('miscIncomes', {
      incomeNumber,
      sessionId,
      title,
      category: body.category || 'Other',
      amount,
      receivedDate: body.receivedDate ? new Date(body.receivedDate) : new Date(),
      paymentMethod: body.paymentMethod || 'Bank Transfer',
      receivedFrom: cleanText(body.receivedFrom, 120),
      reference: cleanText(body.reference, 100),
      notes: cleanText(body.notes, 350),
      recordedBy: req.user?._id || req.user?.id || null,
      recordedByName: req.user?.name || 'Administrator',
    });

    const entries = await store.find('financeLedgerEntries', {});
    await store.create('financeLedgerEntries', {
      entryNumber: buildSequenceNumber('FIN', entries, 'entryNumber'),
      sessionId,
      entryDate: income.receivedDate,
      direction: 'inflow',
      sourceModule: 'misc_income',
      sourceId: idOf(income),
      category: income.category,
      accountingType: 'revenue',
      amount,
      paymentMethod: income.paymentMethod,
      reference: income.reference || incomeNumber,
      description: `${title}${income.receivedFrom ? ` from ${income.receivedFrom}` : ''}`,
      createdBy: req.user?._id || req.user?.id || null,
      createdByName: req.user?.name || 'Administrator',
    });

    return { income };
  });
}

export async function sendManualFeeReminders(req, body = {}) {
  const store = readProcurement(req);
  const session = await resolveBillingSession(store, body.sessionId);
  const sessionId = idOf(session);
  const settings = await readPaymentSettings(req);
  const globalPolicies = normalizeGlobalPolicies(settings);
  const cur = globalPolicies.currencySymbol || '₹';

  const targetIds = Array.isArray(body.studentIds) && body.studentIds.length
    ? new Set(body.studentIds.map(String))
    : null;
  const className = body.className ? normalizeClassName(body.className) : '';

  const invoices = await store.find('feeInvoices', { sessionId });
  const unpaidByStudent = new Map();
  for (const inv of invoices) {
    if (inv.status === 'voided' || Number(inv.balanceDue || 0) <= 0) continue;
    if (className && normalizeClassName(inv.className) !== className) continue;
    const sid = String(inv.studentId);
    if (targetIds && !targetIds.has(sid)) continue;
    const prev = unpaidByStudent.get(sid) || { studentId: sid, due: 0, overdue: false, nextDueDate: inv.dueDate };
    prev.due = roundMoney(prev.due + Number(inv.balanceDue || 0));
    if (inv.status === 'overdue') prev.overdue = true;
    if (new Date(inv.dueDate) < new Date(prev.nextDueDate)) prev.nextDueDate = inv.dueDate;
    unpaidByStudent.set(sid, prev);
  }

  let sentCount = 0;
  for (const entry of unpaidByStudent.values()) {
    const student = await store.get('students', entry.studentId);
    if (!student) continue;
    const recipients = await resolveStudentNotifyRecipients(store, student);
    const dueStr = entry.nextDueDate ? new Date(entry.nextDueDate).toLocaleDateString('en-IN') : '';
    await dispatchFeeAlertSafe({
      schoolId: getSchool(req),
      sessionId,
      eventKey: entry.overdue ? 'fees.overdue_alert' : 'fees.due_reminder',
      priority: entry.overdue ? 'high' : 'normal',
      title: entry.overdue
        ? `Overdue Fee Notice — ${student.name}`
        : `Fee Payment Reminder — ${student.name}`,
      message:
        cleanText(body.customMessage, 300) ||
        `Pending fee balance of ${cur}${entry.due}${dueStr ? ` (due ${dueStr})` : ''} for ${student.name} (${student.admissionNumber}). Pay at the school counter or follow the payment instructions in Fees.`,
      actionUrl: `/students/${idOf(student)}?tab=fees`,
      entityId: entry.studentId,
      recipients,
    });
    sentCount += 1;
  }

  return { sentCount };
}

export async function verifyReceiptByToken(token) {
  if (!token) throw academicError('Verification token is required.', 400);
  let payment = null;
  if (checkFallback()) {
    const { FallbackDb } = await import('./dbFallback.js');
    payment =
      (FallbackDb.findAll ? FallbackDb.findAll('feePayments') : FallbackDb.find('feePayments')).find(
        (p) => p.verificationToken === token
      ) || null;
  } else {
    payment = await FeePayment.findOne({ verificationToken: token })
      .setOptions({ skipTenantFilter: true })
      .lean();
  }
  if (!payment) throw academicError('Receipt verification token not found.', 404);
  return {
    verified: payment.clearanceStatus !== 'voided' && payment.clearanceStatus !== 'bounced',
    receiptNumber: payment.receiptNumber,
    studentName: payment.studentName,
    admissionNumber: payment.admissionNumber,
    className: payment.className,
    totalAmount: payment.totalAmount,
    clearanceStatus: payment.clearanceStatus,
    paymentDate: payment.paymentDate,
    methods: (payment.tenders || []).map((t) => t.method),
  };
}
