import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// Isolate fallback JSON persistence in memory so tests never mutate local workspace files.
const basename = fileURLToPath(new URL('../uploads/fallback_db.json', import.meta.url));
const originalFs = {
  existsSync: fs.existsSync,
  readFileSync: fs.readFileSync,
  writeFileSync: fs.writeFileSync,
  renameSync: fs.renameSync,
};
const memFiles = new Map();
const isFallbackTarget = (value) => typeof value === 'string' && value.startsWith(basename);
fs.existsSync = (file) => (isFallbackTarget(file) ? memFiles.has(file) : originalFs.existsSync(file));
fs.readFileSync = (file, ...args) =>
  isFallbackTarget(file) ? memFiles.get(file) : originalFs.readFileSync(file, ...args);
fs.writeFileSync = (file, value, ...args) =>
  isFallbackTarget(file) ? memFiles.set(file, value) : originalFs.writeFileSync(file, value, ...args);
fs.renameSync = (file, target) => {
  if (!isFallbackTarget(target)) return originalFs.renameSync(file, target);
  memFiles.set(target, memFiles.get(file));
  memFiles.delete(file);
};


try {
  const { default: express } = await import('express');
  const { FallbackDb } = await import('../services/dbFallback.js');
  const { default: tenantContext } = await import('../utils/tenantContext.js');
  const { generateTokens } = await import('../middleware/auth.js');
  const { errorHandler } = await import('../middleware/errorHandler.js');
  const paymentConfig = await import('../services/paymentConfigService.js');
  const financeBilling = await import('../services/financeBillingService.js');
  const financeOps = await import('../services/financeOperationsService.js');
  const pdfSvc = await import('../services/feeReceiptPdfService.js');
  const { default: financeRoutes } = await import('../routes/financeRoutes.js');
  const { verifyReceiptPublic } = await import('../controllers/financeController.js');

  const schoolId = 'FIN-ENGINE-TEST';
  const adminReq = {
    schoolId,
    ip: '127.0.0.1',
    headers: { 'user-agent': 'node-test' },
    user: { _id: 'adm-1', id: 'adm-1', role: 'school-admin', schoolId, name: 'Principal Admin' },
  };

  await tenantContext.run({ schoolId, user: adminReq.user }, async () => {
    // 1. Seed session, classes, curriculum, hostel, transport, students & parent
    const session = FallbackDb.create('academicSessions', {
      schoolId,
      sessionName: '2026-2027',
      startDate: '2026-04-01T00:00:00.000Z',
      endDate: '2027-03-31T00:00:00.000Z',
      isCurrent: true,
      status: 'active',
    });
    const sessionId = session._id;

    FallbackDb.create('classes', { schoolId, name: 'CLASS_1', sortOrder: 10 });
    FallbackDb.create('schoolCurricula', {
      schoolId,
      startClassName: 'CLASS_1',
      endClassName: 'CLASS_1',
      classNames: ['CLASS_1'],
    });

    await paymentConfig.saveGlobalPaymentPolicies(adminReq, {
      currencySymbol: '₹',
      feePaymentCycle: 'Quarterly',
      invoiceGraceDays: 7,
      lateFeePolicy: 'Flat Fee',
      lateFeeAmount: 100,
      lateFeeMaxCap: 500,
      invoiceConsolidationMode: 'consolidated_period',
      allowPartialPayment: true,
      blockTcOnUnpaidFees: true,
      chequeBouncePenalty: 250,
    });

    const heads = await paymentConfig.ensureSystemFeeHeads(adminReq);
    const tuitionHead = heads.find((h) => h.code === 'TUITION');
    const admissionHead = heads.find((h) => h.code === 'ADMISSION');
    const cautionHead = heads.find((h) => h.code === 'CAUTION_DEPOSIT');

    await paymentConfig.saveClassFeeStructure(adminReq, {
      className: 'CLASS_1',
      billingCycle: 'Quarterly',
      dueDayOfMonth: 10,
      graceDays: 7,
      items: [
        {
          feeHeadId: tuitionHead._id,
          feeHeadCode: 'TUITION',
          feeHeadName: 'Tuition Fee',
          category: 'academic',
          amount: 5000,
          frequency: 'quarterly',
          admissionScope: 'all',
          scholarScope: 'all',
          taxRate: 0,
        },
        {
          feeHeadId: admissionHead._id,
          feeHeadCode: 'ADMISSION',
          feeHeadName: 'Admission & Registration Fee',
          category: 'admission',
          amount: 2000,
          frequency: 'one_time',
          admissionScope: 'new_only',
          scholarScope: 'all',
          taxRate: 0,
        },
        {
          feeHeadId: cautionHead._id,
          feeHeadCode: 'CAUTION_DEPOSIT',
          feeHeadName: 'Academic Caution Deposit',
          category: 'deposit',
          amount: 1000,
          frequency: 'one_time',
          admissionScope: 'new_only',
          scholarScope: 'all',
          isRefundable: true,
        },
      ],
    });

    // Hostel & Transport config
    const hostel = FallbackDb.create('hostels', {
      schoolId,
      name: 'Senior Hostel',
      category: 'boys',
      capacity: 40,
    });
    const room = FallbackDb.create('hostelRooms', {
      schoolId,
      hostelId: hostel._id,
      block: 'A',
      number: '101',
      roomType: 'Premium',
      beds: [{ _id: 'bed-1', label: 'B1' }],
    });
    await paymentConfig.saveHostelFeeConfig(adminReq, {
      hostelId: hostel._id,
      billingCycle: 'Monthly',
      prorationPolicy: 'half_month_cutoff',
      cautionDeposit: 3000,
      roomTypeTariffs: [
        {
          roomType: 'Premium',
          monthlyRoomRent: 4000,
          monthlyMessFee: 2000,
          monthlyLaundryFee: 0,
          monthlyUtilityFee: 0,
        },
      ],
    });

    const route = FallbackDb.create('transportRoutes', {
      schoolId,
      name: 'City Loop',
      nameKey: 'city loop',
      points: [
        { id: 'stop-1', label: 'Central Gate', distanceKm: 6, zoneName: 'Inner' },
      ],
      status: 'active',
    });
    const bus = FallbackDb.create('transportVehicles', {
      schoolId,
      name: 'Bus 1',
      plate: 'UP01AA0001',
      vehicleType: 'AC Bus',
      capacity: 30,
      status: 'active',
    });
    const run = FallbackDb.create('transportRuns', {
      schoolId,
      sessionId,
      routeId: route._id,
      routeName: route.name,
      vehicleId: bus._id,
      direction: 'pickup',
      sharedStops: true,
      points: route.points,
      startTime: '07:30',
      endTime: '08:15',
      status: 'active',
    });

    await paymentConfig.saveTransportFeeConfig(adminReq, {
      billingCycle: 'Monthly',
      prorationPolicy: 'half_month_cutoff',
      oneWayPercent: 60,
      exemptMonths: [5],
      cautionDeposit: 500,
      distanceSlabs: [
        { id: 'slab-1', label: '0-10 km', minKm: 0, maxKm: 10, monthlyFare: 1500 },
      ],
      vehicleTypeRules: [
        { vehicleType: 'AC Bus', adjustmentMode: 'fixed_addon', amount: 300 },
      ],
    });

    // Sibling concession master (2nd child gets 20% off Tuition ONLY; deposits excluded!)
    await financeOps.saveConcessionMaster(adminReq, null, {
      name: 'Sibling 20% Discount',
      code: 'SIB20',
      type: 'percentage',
      value: 20,
      applicableFeeHeadCodes: ['TUITION'],
      excludeDeposit: true,
      autoRule: 'sibling_2nd',
    });

    // Two sibling students + parent
    const s1 = FallbackDb.create('students', {
      schoolId,
      name: 'Aarav Sharma',
      admissionNumber: 'ADM001',
      class: 'CLASS_1',
      section: 'A',
      sessionId,
      admissionType: 'New Admission',
      studentType: 'Hosteller',
      parentContact: '9876500011',
      fatherName: 'Rajesh Sharma',
      admissionDate: '2026-04-01T00:00:00.000Z',
      joiningDate: '2026-04-01T00:00:00.000Z',
      status: 'active',
      user: 'user-s1',
    });
    const s2 = FallbackDb.create('students', {
      schoolId,
      name: 'Ananya Sharma',
      admissionNumber: 'ADM002',
      class: 'CLASS_1',
      section: 'A',
      sessionId,
      admissionType: 'Promoted',
      studentType: 'Day Scholar',
      parentContact: '9876500011',
      fatherName: 'Rajesh Sharma',
      admissionDate: '2026-04-02T00:00:00.000Z',
      joiningDate: '2026-04-01T00:00:00.000Z',
      status: 'active',
      user: 'user-s2',
    });
    FallbackDb.create('studentSessionHistories', {
      schoolId,
      sessionId,
      studentId: s1._id,
      className: 'CLASS_1',
      sectionName: 'A',
      status: 'active',
    });
    FallbackDb.create('studentSessionHistories', {
      schoolId,
      sessionId,
      studentId: s2._id,
      className: 'CLASS_1',
      sectionName: 'A',
      status: 'active',
    });

    // Hostel allocation mid-month (16th Oct -> half month rent+mess + deposit)
    FallbackDb.create('hostelAllocations', {
      schoolId,
      sessionId,
      studentId: s1._id,
      studentName: s1.name,
      hostelId: hostel._id,
      hostelName: hostel.name,
      roomId: room._id,
      room: '101',
      roomType: 'Premium',
      bedId: 'bed-1',
      bed: 'B1',
      active: true,
      assignedAt: '2026-10-16T00:00:00.000Z',
    });

    // Transport allocation for s2 (round trip: 1500 slab + 300 AC bus = 1800/mo, May exempt!)
    FallbackDb.create('transportAllocations', {
      schoolId,
      sessionId,
      studentId: s2._id,
      runId: run._id,
      stopId: 'stop-1',
      studentName: s2.name,
      className: 'CLASS_1',
      createdAt: '2026-04-01T00:00:00.000Z',
    });

    // 2. Sync & inspect config-driven ledgers
    const ledger1 = await financeOps.getStudentFeeLedger(adminReq, s1._id);
    const ledger2 = await financeOps.getStudentFeeLedger(adminReq, s2._id);

    // s1: New Admission -> 4x 5000 Tuition (20,000) + 2000 Admission + 1000 Academic Caution + Hostel Deposit 3000 + Oct 50% (3000) + Nov..Mar (5x 6000 = 30,000) = 59,000
    assert.ok(ledger1.invoices.length >= 6);
    assert.equal(ledger1.totals.discount, 0, 'First sibling receives no 2nd-child auto discount');
    const octInv1 = ledger1.invoices.find((i) => i.billingPeriodKey === '2026-10');
    const octHostelRent = octInv1.items.find((it) => it.feeHeadCode === 'HOSTEL_RENT');
    assert.equal(octHostelRent.baseAmount, 2000, 'Hostel join on 16th charges 50% under half_month_cutoff');

    // s2: Promoted -> NO Admission/Caution fee! 4x 5000 Tuition (20,000) with 20% sibling discount = 4,000 off + Transport 11 mos * 1800 (May skipped!) + 500 deposit
    assert.equal(ledger2.totals.discount, 4000, '2nd sibling gets 20% off Tuition only');
    const mayInv2 = ledger2.invoices.find((i) => i.billingPeriodKey === '2026-05');
    assert.equal(mayInv2, undefined, 'May transport must be exempted cleanly');
    const junInv2 = ledger2.invoices.find((i) => i.billingPeriodKey === '2026-06');
    const junTrans = junInv2.items.find((it) => it.feeHeadCode === 'TRANSPORT_FEE');
    assert.equal(junTrans.baseAmount, 1800, 'Distance slab (1500) + AC Bus addon (300) = 1800');

    // 3. Partial Payment + Wallet Excess + Cheque Bounce + Penalty
    const payRes = await financeOps.collectFeePayment(adminReq, {
      studentId: s2._id,
      amount: 1000,
      method: 'Cash',
      idempotencyKey: 'cash-idem-1',
    });
    assert.equal(payRes.payment.clearanceStatus, 'cleared');

    // Idempotent replay returns exact same receipt without double deduction
    const replayPay = await financeOps.collectFeePayment(adminReq, {
      studentId: s2._id,
      amount: 1000,
      method: 'Cash',
      idempotencyKey: 'cash-idem-1',
    });
    assert.equal(replayPay.duplicate, true);
    assert.equal(replayPay.payment.receiptNumber, payRes.payment.receiptNumber);

    // Cheque pending -> Bounce adds Cheque Bounce Penalty invoice of 250
    const chqRes = await financeOps.collectFeePayment(adminReq, {
      studentId: s2._id,
      amount: 1500,
      method: 'Cheque',
      chequeNumber: 'CHQ9988',
      bankName: 'SBI',
    });
    assert.equal(chqRes.payment.clearanceStatus, 'pending_clearance');
    const bounced = await financeOps.clearOrBounceCheque(adminReq, chqRes.payment._id, {
      action: 'bounce',
      reason: 'Insufficient Funds',
    });
    assert.equal(bounced.payment.clearanceStatus, 'bounced');
    const ledger2AfterBounce = await financeOps.getStudentFeeLedger(adminReq, s2._id);
    assert.ok(
      ledger2AfterBounce.invoices.some((i) => i.invoiceType === 'cheque_bounce_penalty' && i.grandTotal === 250),
      'Bounced cheque automatically generates penalty invoice'
    );

    // 4. Library Fine -> Fee Sync -> Payment Clears Library Loan + TC Gate Unblocks!
    const loan = FallbackDb.create('library', {
      schoolId,
      sessionId,
      studentId: s1._id,
      borrowerType: 'student',
      borrowerName: s1.name,
      bookTitle: 'Physics Vol 1',
      status: 'returned',
      fine: 120,
      finePaid: 0,
      fineWaived: 0,
      fineStatus: 'unpaid',
    });
    await financeBilling.postLibraryFineToFees(adminReq, loan._id);
    const tcBlocked = await financeBilling.checkStudentNoDuesClearance(adminReq, s1._id);
    assert.equal(tcBlocked.cleared, false, 'TC clearance blocks while fees & library fines are unpaid');

    // Pay off the exact library fine item
    const ledger1WithLib = await financeOps.getStudentFeeLedger(adminReq, s1._id);
    const libInv = ledger1WithLib.invoices.find((i) =>
      i.items.some((it) => it.sourceModule === 'library')
    );
    assert.ok(libInv);
    await financeOps.collectFeePayment(adminReq, {
      studentId: s1._id,
      amount: 120,
      method: 'UPI',
      selectedInvoiceIds: [libInv._id],
    });
    const updatedLoan = FallbackDb.findById('library', loan._id);
    assert.equal(updatedLoan.fineStatus, 'paid', 'Paying Fee invoice clears Library fineStatus!');

    // 6. PDF Receipt Generation & Public QR Verify
    const receipts = FallbackDb.find('feePayments', { studentId: s1._id });
    assert.ok(receipts.length >= 2);
    const { buffer } = await pdfSvc.generateFeeReceiptPdf(adminReq, receipts[0]._id);
    assert.ok(buffer.subarray(0, 4).toString('utf8') === '%PDF', 'Generated valid PDF binary stream');
    const pubVerify = await financeOps.verifyReceiptByToken(receipts[0].verificationToken);
    assert.equal(pubVerify.verified, true);

    // 7. Live Express Router & Student Cross-Student Isolation (403)
    const app = express();
    app.use(express.json());
    app.get('/api/v1/finance/verify-receipt/:token', verifyReceiptPublic);
    app.use('/api/v1/finance', (r, _s, next) => {
      r.schoolId = schoolId;
      tenantContext.run({ schoolId, user: r.user }, next);
    }, financeRoutes);
    app.use(errorHandler);

    const server = await new Promise((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      const s1Token = generateTokens({ ...s1, role: 'student', schoolId }).accessToken;

      const ownRes = await fetch(`${baseUrl}/api/v1/finance/students/${s1._id}/ledger`, {
        headers: { Authorization: `Bearer ${s1Token}`, 'x-school-id': schoolId },
      });
      assert.equal(ownRes.status, 200, 'Student can view own fee ledger');

      const otherRes = await fetch(`${baseUrl}/api/v1/finance/students/${s2._id}/ledger`, {
        headers: { Authorization: `Bearer ${s1Token}`, 'x-school-id': schoolId },
      });
      assert.equal(otherRes.status, 403, 'Student cannot view sibling or another student ledger');

      const verifyRes = await fetch(`${baseUrl}/api/v1/finance/verify-receipt/${receipts[0].verificationToken}`);
      assert.equal(verifyRes.status, 200, 'Public QR verification endpoint responds 200');

      const adminUser = FallbackDb.create('users', {
        schoolId,
        role: 'school-admin',
        name: 'Principal Admin',
      });
      const adminToken = generateTokens(adminUser).accessToken;
      const cashier = FallbackDb.create('users', { schoolId, role: 'accountant', name: 'Accounts' });
      const cashierToken = generateTokens(cashier).accessToken;
      async function post(path, token, body, expected) {
        const response = await fetch(baseUrl + '/api/v1/finance/' + path, {
          method: 'POST', body: JSON.stringify(body),
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'x-school-id': schoolId },
        });
        const json = await response.json();
        assert.equal(response.status, expected, path + ' ' + json.message);
        return json.data?.report;
      }
      const report = {
        studentId: s1._id, sessionId, requestKey: 'payment-001', amount: 100, method: 'UPI', reference: 'UPI12345',
      };
      const current = () => FallbackDb.find('feePayments').filter(row => row.schoolId === schoolId);
      const count = current().length;
      await post('payments', s1Token, report, 403);
      await post('payments', adminToken, { ...report, method: 'Online' }, 400);
      await post('payment-requests', s1Token, { ...report, studentId: s2._id }, 403);
      await post('payment-requests', s1Token, { ...report, amount: 10000000 }, 409);
      const pending = await post('payment-requests', s1Token, report, 201);
      assert.equal(pending.status, 'pending');
      await post('payments', cashierToken, report, 409);
      await post('payment-requests', s1Token, { ...report, amount: 1 }, 409);
      assert.equal((await post('payment-requests', s1Token, report, 201))._id, pending._id);
      await post('payment-requests', s1Token, { ...report, requestKey: 'duplicate' }, 409);
      const review = 'payment-requests/' + pending._id + '/review';
      await post(review, s1Token, { decision: 'approved' }, 403);
      await post(review, cashierToken, { decision: 'rejected', reason: 'Check the reference' }, 200);
      assert.equal(current().length, count);
      const next = await post('payment-requests', s1Token, { ...report, requestKey: 'payment-002' }, 201);
      const approve = 'payment-requests/' + next._id + '/review';
      const approved = await post(approve, cashierToken, { decision: 'approved' }, 200);
      assert.ok(approved.receiptNumber);
      await post(approve, adminToken, { decision: 'approved' }, 200);
      await post('payment-requests', s1Token, { ...report, requestKey: 'payment-003' }, 409);
      assert.equal(current().length, count + 1, 'Only one verified receipt was issued');
      const ledger = await financeOps.getStudentFeeLedger(adminReq, s1._id);
      assert.equal(ledger.paymentRequests.length, 2);
      assert.equal(ledger.paymentRequests.find(row => row._id === pending._id).reason, 'Check the reference');
      await financeOps.createEnhancedExpense(adminReq, {
        title: 'Generator Fuel',
        amount: 2500,
        category: 'Operations',
        paymentMethod: 'Bank Transfer',
      });
      const dashRes = await fetch(`${baseUrl}/api/v1/finance/dashboard`, {
        headers: { Authorization: `Bearer ${adminToken}`, 'x-school-id': schoolId },
      });
      assert.equal(dashRes.status, 200, 'Admin dashboard returns 200 with cleared payments and expenses');
      const dashJson = await dashRes.json();
      assert.equal(dashJson.data?.globalPolicies?.currencySymbol, '₹');
      assert.ok((dashJson.data?.monthlyChart || []).length === 6);
      assert.ok(Number(dashJson.data?.kpis?.totalExpenses || 0) >= 2500);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  console.log('financeEngine.test.js passed!');
} finally {
  Object.assign(fs, originalFs);
}
