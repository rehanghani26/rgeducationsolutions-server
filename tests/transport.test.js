import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// The existing fallback store persists on import. Use an isolated in-memory file
// so the test cannot rewrite the school's data or require a MongoDB connection.
const basename = fileURLToPath(new URL('../uploads/fallback_db.json', import.meta.url));
const original = { existsSync: fs.existsSync, readFileSync: fs.readFileSync, writeFileSync: fs.writeFileSync, renameSync: fs.renameSync };
const matches = (value) => typeof value === 'string' && value.startsWith(basename);
const files = new Map();
fs.existsSync = (file) => matches(file) ? files.has(file) : original.existsSync(file);
fs.readFileSync = (file, ...args) => matches(file) ? files.get(file) : original.readFileSync(file, ...args);
fs.writeFileSync = (file, value, ...args) => matches(file) ? files.set(file, value) : original.writeFileSync(file, value, ...args);
fs.renameSync = (file, target) => {
  if (!matches(target)) return original.renameSync(file, target);
  files.set(target, files.get(file));
  files.delete(file);
};

try {
  const transport = await import('../services/transportService.js');
  const { computeRoute } = await import('../controllers/transportController.js');
  const { FallbackDb } = await import('../services/dbFallback.js');
  const { default: tenantContext } = await import('../utils/tenantContext.js');
  const { idOf } = await import('../utils/transportSchedule.js');

  const schoolId = 'TRANSPORT-TEST';
  const req = { schoolId, user: { role: 'school-admin', schoolId, name: 'Test admin' } };
  const sessionId = 'test-session';
  const academicScope = {
    schoolId, sessionId, grades: [], readOnly: false, session: { startDate: '2026-04-01', endDate: '2027-03-31' },
  };
  const points = [
    { id: 'start', label: 'Delhi', placeId: 'place-a', travelMinutes: 0, waitMinutes: 0 },
    { id: 'stop', label: 'Gate 2', placeId: 'place-b', travelMinutes: 12, waitMinutes: 2 },
    { id: 'end', label: 'Noida', placeId: 'place-c', travelMinutes: 25, waitMinutes: 0 },
  ];
  const vehicle = (plate, driverPhone) => ({ name: 'Bus ' + plate, plate, capacity: 1, driverName: 'Driver ' + plate, driverPhone });
  await tenantContext.run({ schoolId, user: req.user, academicScope }, async () => {
    const oldRoute = FallbackDb.create('transport', { schoolId, routeName: 'Old route', fare: 150 });
    const oldAssignment = FallbackDb.create('transportAssignments', { schoolId, studentId: 'one', routeName: 'Old route', routeId: idOf(oldRoute), pickupStop: 'Gate 2' });
    for (const [id, name] of [['one', 'Aditi'], ['two', 'Ravi'], ['three', 'Amit']]) {
      FallbackDb.create('studentSessionHistories', { schoolId, sessionId, studentId: id, studentName: name, status: 'active' });
    }
    const a = await transport.saveVehicle(req, undefined, vehicle('UP 01', '9876501234'));
    const b = await transport.saveVehicle(req, undefined, vehicle('UP 02', '9876501235'));
    await assert.rejects(transport.saveVehicle(req, undefined, vehicle('UP-01', '9876501236')), { statusCode: 409 });
    assert.throws(() => transport.saveRoute(req, undefined, { name: 'Direct', points: [points[0], points[2]] }), /at least one stop/);
    const loop = await transport.saveRoute(req, undefined, {
      name: 'Loop', sameEndpoint: true, points: points.map(p => ({ ...p, streetAddress: 'Gate A', plannedTime: '08:00' })),
      studentRefs: [{ studentId: 'one', studentName: 'Untrusted', pickupStopId: 'stop', dropStopId: 'end' }],
    });
    assert.equal(loop.points.at(-1).placeId, loop.points[0].placeId);
    assert.equal(loop.points[1].streetAddress, 'Gate A');
    assert.equal(loop.points[1].plannedTime, '08:00');
    assert.equal(loop.studentRefs[0].studentName, 'Aditi');
    await assert.rejects(transport.saveRoute(req, idOf(loop), { ...loop, studentRefs: [{ ...loop.studentRefs[0], dropStopId: 'start' }] }), /drop stop after pickup/);
    const route = await transport.saveRoute(req, undefined, { name: 'Delhi to Noida', legacyRouteId: idOf(oldRoute), points });
    assert.equal(route.fare, 150);
    const common = {
      routeId: idOf(route), points, startDate: '2026-11-02', endDate: '2026-12-30',
      days: [1, 2, 3, 4, 5], direction: 'pickup', startTime: '07:00', endTime: '09:00',
    };
    const { runs: [first, parallel] } = await transport.saveRun(req, undefined, { ...common, vehicleIds: [idOf(a), idOf(b)] });
    await assert.rejects(transport.saveRun(req, undefined, { ...common, vehicleIds: [idOf(a)] }), { statusCode: 409 });
    const { runs: [second], warnings } = await transport.saveRun(req, undefined, {
      ...common, vehicleIds: [idOf(a)], startTime: '09:00', endTime: '11:00',
    });
    assert.ok(warnings.length);
    await assert.rejects(transport.saveVehicle(req, idOf(b), vehicle('UP 02', '9876501234')), { statusCode: 409 });
    const onFirst = (studentId) => transport.assign(req, { runId: idOf(first), stopId: 'stop', studentIds: [studentId] });
    const race = await Promise.allSettled([onFirst('one'), onFirst('two')]);
    assert.equal(race.filter((item) => item.status === 'fulfilled').length, 1);
    assert.equal(race.find((item) => item.status === 'rejected').reason.statusCode, 409);
    const winner = race[0].status === 'fulfilled' ? 'one' : 'two';
    await assert.rejects(transport.assign(req, { runId: idOf(second), stopId: 'stop', studentIds: [winner] }), { statusCode: 409 });
    await transport.assign(req, { runId: idOf(second), stopId: 'stop', studentIds: [winner], replace: true });
    await transport.assign(req, { runId: idOf(parallel), stopId: 'stop', studentIds: ['one'], replace: true, legacyAssignmentId: idOf(oldAssignment) });

    const { runs: [returnRun] } = await transport.saveRun(req, undefined, {
      ...common, vehicleIds: [idOf(b)], direction: 'dropoff', startTime: '15:00', endTime: '17:00',
    });
    const [returnSeat] = await transport.assign(req, { runId: idOf(returnRun), stopId: 'stop', studentIds: ['one'] });

    const snapshot = await transport.workspace(req);
    assert.equal(snapshot.runs.length, 4);
    assert.equal(snapshot.runs.find((run) => idOf(run) === idOf(first)).seatsLeft, 1);
    assert.equal(snapshot.runs.find((run) => idOf(run) === idOf(parallel)).seatsLeft, 0);
    assert.equal(snapshot.legacyRoutes.length, 0);
    assert.equal(snapshot.legacyAssignments.length, 0);
    assert.equal(snapshot.routes[0].points[1].placeId, 'place-b');
    assert.equal(snapshot.history[0].schoolId, schoolId);

    const studentReq = { schoolId, user: { role: 'student', profileId: 'one', schoolId } };
    assert.equal((await transport.studentTransport(studentReq, 'one')).assignments.length, 2);
    await assert.rejects(transport.studentTransport(studentReq, 'two'), { statusCode: 403 });
    const pickup = (await transport.studentTransport(studentReq, 'one')).assignments.find((row) => row.direction === 'pickup');
    assert.equal(pickup.stop.departure, '07:14');
    await transport.removeAssignment(req, idOf(returnSeat));
    assert.equal((await transport.studentTransport(studentReq, 'one')).assignments.length, 1);

    const historical = { ...academicScope, sessionId: 'earlier-session', readOnly: true };
    await tenantContext.run({ schoolId, academicScope: historical }, async () => {
      assert.equal((await transport.workspace(req)).runs.length, 0);
      assert.throws(() => transport.assign(req, {}), { statusCode: 409 });
    });
  });

  const mixedSchoolId = 'TRANSPORT-MIXED-FORMATS';
  const mixedReq = { ...req, schoolId: mixedSchoolId };
  await tenantContext.run({ schoolId: mixedSchoolId }, async () => {
    const legacyVehicle = FallbackDb.create('transportVehicles', {
      schoolId: mixedSchoolId, registration: 'UP 03', capacity: 24, available: true,
    });
    const legacyRoute = FallbackDb.create('transportRoutes', {
      schoolId: mixedSchoolId, routeName: 'Earlier Route', nameKey: 'earlier route',
      stops: [{ _id: 'first-stop', label: 'Gate', placeId: 'place-a' }],
      campusAddress: 'School', campusPlaceId: 'place-c',
    });
    const currentVehicle = await transport.saveVehicle(mixedReq, undefined, vehicle('UP 04', '9876501236'));
    const currentRoute = await transport.saveRoute(mixedReq, undefined, { name: 'New Route', points });
    const mixed = await transport.workspace(mixedReq);
    assert.equal(mixed.vehicles.length, 2);
    assert.equal(mixed.routes.length, 2);
    const olderBus = mixed.vehicles.find((row) => idOf(row) === idOf(legacyVehicle));
    assert.deepEqual([olderBus.name, olderBus.plate, olderBus.capacity], ['UP 03', 'UP 03', 24]);
    const olderPath = mixed.routes.find((row) => idOf(row) === idOf(legacyRoute));
    assert.equal(olderPath.name, 'Earlier Route');
    assert.deepEqual(olderPath.points.map((point) => point.placeId), ['place-a', 'place-c']);
    await assert.rejects(transport.saveVehicle(mixedReq, undefined, vehicle('UP-03', '9876501236')), { statusCode: 409 });
    await assert.rejects(transport.saveRoute(mixedReq, undefined, { name: 'EARLIER ROUTE', points }), { statusCode: 409 });
    assert.equal(currentVehicle.registration, currentVehicle.plate);
    assert.equal(currentRoute.nameKey, 'new route');
    const savedVehicle = await transport.saveVehicle(mixedReq, idOf(legacyVehicle), {
      ...vehicle(olderBus.plate, '9876501237'), name: 'Updated bus',
    });
    assert.equal(idOf(savedVehicle), idOf(legacyVehicle));
    assert.equal(savedVehicle.plateKey, 'UP03');
  });

  await tenantContext.run({ schoolId: 'OTHER-SCHOOL' }, async () => {
    const other = await transport.workspace({ schoolId: 'OTHER-SCHOOL' });
    assert.deepEqual(other.routes, []);
    assert.deepEqual(other.vehicles, []);
  });
  const saved = JSON.parse(files.get(basename));
  assert.equal(saved.transportRuns.length, 4);
  assert.ok(saved.transportEvents.some((item) => item.action === 'Student moved'));

  await tenantContext.run({ schoolId, user: req.user, academicScope }, async () => {
    const c = await transport.saveVehicle(req, undefined, { ...vehicle('UP 05', '9876501238'), capacity: 2 });
    const d = await transport.saveVehicle(req, undefined, { ...vehicle('UP 06', '9876501239'), capacity: 2 });
    const path = await transport.saveRoute(req, undefined, {
      name: 'Vehicle-first route', vehicleId: idOf(c),
      points: points.map((point, index) => ({ ...point,
        expectedPickupTime: index === 1 ? '10:20' : '', expectedDropoffTime: index === 1 ? '16:20' : '',
      })),
    });
    await transport.reuseRoute(req, idOf(d), idOf(path));
    await transport.reuseRoute(req, idOf(d), idOf(path));
    const workspace = await transport.workspace(req);
    for (const item of [c, d]) {
      assert.deepEqual(workspace.vehicles.find((row) => idOf(row) === idOf(item)).routeIds, [idOf(path)]);
    }
    assert.equal(path.points[1].expectedPickupTime, '10:20');
    assert.equal(path.points[1].expectedDropoffTime, '16:20');
    const common = {
      routeId: idOf(path), vehicleId: idOf(c), explicitStopTimes: true,
      days: [1, 2, 3, 4, 5], startDate: '2026-11-02', endDate: '2026-12-30',
    };
    const morning = { ...common, direction: 'pickup', startTime: '10:00', endTime: '11:00',
      points: path.points.map((point) => ({ ...point, plannedTime: point.expectedPickupTime })),
    };
    const afternoon = { ...common, direction: 'dropoff', startTime: '16:00', endTime: '17:00',
      points: [...path.points].reverse().map((point) => ({ ...point, plannedTime: point.expectedDropoffTime })),
    };
    await assert.rejects(transport.saveRun(req, undefined, { ...afternoon, points: path.points }), { statusCode: 409 });
    await assert.rejects(transport.saveRun(req, undefined, {
      ...morning, points: morning.points.map((point, index) => index === 1 ? { ...point, plannedTime: '11:30' } : point),
    }), /Expected stop times/);
    const { runs: [pickup] } = await transport.saveRun(req, undefined, morning);
    const { runs: [dropoff] } = await transport.saveRun(req, undefined, afternoon);
    assert.deepEqual(dropoff.points.map((point) => point.id), ['end', 'stop', 'start']);
    const request = { runId: idOf(pickup), pairedRunId: idOf(dropoff),
      students: [{ studentId: 'three', stopId: 'stop' }, { studentId: 'two', stopId: null }],
    };
    // Keep the existing earlier-session regression allocations while testing a separate date range.
    const revisedWindow = { startDate: '2027-01-04', endDate: '2027-01-29' };
    await transport.saveRun(req, idOf(pickup), { ...morning, ...revisedWindow });
    await transport.saveRun(req, idOf(dropoff), { ...afternoon, ...revisedWindow });
    const added = await transport.assign(req, request);
    assert.equal(added.length, 4);
    assert.equal(added.filter((row) => row.studentId === 'two' && row.stopId === null).length, 2);
    const profile = await transport.studentTransport(req, 'three');
    assert.deepEqual(profile.assignments.map((row) => [row.stop.id, row.time]), [['stop', '10:20'], ['stop', '16:20']]);
    assert.equal((await transport.workspace(req)).runs.find((run) => idOf(run) === idOf(pickup)).seatsLeft, 0);
    await assert.rejects(transport.assign(req, { runId: idOf(pickup), students: [{ studentId: 'one', stopId: null }] }), /0 seats left/);
    await transport.setStatus(req, 'vehicles', idOf(c), 'inactive');
    assert.ok((await transport.studentTransport(req, 'three')).assignments.every((row) => row.status === 'inactive'));
    await transport.saveRun(req, idOf(pickup), { ...morning, ...revisedWindow });
    await assert.rejects(transport.assign(req, request), /Activate this run/);
    await transport.setStatus(req, 'vehicles', idOf(c), 'active');
    await transport.setStatus(req, 'routes', idOf(path), 'inactive');
    assert.ok((await transport.studentTransport(req, 'three')).assignments.every((row) => row.status === 'inactive'));
    await transport.setStatus(req, 'routes', idOf(path), 'active');
    await transport.setStatus(req, 'runs', idOf(pickup), 'inactive');
    const { runs: [replacement] } = await transport.saveRun(req, undefined, { ...morning, ...revisedWindow });
    await assert.rejects(transport.setStatus(req, 'runs', idOf(pickup), 'active'), /already booked/);
    await transport.setStatus(req, 'runs', idOf(replacement), 'inactive');
    await transport.setStatus(req, 'runs', idOf(pickup), 'active');
    assert.ok((await transport.studentTransport(req, 'three')).assignments.every((row) => row.status === 'active'));
    const { studentToolExecutors } = await import('../ai/tools/student.tools.js');
    const self = { schoolId, user: { role: 'student', profileId: 'three', name: 'Amit' } };
    const result = await studentToolExecutors.getStudentTransport({}, self);
    assert.deepEqual(result.transport.assignments.map((row) => row.time), ['10:20', '16:20']);
    assert.equal((await studentToolExecutors.getStudentTransport({}, { schoolId, user: { role: 'teacher' } })).success, false);
  });

  const sharedSchool = 'TRANSPORT-SHARED';
  const sharedScope = { ...academicScope, schoolId: sharedSchool };
  const sharedReq = { schoolId: sharedSchool, user: { ...req.user, schoolId: sharedSchool } };
  await tenantContext.run({ schoolId: sharedSchool, user: sharedReq.user, academicScope: sharedScope }, async () => {
    FallbackDb.create('masterPeriods', { schoolId: sharedSchool, sessionId, scheduleType: 'regular',
      isDefault: true, days: ['monday', 'wednesday', 'friday'], daySchedules: { friday: { enabled: false } },
    });
    FallbackDb.create('studentSessionHistories', { schoolId: sharedSchool, sessionId,
      studentId: 'shared-rider', studentName: 'Shared rider', status: 'active',
    });
    const bus = await transport.saveVehicle(sharedReq, undefined, { ...vehicle('UP 07', '9876501240'), capacity: 2 });
    const route = await transport.saveRoute(sharedReq, undefined, { name: 'Shared school route', vehicleId: idOf(bus), points });
    const updatedStops = points.map((point, index) => ({ ...point,
      expectedPickupTime: ['', '07:10', '07:30'][index],
      expectedDropoffTime: ['15:00', '15:15', ''][index],
    }));
    const request = { sharedStops: true, vehicleId: idOf(bus), routeId: idOf(route), points: updatedStops };
    await assert.rejects(transport.saveRun(sharedReq, undefined, { ...request, points: [...updatedStops].reverse() }), /route stops have changed/);
    await assert.rejects(transport.saveRun(sharedReq, undefined, { ...request,
      points: updatedStops.map((point) => ({ ...point, expectedDropoffTime: point.expectedPickupTime })),
    }), /times overlap/);
    const { runs: [shared] } = await transport.saveRun(sharedReq, undefined, request);
    assert.deepEqual(shared.days, [1, 3]);
    assert.deepEqual([shared.startDate, shared.endDate], [academicScope.session.startDate, academicScope.session.endDate]);
    assert.deepEqual(shared.points.map((point) => point.id), ['start', 'stop', 'end']);
    assert.equal(shared.points[0].expectedPickupTime, '');
    assert.equal(shared.points[2].expectedDropoffTime, '');
    assert.equal(shared.direction, null);
    await assert.rejects(transport.saveRun(sharedReq, undefined, {
      ...request, points: points.map((point, index) => ({ ...point, expectedDropoffTime: index === 1 ? '15:05' : '' })),
    }), /already booked/);
    const added = await transport.assign(sharedReq, { runId: idOf(shared), students: [{ studentId: 'shared-rider', stopId: 'stop' }] });
    assert.equal(added.length, 1);
    const changed = updatedStops.map((point, index) => index === 1 ? { ...point, expectedDropoffTime: '15:20' } : point);
    await transport.saveRun(sharedReq, idOf(shared), { ...request, points: changed });
    const profile = await transport.studentTransport(sharedReq, 'shared-rider');
    assert.equal(profile.assignments.length, 1);
    assert.equal(profile.assignments[0].sharedStops, true);
    assert.deepEqual([profile.assignments[0].stop.expectedPickupTime, profile.assignments[0].stop.expectedDropoffTime], ['07:10', '15:20']);
    const workspace = await transport.workspace(sharedReq);
    assert.equal(workspace.runs[0].seatsLeft, 1);
    const { runs: [untimed] } = await transport.saveRun(sharedReq, undefined, { ...request, points });
    assert.equal(untimed.points.every((point) => !point.expectedPickupTime && !point.expectedDropoffTime), true);

    FallbackDb.create('studentSessionHistories', { schoolId: sharedSchool, sessionId,
      studentId: 'legacy-rider', studentName: 'Legacy rider', status: 'active',
    });
    const { runs: [legacy] } = await transport.saveRun(sharedReq, undefined, {
      vehicleId: idOf(bus), routeId: idOf(route), points,
      direction: 'pickup', startTime: '09:00', endTime: '10:00', startDate: '2026-11-02', endDate: '2026-11-30', days: [1, 2],
    });
    await transport.assign(sharedReq, { runId: idOf(legacy), students: [{ studentId: 'legacy-rider', stopId: 'stop' }] });
    const { runs: [converted] } = await transport.saveRun(sharedReq, idOf(legacy), {
      ...request, points: updatedStops.map((point, index) => ({
        ...point, expectedPickupTime: ['', '09:15', '09:30'][index], expectedDropoffTime: ['', '13:00', '13:20'][index],
      })),
    });
    assert.deepEqual([converted.startDate, converted.endDate, converted.days], ['2026-11-02', '2026-11-30', [1, 2]]);
    const legacyProfile = await transport.studentTransport(sharedReq, 'legacy-rider');
    assert.equal(legacyProfile.assignments.length, 1);
    assert.equal(legacyProfile.assignments[0].stop.expectedDropoffTime, '13:00');
  });

  const location = (latitude, longitude) => ({ latLng: { latitude, longitude } });
  const result = await computeRoute(['rges-address:pin:77.1,28.1', 'place-b', 'rges-address:School gate'], {
    key: 'test-key',
    request: async (url, config) => {
      assert.equal(new URL(url).hostname, 'routes.googleapis.com');
      assert.equal(config.headers['X-Goog-Api-Key'], 'test-key');
      assert.deepEqual(JSON.parse(config.body).origin, { location: location(28.1, 77.1) });
      assert.deepEqual(JSON.parse(config.body).destination, { address: 'School gate' });
      assert.deepEqual(JSON.parse(config.body).intermediates, [{ placeId: 'place-b' }]);
      return new Response(JSON.stringify({ routes: [{
        polyline: { encodedPolyline: 'encoded-path' }, distanceMeters: 2500,
        legs: [
          { startLocation: location(28.1, 77.1), endLocation: location(28.2, 77.2), duration: '30s' },
          { startLocation: location(28.2, 77.2), endLocation: location(28.3, 77.3), duration: '121s' },
        ],
      }] }), { status: 200 });
    },
  });
  assert.deepEqual(result.travelMinutes, [0, 1, 3]);
  assert.equal(result.locations.length, 3);
  console.log('Transport checks passed: school and session scope, multi-bus scheduling, seat race, transfer, legacy review, profile and Google request.');
} finally {
  Object.assign(fs, original);
}
