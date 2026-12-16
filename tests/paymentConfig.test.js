import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// Isolate fallback JSON persistence in memory so the test never modifies workspace data.
const basename = fileURLToPath(new URL('../uploads/fallback_db.json', import.meta.url));
const original = {
  existsSync: fs.existsSync,
  readFileSync: fs.readFileSync,
  writeFileSync: fs.writeFileSync,
  renameSync: fs.renameSync,
};
const matches = (value) => typeof value === 'string' && value.startsWith(basename);
const files = new Map();
fs.existsSync = (file) => (matches(file) ? files.has(file) : original.existsSync(file));
fs.readFileSync = (file, ...args) => (matches(file) ? files.get(file) : original.readFileSync(file, ...args));
fs.writeFileSync = (file, value, ...args) =>
  matches(file) ? files.set(file, value) : original.writeFileSync(file, value, ...args);
fs.renameSync = (file, target) => {
  if (!matches(target)) return original.renameSync(file, target);
  files.set(target, files.get(file));
  files.delete(file);
};

try {
  const paymentConfig = await import('../services/paymentConfigService.js');
  const transport = await import('../services/transportService.js');
  const { FallbackDb } = await import('../services/dbFallback.js');
  const { default: tenantContext } = await import('../utils/tenantContext.js');
  const { resolveAcademicScope } = await import('../middleware/academicSession.js');
  const { getActiveRoleConfig, allowsRoleAccess } = await import('../services/roleAccessService.js');

  const schoolId = 'PAY-CFG-TEST';
  const req = {
    schoolId,
    ip: '127.0.0.1',
    headers: { 'user-agent': 'node-test' },
    user: { _id: 'admin-1', id: 'admin-1', role: 'school-admin', schoolId, name: 'Test Admin' },
  };

  await tenantContext.run({ schoolId, user: req.user }, async () => {
    // Seed sessions, curriculum, classes, hostel, and transport fleet
    const oldSession = FallbackDb.create('academicSessions', {
      schoolId,
      sessionName: '2025-2026',
      startDate: '2025-04-01',
      endDate: '2026-03-31',
      isCurrent: false,
      status: 'completed',
    });
    const activeSession = FallbackDb.create('academicSessions', {
      schoolId,
      sessionName: '2026-2027',
      startDate: '2026-04-01',
      endDate: '2027-03-31',
      isCurrent: true,
      status: 'active',
    });

    for (const [idx, name] of ['CLASS_1', 'CLASS_2', 'CLASS_3'].entries()) {
      FallbackDb.create('classes', { schoolId, name, sortOrder: (idx + 1) * 10 });
    }
    FallbackDb.create('schoolCurricula', {
      schoolId,
      startClassName: 'CLASS_1',
      endClassName: 'CLASS_3',
      classNames: ['CLASS_1', 'CLASS_2', 'CLASS_3'],
    });

    const hostel = FallbackDb.create('hostels', {
      schoolId,
      name: 'Boys Hostel A',
      nameKey: 'boys hostel a',
      category: 'boys',
      capacity: 100,
    });
    const normalRoom = FallbackDb.create('hostelRooms', {
      schoolId,
      hostelId: hostel._id,
      block: 'A',
      number: '101',
      roomType: 'Normal',
      beds: [{ _id: 'bed-1', label: 'B1' }],
    });
    FallbackDb.create('hostelRooms', {
      schoolId,
      hostelId: hostel._id,
      block: 'A',
      number: '102',
      roomType: 'Premium',
      beds: [{ _id: 'bed-2', label: 'B2' }],
    });

    const acBus = await transport.saveVehicle(req, undefined, {
      name: 'Bus Alpha',
      plate: 'MH 12 AB 1001',
      vehicleType: 'AC Bus',
      capacity: 40,
      driverName: 'Ramesh',
      driverPhone: '9876543210',
    });
    const nonAcBus = await transport.saveVehicle(req, undefined, {
      name: 'Bus Beta',
      plate: 'MH 12 AB 1002',
      vehicleType: 'Non-AC Bus',
      capacity: 40,
      driverName: 'Suresh',
      driverPhone: '9876543211',
    });

    const points = [
      {
        id: 'stop-campus',
        label: 'School Campus',
        placeId: 'place-campus',
        travelMinutes: 0,
        waitMinutes: 0,
        distanceKm: 0,
      },
      {
        id: 'stop-civil',
        label: 'Civil Lines',
        placeId: 'place-civil',
        travelMinutes: 10,
        waitMinutes: 2,
        zoneName: 'City Center',
        distanceKm: 3.5,
      },
      {
        id: 'stop-highway',
        label: 'Outer Highway',
        placeId: 'place-highway',
        travelMinutes: 25,
        waitMinutes: 0,
        distanceKm: 12,
      },
    ];
    const route = await transport.saveRoute(req, undefined, { name: 'North Route', points });

    // 1. Workspace loads system fee heads, classes, hostels, routes, vehicles
    const ws = await paymentConfig.getPaymentConfigWorkspace(req);
    assert.equal(ws.session._id, activeSession._id);
    assert.equal(ws.classes.length, 3);
    assert.equal(ws.hostels.length, 1);
    assert.equal(ws.transportReference.routes.length, 1);
    assert.equal(ws.transportReference.vehicles.length, 2);
    assert.ok(ws.feeHeads.some((h) => h.code === 'TUITION' && h.isSystem));

    // 2. Global policies validation & save
    await assert.rejects(
      paymentConfig.saveGlobalPaymentPolicies(req, {
        lateFeePolicy: 'Slab Based',
        lateFeeSlabs: [
          { fromDay: 1, toDay: 10, amount: 100, type: 'flat' },
          { fromDay: 10, toDay: 20, amount: 200, type: 'flat' },
        ],
      }),
      /overlap/i
    );
    const globalSaved = await paymentConfig.saveGlobalPaymentPolicies(req, {
      feePaymentInstructions: 'Transfer to school one',
      currencySymbol: '₹',
      feePaymentCycle: 'Quarterly',
      invoiceGraceDays: 5,
      lateFeePolicy: 'Per Day',
      lateFeeAmount: 20,
      lateFeeMaxCap: 500,
      chequeBouncePenalty: 600,
      blockTcOnUnpaidFees: true,
    });
    assert.equal(globalSaved.globalPolicies.lateFeeMaxCap, 500);
    assert.equal(globalSaved.globalPolicies.chequeBouncePenalty, 600);
    assert.equal((await paymentConfig.readPaymentSettings(req)).feePaymentInstructions, 'Transfer to school one');
    assert.equal((await paymentConfig.readPaymentSettings({ schoolId: 'ANOTHER' })).feePaymentInstructions, '');

    // 3. Other / Custom Fee Head builder & safety guards
    const depositHead = await paymentConfig.saveFeeHead(req, null, {
      name: 'Robotics Lab Security',
      category: 'deposit',
      accountingType: 'liability_deposit',
      defaultAmount: 2500,
      isDiscountable: true, // must be forced false for refundable deposits
    });
    assert.equal(depositHead.feeHead.isRefundable, true);
    assert.equal(depositHead.feeHead.isDiscountable, false);

    const customHead = await paymentConfig.saveFeeHead(req, null, {
      name: 'Robotics Kit',
      category: 'custom',
      accountingType: 'revenue',
      defaultFrequency: 'one_time',
      defaultAmount: 1800,
      taxRate: 18,
      assignmentMode: 'opt_in',
      isOptional: true,
    });
    assert.equal(customHead.feeHead.code, 'ROBOTICS_KIT');

    // System head cannot be deleted
    const tuitionHead = ws.feeHeads.find((h) => h.code === 'TUITION');
    await assert.rejects(paymentConfig.deleteFeeHead(req, tuitionHead._id), /System fee heads cannot be deleted/i);

    // 4. School Fees: Class-wise configuration + bulk clone + class range check
    await assert.rejects(
      paymentConfig.saveClassFeeStructure(req, { className: 'Class 12', items: [] }),
      /outside the configured school class range/i
    );

    const class1Saved = await paymentConfig.saveClassFeeStructure(req, {
      className: 'Class 1', // verifies label normalization into canonical CLASS_1
      billingCycle: 'Quarterly',
      items: [
        {
          feeHeadId: tuitionHead._id,
          feeHeadCode: 'TUITION',
          feeHeadName: 'Tuition Fee',
          amount: 6000,
          frequency: 'quarterly',
          admissionScope: 'all',
        },
        {
          feeHeadCode: 'ADMISSION',
          feeHeadName: 'Admission Fee',
          amount: 10000,
          frequency: 'one_time',
          admissionScope: 'new_only',
        },
        {
          feeHeadId: customHead.feeHead._id,
          feeHeadCode: customHead.feeHead.code,
          feeHeadName: customHead.feeHead.name,
          amount: 1800,
          frequency: 'one_time',
          admissionScope: 'all',
        },
      ],
    });
    assert.equal(class1Saved.structure.annualizedTotal, 35800); // 6000*4 + 10000 + 1800

    // Referenced custom head cannot be deleted while active in Class 1
    await assert.rejects(
      paymentConfig.deleteFeeHead(req, customHead.feeHead._id),
      /active in a class fee structure/i
    );

    // Bulk apply Class 1 structure to Class 2 & Class 3
    const bulk = await paymentConfig.bulkApplyClassFeeStructure(req, {
      sourceClassName: 'Class 1',
      targetClassNames: ['Class 2', 'Class 3'],
    });
    assert.equal(bulk.structures.length, 2);

    // 5. Transport Fees: Zones, Distance Slabs (overlap check), Route overrides, Vehicle Type, Simulator
    await assert.rejects(
      paymentConfig.saveTransportFeeConfig(req, {
        distanceSlabs: [
          { label: '0-5 km', minKm: 0, maxKm: 5, monthlyFare: 1200 },
          { label: '4-10 km', minKm: 4, maxKm: 10, monthlyFare: 1800 },
        ],
      }),
      /overlap/i
    );

    const transportSaved = await paymentConfig.saveTransportFeeConfig(req, {
      billingCycle: 'Monthly',
      oneWayPercent: 60,
      exemptMonths: [5, 6], // May & June vacation exempt -> 10 chargeable months
      cautionDeposit: 1000,
      defaultRouteFare: 1000,
      zones: [
        { id: 'zone-city', name: 'City Center', code: 'CITY', monthlyFare: 1500, localities: ['Civil Lines'] },
      ],
      distanceSlabs: [
        { id: 'slab-1', label: '0–5 km', minKm: 0, maxKm: 5, monthlyFare: 1200 },
        { id: 'slab-2', label: '5–15 km', minKm: 5.01, maxKm: 15, monthlyFare: 2200 },
      ],
      vehicleTypeRules: [
        { vehicleType: 'AC Bus', adjustmentMode: 'fixed_addon', amount: 500 },
        { vehicleType: 'Non-AC Bus', adjustmentMode: 'none', amount: 0 },
      ],
      routeConfigs: [
        {
          routeId: route._id,
          stopOverrides: [
            { stopId: 'stop-campus', isBlocked: true },
          ],
        },
      ],
    });
    assert.equal(transportSaved.transportConfig.exemptMonths.length, 2);

    // Simulate: Civil Lines (Zone match 1500) + AC Bus (+500) + Round-Trip = 2000/mo, 20000/yr (10 mos)
    const simAcCity = await paymentConfig.simulateTransportFare(req, {
      routeId: route._id,
      stopId: 'stop-civil',
      vehicleId: acBus._id,
      direction: 'round_trip',
    });
    assert.equal(simAcCity.baseSource, 'zone');
    assert.equal(simAcCity.baseFare, 1500);
    assert.equal(simAcCity.vehicleAdjustment, 500);
    assert.equal(simAcCity.finalMonthlyFare, 2000);
    assert.equal(simAcCity.chargeableMonthsCount, 10);
    assert.equal(simAcCity.estimatedAnnualFare, 20000);

    // Simulate: Highway (12km Distance Slab 2200) + Non-AC Bus (0) + One-Way (60%) = 1320/mo
    const simHighwayOneWay = await paymentConfig.simulateTransportFare(req, {
      routeId: route._id,
      stopId: 'stop-highway',
      vehicleId: nonAcBus._id,
      direction: 'one_way',
    });
    assert.equal(simHighwayOneWay.baseSource, 'distance_slab');
    assert.equal(simHighwayOneWay.finalMonthlyFare, 1320);

    // Simulate: Blocked campus stop = 0
    const simBlocked = await paymentConfig.simulateTransportFare(req, {
      routeId: route._id,
      stopId: 'stop-campus',
      vehicleId: acBus._id,
    });
    assert.equal(simBlocked.blocked, true);
    assert.equal(simBlocked.finalMonthlyFare, 0);

    // 6. Hostel Fees: Hostel-wise & room-type tariffs + room override ownership check
    const hostelSaved = await paymentConfig.saveHostelFeeConfig(req, {
      hostelId: hostel._id,
      billingCycle: 'Monthly',
      cautionDeposit: 5000,
      admissionKitFee: 1500,
      messRebateEnabled: true,
      messRebateMinDays: 7,
      messRebatePerDay: 120,
      roomTypeTariffs: [
        { roomType: 'Normal', monthlyRoomRent: 3500, monthlyMessFee: 3000, monthlyLaundryFee: 300, monthlyUtilityFee: 200 },
        { roomType: 'Premium', monthlyRoomRent: 6000, monthlyMessFee: 3500, monthlyLaundryFee: 500, monthlyUtilityFee: 500 },
      ],
      roomOverrides: [
        { roomId: normalRoom._id, monthlyRoomRent: 3800, monthlyMessFee: 3000, notes: 'Corner room' },
      ],
    });
    assert.equal(hostelSaved.hostelConfig.roomTypeTariffs.length, 2);
    assert.equal(hostelSaved.hostelConfig.roomOverrides.length, 1);

    // 7. Read-only historical session protection + Clone to active session
    await assert.rejects(
      paymentConfig.saveClassFeeStructure(
        { ...req, body: { sessionId: oldSession._id } },
        { sessionId: oldSession._id, className: 'Class 1', items: [{ feeHeadCode: 'TUITION', feeHeadName: 'Tuition', amount: 100 }] }
      ),
      /active academic session/i
    );

    // Seed an old session class fee structure directly, then clone into active session
    FallbackDb.create('classFeeStructures', {
      schoolId,
      sessionId: oldSession._id,
      sessionName: oldSession.sessionName,
      className: 'CLASS_1',
      billingCycle: 'Monthly',
      items: [{ feeHeadCode: 'TUITION', feeHeadName: 'Tuition Fee', amount: 2500, frequency: 'monthly' }],
      annualizedTotal: 30000,
    });
    const cloned = await paymentConfig.clonePaymentConfiguration(req, {
      sourceSessionId: oldSession._id,
      scopes: ['school'],
    });
    assert.equal(cloned.counts.classStructures, 1);
    const updatedClass1 = FallbackDb.find('classFeeStructures').find(
      (s) => s.sessionId === activeSession._id && s.className === 'CLASS_1'
    );
    assert.equal(updatedClass1.annualizedTotal, 30000);

    // 8. Middleware read-only enforcement & RBAC permission checks
    const historicalScope = await resolveAcademicScope({
      originalUrl: `/api/v1/finance/config/school-fees?sessionId=${oldSession._id}`,
      method: 'PUT',
      query: { sessionId: oldSession._id },
      schoolId,
      user: req.user,
    }).catch((err) => err);
    assert.equal(historicalScope.statusCode, 409);

    const adminPolicy = await getActiveRoleConfig(schoolId, 'school-admin');
    const accountantPolicy = await getActiveRoleConfig(schoolId, 'accountant');
    const studentPolicy = await getActiveRoleConfig(schoolId, 'student');
    assert.equal(allowsRoleAccess(adminPolicy, 'settings', 'UPDATE_SETTINGS'), true);
    assert.equal(allowsRoleAccess(accountantPolicy, 'settings'), true);
    assert.equal(allowsRoleAccess(accountantPolicy, 'settings', 'UPDATE_SETTINGS'), false);
    assert.equal(allowsRoleAccess(studentPolicy, 'settings'), false);

    // 9. Cross-school isolation
    const otherSchoolReq = { ...req, schoolId: 'OTHER-SCHOOL', user: { ...req.user, schoolId: 'OTHER-SCHOOL' } };
    await tenantContext.run({ schoolId: 'OTHER-SCHOOL', user: otherSchoolReq.user }, async () => {
      const otherHeads = FallbackDb.find('feeHeads').filter((h) => h.schoolId === 'OTHER-SCHOOL');
      assert.equal(otherHeads.length, 0);
    });
  });

  // 10. Real Express HTTP API entry point check (protect + tenantMiddleware + RBAC + academicSession)
  const express = (await import('express')).default;
  const http = await import('node:http');
  const { tenantMiddleware } = await import('../middleware/tenant.js');
  const { generateTokens } = await import('../middleware/auth.js');
  const { default: financeRoutes } = await import('../routes/financeRoutes.js');

  const adminUser = FallbackDb.create('users', {
    schoolId,
    name: 'Http Admin',
    email: 'httpadmin@test.edu',
    role: 'school-admin',
    isActive: true,
  });
  const accountantUser = FallbackDb.create('users', {
    schoolId,
    name: 'Http Accountant',
    email: 'httpacc@test.edu',
    role: 'accountant',
    isActive: true,
  });
  const studentUser = FallbackDb.create('students', {
    schoolId,
    name: 'Http Student',
    email: 'httpstu@test.edu',
    admissionNumber: 'ADM-HTTP-1',
    role: 'student',
    status: 'active',
  });
  const otherSchoolAdmin = FallbackDb.create('users', {
    schoolId: 'OTHER-SCHOOL',
    name: 'Other School Admin',
    email: 'otheradmin@test.edu',
    role: 'school-admin',
    isActive: true,
  });

  const adminToken = generateTokens(adminUser).accessToken;
  const accountantToken = generateTokens(accountantUser).accessToken;
  const studentToken = generateTokens(studentUser).accessToken;
  const otherSchoolAdminToken = generateTokens(otherSchoolAdmin).accessToken;

  const app = express();
  app.use(express.json());
  app.use('/api/v1', tenantMiddleware);
  app.use('/api/v1/finance', financeRoutes);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const callApi = async (method, path, token, body = null) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };

    const getRes = await callApi('GET', '/api/v1/finance/config', adminToken);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.data.success, true);

    const accRead = await callApi('GET', '/api/v1/finance/config', accountantToken);
    assert.equal(accRead.status, 200);

    const accWrite = await callApi('POST', '/api/v1/finance/config/fee-heads', accountantToken, {
      name: 'Blocked Head',
    });
    assert.equal(accWrite.status, 403);

    const stuRead = await callApi('GET', '/api/v1/finance/config', studentToken);
    assert.equal(stuRead.status, 403);

    const oldSessionRow = FallbackDb.find('academicSessions').find((s) => !s.isCurrent);
    const histWrite = await callApi(
      'PUT',
      `/api/v1/finance/config/school-fees?sessionId=${oldSessionRow._id}`,
      adminToken,
      { className: 'CLASS_1', items: [{ feeHeadCode: 'TUITION', feeHeadName: 'Tuition', amount: 100 }] }
    );
    assert.equal(histWrite.status, 409);

    const headCreated = await callApi('POST', '/api/v1/finance/config/fee-heads', adminToken, {
      name: 'Annual Sports Tour',
      category: 'custom',
      defaultAmount: 1200,
    });
    assert.equal(headCreated.status, 200);
    assert.equal(headCreated.data.data.feeHead.code, 'ANNUAL_SPORTS_TOUR');

    // Cross-school HTTP check: OTHER-SCHOOL has no active session (409) and no access to PAY-CFG-TEST records
    FallbackDb.create('academicSessions', {
      schoolId: 'OTHER-SCHOOL',
      sessionName: '2026-2027',
      startDate: '2026-04-01',
      endDate: '2027-03-31',
      isCurrent: true,
      status: 'active',
    });
    const otherSchoolRes = await callApi('GET', '/api/v1/finance/config', otherSchoolAdminToken);
    assert.equal(otherSchoolRes.status, 200);
    assert.equal(
      otherSchoolRes.data.data.feeHeads.some((h) => h.code === 'ANNUAL_SPORTS_TOUR'),
      false
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  console.log('paymentConfig.test.js passed!');
} finally {
  Object.assign(fs, original);
}
