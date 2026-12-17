import { uploadManagedFile, getStoredFileId, isS3Key } from '../config/s3.js';
import { schoolAddress } from './schoolSettingsService.js';
import { FallbackDb } from './dbFallback.js';
import { allowsRoleAccess, normalizeRole } from './roleAccessService.js';
import { checkFallback } from '../config/db.js';
import Setting from '../models/Setting.js';
import { academicError, getAcademicScope } from '../utils/academicScope.js';
import { clean, field, idOf, integer, keyOf, overlap, routePoints, runWindows, shareOperatingDay, stopTimes, validateRun, validateSharedRun } from '../utils/transportSchedule.js';
import { listMasterPeriods } from './masterPeriodService.js';
import { getSchool, readProcurement, writeProcurement } from './procurementStore.js';
import { findScopedEnrollment, scopedStudentRoster } from './studentEnrollmentService.js';
import { syncStudentFeesSafely } from './financeBillingService.js';

const vehicles = 'transportVehicles';
const routes = 'transportRoutes';
const runs = 'transportRuns';
const allocations = 'transportAllocations';
const events = 'transportEvents';
const collections = [vehicles, routes, runs, allocations, events, 'transport', 'transportAssignments', 'studentSessionHistories'];
const adminRoles = new Set(['super-admin', 'school-admin', 'principal']);
export const managesTransport = (req) => adminRoles.has(normalizeRole(req.user?.role));

function scopeFor(req, writable = false) {
  const scope = getAcademicScope();
  if (writable && (!scope?.sessionId || scope.readOnly || scope.schoolId !== getSchool(req))) {
    throw academicError('Select the active academic session.', 409);
  }
  return scope?.schoolId === getSchool(req) ? scope : null;
}

function change(req, action) {
  if (scopeFor(req)?.readOnly) throw academicError('This academic session is read-only.', 409);
  return writeProcurement(req, collections, async (store) => {
    // All writes lock in the same order, including competing seat reservations and schedule edits.
    await store.lockTransport();
    return action(store);
  });
}

const named = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });
const numberPlateKey = (plate) => plate.toUpperCase().replace(/[^A-Z0-9]/g, '');
const statusOf = (row) => row?.status === 'inactive' || (!row?.status && row?.available === false) ? 'inactive' : 'active';

function requestedStatus(status, existing) {
  if (status === undefined) return statusOf(existing);
  if (status !== 'active' && status !== 'inactive') throw academicError('Choose Active or Inactive.');
  return status;
}

function activeRun(run, fleet, paths) {
  const vehicle = fleet.find((row) => idOf(row) === run.vehicleId);
  const route = paths.find((row) => idOf(row) === run.routeId);
  return Boolean(vehicle && route && [run, vehicle, route].every((row) => statusOf(row) === 'active'));
}

const VEHICLE_TYPE_OPTIONS = new Set(['AC Bus', 'Non-AC Bus', 'Mini-Bus', 'AC Van', 'Non-AC Van', 'Cab / Auto', 'Other']);

function vehicleDetails(vehicle) {
  const plate = clean(vehicle.plate) || clean(vehicle.registration);
  const vehicleType = VEHICLE_TYPE_OPTIONS.has(clean(vehicle.vehicleType)) ? clean(vehicle.vehicleType) : 'Non-AC Bus';
  return { ...vehicle, plate, plateKey: numberPlateKey(plate), name: clean(vehicle.name) || plate || 'Unnamed vehicle', vehicleType, status: statusOf(vehicle), routeIds: vehicle.routeIds || [] };
}

function routeDetails(route) {
  const name = clean(route.name) || clean(route.routeName) || 'Unnamed route';
  if (route.points?.length) return { ...route, name, status: statusOf(route) };

  // Earlier routes stored stops and the school destination in separate fields.
  const stops = Array.isArray(route.stops) ? route.stops : [];
  const points = stops.map((stop, index) => ({
    id: idOf(stop) || 'legacy-stop-' + index,
    label: clean(stop?.label) || clean(stop?.address) || clean(stop),
    placeId: clean(stop?.placeId),
    travelMinutes: index ? '' : 0,
    waitMinutes: 0,
  }));
  const campus = clean(route.campusAddress);
  const campusPlaceId = clean(route.campusPlaceId);
  if (campus || campusPlaceId) {
    points.push({ id: 'legacy-campus', label: campus, placeId: campusPlaceId, travelMinutes: points.length ? '' : 0, waitMinutes: 0 });
  }
  return { ...route, name, points, status: statusOf(route) };
}

async function requireRecord(store, collection, id, label) {
  const record = await store.get(collection, id);
  if (!record) throw academicError(label + ' not found.', 404);
  return record;
}

async function log(store, req, action, summary, sessionId, legacyAssignmentId) {
  await store.create(events, {
    action, summary, sessionId, legacyAssignmentId,
    actorName: req.user?.name || req.user?.username || 'Transport administrator',
  });
}

function asRun(run, fleet, paths, booked) {
  const vehicle = fleet.find((item) => idOf(item) === run.vehicleId);
  const studentCount = booked.filter((item) => item.runId === idOf(run)).length;
  return {
    ...run, status: statusOf(run), available: activeRun(run, fleet, paths), points: stopTimes(run), studentCount,
    seatsLeft: vehicle ? vehicle.capacity - studentCount : null,
  };
}

function firstRunTime(run) {
  return runWindows(run).map(({ startTime }) => clean(startTime)).sort()[0] || '';
}

export async function workspace(req) {
  const scope = scopeFor(req);
  const store = readProcurement(req);
  const sessionId = scope?.sessionId;
  const [fleet, paths, scheduled, booked, oldRoutes, oldAssignments, history, settings] = await Promise.all([
    store.find(vehicles), store.find(routes),
    store.find(runs),
    sessionId ? store.find(allocations, { sessionId }) : [],
    store.find('transport'), scope ? store.find('transportAssignments', { sessionId: sessionId || null, endedAt: null }) : [],
    store.find(events),
    checkFallback() ? FallbackDb.getSettings() : Setting.findOne({ schoolId: getSchool(req) }).select('addressLine1 addressLine2 city state postalCode country addressDetails').lean(),
  ]);
  const fleetDetails = fleet.map(vehicleDetails).sort(named);
  const routeUsage = scheduled.map((run) => ({ routeId: run.routeId, vehicleId: run.vehicleId, usedAt: run.updatedAt || run.createdAt }));
  for (const vehicle of fleetDetails) {
    vehicle.routeIds = [...new Set([...vehicle.routeIds, ...scheduled.filter((run) => run.vehicleId === idOf(vehicle)).map((run) => run.routeId)])];
  }
  return {
    vehicles: fleetDetails, routes: paths.map(routeDetails).sort(named), allocations: booked, routeUsage,
    runs: scheduled.filter((run) => sessionId && run.sessionId === sessionId)
      .map((run) => asRun(run, fleetDetails, paths, booked)).sort((a, b) => firstRunTime(a).localeCompare(firstRunTime(b))),
    session: sessionId ? { startDate: scope.session.startDate, endDate: scope.session.endDate } : null,
    canSchedule: Boolean(sessionId && !scope.readOnly),
    canConfigure: !scope?.readOnly,
    legacyRoutes: oldRoutes.filter((old) => !paths.some((path) => path.legacyRouteId === idOf(old))),
    legacyAssignments: oldAssignments.filter((old) => !history.some((item) => item.legacyAssignmentId === idOf(old))),
    history: history.filter((item) => !item.sessionId || item.sessionId === sessionId)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 25),
    searchArea: schoolAddress(settings).label,
  };
}

function vehicleFields(body) {
  const plate = field(body.plate, 'number plate', 25).toUpperCase();
  const plateKey = numberPlateKey(plate);
  if (!plateKey) throw academicError('Enter a valid number plate.');
  const photo = clean(body.photo);
  if (!isS3Key(photo) && (photo.length > 350000 || (photo && !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(photo)))) {
    throw academicError('Choose a JPEG, PNG, or WebP vehicle photo.');
  }
  const driverPhone = field(body.driverPhone, 'driver phone', 30);
  const helperPhone = field(body.helperPhone, 'helper phone', 30, false);
  for (const phone of [driverPhone, helperPhone].filter(Boolean)) {
    if (!/^\+?[\d\s().-]+$/.test(phone) || !/^\d{7,15}$/.test(phone.replace(/\D/g, ''))) {
      throw academicError('Enter a valid driver and helper phone number.');
    }
  }
  const rawType = clean(body.vehicleType);
  const vehicleType = !rawType ? 'Non-AC Bus' : VEHICLE_TYPE_OPTIONS.has(rawType) ? rawType : (() => { throw academicError('Choose a valid vehicle type.'); })();
  return {
    name: field(body.name, 'vehicle name'), plate, registration: plate, plateKey, photo, photoName: clean(body.photoName), vehicleType,
    capacity: integer(body.capacity, 'student capacity', 1, 250),
    driverName: field(body.driverName, 'driver name'), driverPhone,
    helperName: field(body.helperName, 'helper name', 120, false), helperPhone,
  };
}

const driverKey = (vehicle) => vehicle?.driverPhone?.replace(/\D/g, '').slice(-10);

function checkSchedule(candidate, fleet, existing) {
  const vehicle = fleet.find((item) => idOf(item) === candidate.vehicleId);
  const driver = driverKey(vehicle);
  const warnings = new Set();
  const candidateWindows = runWindows(candidate);
  for (const other of existing) {
    if (idOf(other) === idOf(candidate)) continue;
    const otherVehicle = fleet.find((item) => idOf(item) === other.vehicleId);
    const sameBus = other.vehicleId === candidate.vehicleId;
    const sameDriver = driver && driverKey(otherVehicle) === driver;
    if ((!sameBus && !sameDriver) || !shareOperatingDay(candidate, other)) continue;
    const otherWindows = runWindows(other);
    for (const window of candidateWindows) {
      for (const otherWindow of otherWindows) {
        if (overlap(window, otherWindow)) {
          throw academicError((sameBus ? vehicle.plate : vehicle.driverName) + ' is already booked on ' + other.routeName + ' at ' + otherWindow.startTime + '.', 409);
        }
        const [first, next] = window.startTime < otherWindow.startTime ? [window, otherWindow] : [otherWindow, window];
        if (first.endTime === next.startTime && first.points.at(-1).placeId !== next.points[0].placeId) {
          warnings.add(vehicle.plate + ' has back-to-back runs starting at different locations.');
        }
      }
    }
  }
  return warnings;
}

async function validateActiveRuns(store, fleet, paths, scheduled, affected) {
  const active = scheduled.filter((run) => activeRun(run, fleet, paths));
  for (const run of active.filter(affected)) {
    checkSchedule(run, fleet, active);
    const booked = await store.find(allocations, { runId: idOf(run) });
    const vehicle = fleet.find((row) => idOf(row) === run.vehicleId);
    if (booked.length > vehicle.capacity) throw academicError('This run has more students than available seats.', 409);
    for (const row of booked) {
      const others = (await store.find(allocations, { studentId: row.studentId })).filter((item) => item.runId !== idOf(run));
      if (conflictingAllocations(others, run, active).length) {
        throw academicError(row.studentName + ' already has another conflicting transport assignment.', 409);
      }
    }
  }
}

export function setStatus(req, kind, id, value) {
  const collection = { vehicles, routes, runs }[kind];
  if (![vehicles, routes, runs].includes(collection)) throw academicError('Transport record not found.', 404);
  if (value === undefined) throw academicError('Choose Active or Inactive.');
  const status = requestedStatus(value);
  return change(req, async (store) => {
    const row = await requireRecord(store, collection, id, 'Transport record');
    const scope = scopeFor(req, collection === runs);
    if (collection === runs && row.sessionId !== scope.sessionId) {
      throw academicError('Choose a run in the active academic session.', 409);
    }
    if (status === 'active' && statusOf(row) !== status) {
      const replace = (list, target) => list.map((item) => idOf(item) === target ? { ...item, status } : item);
      let fleet = (await store.find(vehicles)).map(vehicleDetails);
      let paths = await store.find(routes);
      let scheduled = await store.find(runs);
      if (collection === vehicles) fleet = replace(fleet, id);
      if (collection === routes) paths = replace(paths, id);
      if (collection === runs) scheduled = replace(scheduled, id);
      const affected = (run) => (collection === vehicles ? run.vehicleId : collection === routes ? run.routeId : idOf(run)) === id;
      await validateActiveRuns(store, fleet, paths, scheduled, affected);
    }
    const saved = await store.update(collection, id, { status });
    await log(store, req, status === 'active' ? 'Activated' : 'Inactivated', row.name || row.routeName || row.registration || id, row.sessionId);
    return saved;
  });
}

export function saveVehicle(req, id, body) {
  return change(req, async (store) => {
    const existing = id ? await requireRecord(store, vehicles, id, 'Vehicle') : null;
    const fields = { ...vehicleFields({ ...(existing && vehicleDetails(existing)), ...body }), status: requestedStatus(body.status, existing) };
    const fileId = getStoredFileId(fields.photo);
    if (fileId && fileId !== getStoredFileId(existing?.photo)) {
      const school = encodeURIComponent(getSchool(req));
      if (!fileId.startsWith('school-erp/transport/tenant/' + school + '/')) throw academicError('Invalid vehicle photo.');
    } else if (fields.photo.startsWith('data:image/') && fields.photo !== existing?.photo) {
      const [header, data] = fields.photo.split(',');
      const mimeType = header.slice(5, -7);
      const originalname = fields.photoName || 'vehicle.' + mimeType.split('/')[1];
      const file = await uploadManagedFile(req, 'school-erp/transport', { buffer: Buffer.from(data, 'base64'), originalname, mimetype: mimeType });
      fields.photo = file.id;
      fields.photoName = file.originalName;
    }
    const fleet = (await store.find(vehicles)).map(vehicleDetails);
    if (fleet.some((item) => item.plateKey === fields.plateKey && idOf(item) !== id)) {
      throw academicError('A vehicle already uses this number plate.', 409);
    }
    if (id) {
      const scheduled = await store.find(runs);
      const paths = await store.find(routes);
      const updatedFleet = fleet.map((item) => idOf(item) === id ? { ...item, ...fields } : item);
      for (const run of scheduled.filter((item) => item.vehicleId === id)) {
        const booked = await store.find(allocations, { runId: idOf(run) });
        if (booked.length > fields.capacity) throw academicError('This vehicle has a run with ' + booked.length + ' assigned students.', 409);
      }
      await validateActiveRuns(store, updatedFleet, paths, scheduled, (run) => run.vehicleId === id);
    }
    const vehicle = id ? await store.update(vehicles, id, fields) : await store.create(vehicles, fields);
    await log(store, req, id ? 'Vehicle updated' : 'Vehicle added', vehicle.name + ' · ' + vehicle.plate);
    return vehicle;
  });
}

export function saveRoute(req, id, body) {
  const name = field(body.name, 'route name');
  const fields = { name, nameKey: keyOf(name), points: routePoints(body.points) };
  if (fields.points.length < 3) throw academicError('Add at least one stop between the start and destination.');
  fields.sameEndpoint = body.sameEndpoint === true;
  if (fields.sameEndpoint) {
    const start = fields.points[0];
    Object.assign(fields.points.at(-1), { label: start.label, placeId: start.placeId, address: start.address, streetAddress: start.streetAddress, addressDetails: start.addressDetails });
  }
  return change(req, async (store) => {
    const existing = id ? await requireRecord(store, routes, id, 'Route') : null;
    fields.status = requestedStatus(body.status, existing);
    const scope = scopeFor(req);
    const refs = body.studentRefs;
    if (refs !== undefined && !Array.isArray(refs)) throw academicError('Choose valid students for the route.');
    if (refs) fields.studentRefs = [];
    const ids = new Set();
    for (const ref of refs || []) {
      const pickup = fields.points.findIndex((point) => point.id === ref?.pickupStopId);
      const drop = fields.points.findIndex((point) => point.id === ref?.dropStopId);
      if (pickup < 0 || drop <= pickup || !ref?.studentId || ids.has(ref.studentId)) {
        throw academicError('Choose each student once and a drop stop after pickup.');
      }
      ids.add(ref.studentId);
      const previous = existing?.studentRefs?.find((row) => row.studentId === ref.studentId);
      const scopedStudent = previous || (scope ? await findScopedEnrollment(req, ref.studentId, store) : null);
      const fallbackStudent = !scopedStudent && !scope ? await store.get('students', ref.studentId) : null;
      const resolvedStudent = scopedStudent || fallbackStudent;
      if (!previous && keyOf(resolvedStudent?.status) !== 'active') throw academicError('Choose an active student from the Students module.');
      fields.studentRefs.push({
        studentId: String(ref.studentId),
        studentName: resolvedStudent?.studentName || resolvedStudent?.name || [resolvedStudent?.firstName, resolvedStudent?.lastName].filter(Boolean).join(' ') || ref.studentName,
        className: resolvedStudent?.className || resolvedStudent?.class || ref.className || '',
        admissionNumber: resolvedStudent?.admissionNumber || ref.admissionNumber || '',
        pickupStopId: ref.pickupStopId,
        dropStopId: ref.dropStopId,
      });
    }
    const sameName = (await store.find(routes)).some((route) => idOf(route) !== id &&
      keyOf(clean(route.name) || clean(route.routeName)) === fields.nameKey);
    if (sameName) throw academicError('A route already uses this name.', 409);
    if (existing?.legacyRouteId) fields.legacyRouteId = existing.legacyRouteId;
    if (!existing && body.legacyRouteId) {
      const old = await requireRecord(store, 'transport', body.legacyRouteId, 'Existing route');
      if (await store.one(routes, { legacyRouteId: idOf(old) })) throw academicError('This route is already mapped.', 409);
      fields.legacyRouteId = idOf(old);
      if (Number.isFinite(old.fare)) fields.fare = old.fare;
    }
    if (existing && statusOf(existing) === 'inactive' && fields.status === 'active') {
      const fleet = (await store.find(vehicles)).map(vehicleDetails);
      const paths = (await store.find(routes)).map((path) => idOf(path) === id ? { ...path, ...fields } : path);
      await validateActiveRuns(store, fleet, paths, await store.find(runs), (run) => run.routeId === id);
    }
    const path = existing ? await store.update(routes, id, fields) : await store.create(routes, fields);
    if (body.vehicleId) {
      const vehicle = await requireRecord(store, vehicles, body.vehicleId, 'Vehicle');
      await attachRoute(store, vehicle, idOf(path));
    }
    await log(store, req, id ? 'Route updated' : 'Route added', path.name);
    return path;
  });
}

async function attachRoute(store, vehicle, routeId) {
  if ((vehicle.routeIds || []).includes(routeId)) return vehicleDetails(vehicle);
  return vehicleDetails(await store.update(vehicles, idOf(vehicle), { routeIds: [...(vehicle.routeIds || []), routeId] }));
}

export function reuseRoute(req, vehicleId, routeId) {
  return change(req, async (store) => {
    const path = await requireRecord(store, routes, routeId, 'Route');
    if (statusOf(path) !== 'active') throw academicError('Choose an active route.', 409);
    const existing = await requireRecord(store, vehicles, vehicleId, 'Vehicle');
    if (existing.routeIds?.includes(idOf(path))) return vehicleDetails(existing);
    const vehicle = await attachRoute(store, existing, idOf(path));
    await log(store, req, 'Route added to vehicle', routeDetails(path).name + ' · ' + vehicle.plate);
    return vehicle;
  });
}

export async function saveRun(req, id, body) {
  const scope = scopeFor(req, true);
  const submittedPoints = routePoints(body.points);
  const selectedVehicles = body.vehicleId ? [body.vehicleId] : body.vehicleIds;
  const vehicleIds = [...new Set(Array.isArray(selectedVehicles) ? selectedVehicles.filter((item) => typeof item === 'string' && item) : [])];
  if (!vehicleIds.length || (id && vehicleIds.length !== 1)) throw academicError('Select the vehicles for this run.');
  return change(req, async (store) => {
    const path = routeDetails(await requireRecord(store, routes, body.routeId, 'Route'));
    const fleet = (await store.find(vehicles)).map(vehicleDetails);
    const paths = await store.find(routes);
    const scheduled = await store.find(runs);
    const existing = id ? await requireRecord(store, runs, id, 'Run') : null;
    if (existing && (existing.sessionId !== scope.sessionId || existing.routeId !== idOf(path))) {
      throw academicError('This run belongs to a different route or session.', 409);
    }
    const sharedStops = body.sharedStops === true || existing?.sharedStops === true;
    if (sharedStops && !body.vehicleId) throw academicError('Choose the vehicle for this run.');
    const ordered = body.vehicleId
      ? runPoints(path, existing, body.direction, submittedPoints, sharedStops)
      : submittedPoints;
    const schedule = sharedStops
      ? validateSharedRun(ordered, scope, existing, existing?.days?.length ? existing.days : await schoolRunDays(req))
      : validateRun(body, scope, ordered);
    const booked = existing ? await store.find(allocations, { runId: id }) : [];
    const status = requestedStatus(body.status, existing);
    const active = scheduled.filter((run) => activeRun(run, fleet, paths));
    const saved = [];
    const warnings = new Set();
    for (const vehicleId of vehicleIds) {
      const vehicle = fleet.find((item) => idOf(item) === vehicleId);
      if (!vehicle) throw academicError('Choose a vehicle in this school.', 404);
      const record = { ...schedule, vehicleId, routeId: idOf(path), routeName: path.name, sessionId: scope.sessionId, status,
        explicitStopTimes: sharedStops || body.explicitStopTimes === true || existing?.explicitStopTimes === true };
      const candidate = { ...record, _id: id };
      const canOperate = activeRun(candidate, fleet, paths);
      if (!existing && status === 'active' && !canOperate) throw academicError('Activate the vehicle and route before scheduling this run.', 409);
      if (canOperate) checkSchedule(candidate, fleet, [...active, ...saved]).forEach((message) => warnings.add(message));
      if (booked.length > vehicle.capacity) throw academicError('The selected vehicle has too few seats.', 409);
      if (booked.some((item) => item.stopId && !record.points.some((point) => point.id === item.stopId))) {
        throw academicError('Move students from the removed stops before changing the run.', 409);
      }
      for (const item of booked) {
        const others = (await store.find(allocations, { studentId: item.studentId })).filter((row) => row.runId !== id);
        if (canOperate && conflictingAllocations(others, candidate, active).length) {
          throw academicError(item.studentName + ' already has another conflicting transport assignment.', 409);
        }
      }
      saved.push(id ? await store.update(runs, id, record) : await store.create(runs, record));
      await attachRoute(store, vehicle, idOf(path));
      await log(store, req, id ? 'Run updated' : 'Run scheduled', journeyLabel(record) + ' · ' + vehicle.plate, scope.sessionId);
    }
    return { runs: saved, warnings: [...warnings] };
  });
}

async function schoolRunDays(req) {
  const calendar = (await listMasterPeriods(req, 'regular')).find((item) => item.isDefault);
  const week = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  if (!calendar) return week.slice(1).map((name) => week.indexOf(name));
  return calendar.days.filter((name) => calendar.daySchedules[name]?.enabled).map((name) => week.indexOf(name));
}

function runPoints(path, existing, direction, submitted, sharedStops) {
  if (existing && !sharedStops && existing.direction !== direction) throw academicError('Create another run for a different journey.');
  const points = existing ? existing.points : !sharedStops && direction === 'dropoff' ? [...path.points].reverse() : path.points;
  if (points.length !== submitted.length || points.some((point, index) => point.id !== submitted[index].id ||
    point.placeId !== submitted[index].placeId)) {
    throw academicError('The route stops have changed. Reopen the run editor to use the saved route.', 409);
  }
  return routePoints(points.map((point, index) => {
    const { expectedPickupTime, expectedDropoffTime, plannedTime } = submitted[index];
    return {
      ...point, plannedTime: sharedStops ? '' : plannedTime,
      ...(sharedStops && { expectedPickupTime, expectedDropoffTime }),
      travelMinutes: existing && !sharedStops ? point.travelMinutes : 0,
      waitMinutes: existing && !sharedStops ? point.waitMinutes : 0,
    };
  }));
}

function conflictingAllocations(booked, run, scheduled) {
  const windows = runWindows(run);
  return booked.filter((row) => {
    const other = scheduled.find((item) => idOf(item) === row.runId);
    if (!other || !shareOperatingDay(run, other)) return false;
    const otherWindows = runWindows(other);
    if (!run.sharedStops && !other.sharedStops) {
      return run.direction === other.direction || overlap(run, other);
    }
    if (run.sharedStops && other.sharedStops) return true;
    const sharedWindows = run.sharedStops ? windows : otherWindows;
    const single = run.sharedStops ? other : run;
    return !sharedWindows.length || sharedWindows.some((window) => window.direction === single.direction || overlap(window, single));
  });
}

export async function students(req) {
  const scope = scopeFor(req);
  const query = keyOf(req.query.search);
  const store = readProcurement(req);
  const roster = (scope ? await scopedStudentRoster(req, { personal: false }) : await store.find('students')) || [];
  const active = roster.filter((row) => keyOf(row.status) === 'active');
  const matches = query
    ? active.filter((row) =>
      [row.name, [row.firstName, row.lastName].filter(Boolean).join(' '), row.admissionNumber, row.className, row.class]
        .some((value) => keyOf(value).includes(query)))
    : active;
  return matches
    .sort((a, b) => clean(a.name || a.firstName).localeCompare(clean(b.name || b.firstName)))
    .slice(0, 35)
    .map((row) => ({
      id: idOf(row),
      name: row.name || [row.firstName, row.lastName].filter(Boolean).join(' '),
      className: row.className || row.class || '',
      sectionName: row.sectionName || row.section || '',
      admissionNumber: row.admissionNumber || '',
    }));
}

export function assign(req, body) {
  const scope = scopeFor(req, true);
  const rows = body.students ?? (Array.isArray(body.studentIds)
    ? [...new Set(body.studentIds)].map((studentId) => ({ studentId, stopId: body.stopId })) : []);
  if (!Array.isArray(rows) || !rows.length || rows.length > 250 ||
    rows.some((row) => !clean(row?.studentId) || (row.stopId != null && typeof row.stopId !== 'string')) ||
    new Set(rows.map((row) => row.studentId)).size !== rows.length) {
    throw academicError('Select each student once.');
  }
  return change(req, async (store) => {
    const run = await requireRecord(store, runs, body.runId, 'Run');
    if (run.sessionId !== scope.sessionId) throw academicError('Choose a run for this academic session.', 409);
    const legacy = body.legacyAssignmentId ? await requireRecord(store, 'transportAssignments', body.legacyAssignmentId, 'Existing assignment') : null;
    if (legacy && (legacy.endedAt || String(legacy.sessionId) !== scope.sessionId || rows.length !== 1 || !rows[0].stopId || body.pairedRunId ||
      String(legacy.studentId) !== rows[0].studentId || await store.one(events, { legacyAssignmentId: idOf(legacy) }))) {
      throw academicError('This existing assignment is unavailable for review.', 409);
    }
    const fleet = (await store.find(vehicles)).map(vehicleDetails);
    const paths = await store.find(routes);
    const active = (await store.find(runs)).filter((candidate) => activeRun(candidate, fleet, paths));
    if (!activeRun(run, fleet, paths)) throw academicError('Activate this run before assigning students.', 409);
    const vehicle = fleet.find((item) => idOf(item) === run.vehicleId);
    const targets = [run];
    if (body.pairedRunId) {
      const paired = active.find((item) => idOf(item) === body.pairedRunId);
      if (!paired || paired.sessionId !== scope.sessionId || paired.routeId !== run.routeId || paired.vehicleId !== run.vehicleId ||
        run.sharedStops || paired.sharedStops || run.direction === paired.direction || !shareOperatingDay(run, paired)) {
        throw academicError('Choose a matching pickup or drop-off run.', 409);
      }
      targets.push(paired);
    }
    const enrollments = new Map();
    for (const { studentId } of rows) {
      const student = await findScopedEnrollment(req, studentId, store);
      if (student?.status !== 'active') throw academicError('Select students actively enrolled in this session.', 409);
      enrollments.set(studentId, student);
    }
    const savedRows = [];
    for (const target of targets) {
      const targetId = idOf(target);
      const assigned = await store.find(allocations, { runId: targetId });
      const existingByStudent = new Map(assigned.map((row) => [row.studentId, row]));
      const needed = rows.filter(({ studentId }) => !existingByStudent.has(studentId)).length;
      if (assigned.length + needed > vehicle.capacity) {
        throw academicError(journeyLabel(target) + ' has only ' + (vehicle.capacity - assigned.length) + ' seats left.', 409);
      }
      for (const { studentId, stopId } of rows) {
        if (stopId && !target.points.some((point) => point.id === stopId)) throw academicError('Choose a stop shared by the selected runs.');
        const student = enrollments.get(studentId);
        const existing = existingByStudent.get(studentId);
        const otherAssignments = await store.find(allocations, { studentId });
        const conflicting = conflictingAllocations(otherAssignments.filter((row) => row.runId !== targetId), target, active);
        if (conflicting.length && body.replace !== true) {
          throw academicError(student.studentName + ' has a conflicting assignment. Select Move from existing runs to reassign.', 409);
        }
        if (conflicting.some((row) => row.sessionId !== scope.sessionId)) {
          throw academicError('An assignment in another academic session conflicts with this run.', 409);
        }
        for (const row of conflicting) await store.remove(allocations, idOf(row));
        const data = {
          studentId, runId: targetId, sessionId: scope.sessionId,
          studentName: student.studentName, className: student.className, admissionNumber: student.admissionNumber,
          stopId: stopId || null, ...(legacy && { legacyAssignmentId: idOf(legacy) }),
        };
        savedRows.push(existing ? await store.update(allocations, idOf(existing), data) : await store.create(allocations, data));
        await log(store, req, conflicting.length ? 'Student moved' : existing ? 'Stop updated' : 'Student assigned',
          student.studentName + ' · ' + journeyLabel(target) + ' · ' + vehicle.plate, scope.sessionId, legacy ? idOf(legacy) : undefined);
      }
    }
    return savedRows;
  }).then(async (saved) => {
    for (const { studentId } of rows) {
      await syncStudentFeesSafely(req, studentId);
    }
    return saved;
  });
}

function journeyLabel(run) {
  if (run.sharedStops) return run.routeName + ' pickup & drop-off';
  return run.routeName + ' ' + (run.direction === 'dropoff' ? 'drop-off' : 'pickup') + ' at ' + run.startTime;
}

export function removeAssignment(req, id) {
  const scope = scopeFor(req, true);
  return change(req, async (store) => {
    const row = await requireRecord(store, allocations, id, 'Assignment');
    if (row.sessionId !== scope.sessionId) throw academicError('Choose an assignment in the active session.', 409);
    const run = await requireRecord(store, runs, row.runId, 'Run');
    await store.remove(allocations, id);
    await log(store, req, 'Student removed', row.studentName + ' · ' + journeyLabel(run), scope.sessionId);
    return { removed: true, studentId: row.studentId };
  }).then(async (removed) => {
    if (removed?.studentId) {
      await syncStudentFeesSafely(req, removed.studentId);
    }
    return { removed: true };
  });
}

export async function studentTransport(req, studentId) {
  const role = normalizeRole(req.user?.role);
  const ownId = String(req.user?.profileId || req.user?._id || req.user?.id || '');
  if (!managesTransport(req) && !(role === 'student' && ownId === studentId)) {
    throw academicError('You do not have access to this transport record.', 403);
  }
  const scope = scopeFor(req);
  const store = readProcurement(req);
  const sessionId = scope?.sessionId;
  const [booked, scheduled, fleet, old, history, paths] = await Promise.all([
    sessionId ? store.find(allocations, { studentId, sessionId }) : [],
    sessionId ? store.find(runs, { sessionId }) : [],
    store.find(vehicles), scope ? store.find('transportAssignments', { studentId, sessionId: sessionId || null, endedAt: null }) : [], store.find(events), store.find(routes),
  ]);
  return {
    assignments: booked.flatMap((row) => {
      const run = scheduled.find((item) => idOf(item) === row.runId);
      const storedVehicle = fleet.find((item) => idOf(item) === run?.vehicleId);
      if (!run || !storedVehicle) return [];
      const vehicle = vehicleDetails(storedVehicle);
      const stop = stopTimes(run).find((point) => point.id === row.stopId);
      const time = stop?.expectedTime || (run.explicitStopTimes ? null : run.direction === 'pickup' ? stop?.departure : stop?.arrival);
      return [{
        id: idOf(row), direction: run.direction, routeName: run.routeName, routeId: run.routeId,
        sharedStops: run.sharedStops === true,
        startDate: run.startDate, endDate: run.endDate, days: run.days, stop, time: time ?? null,
        status: activeRun(run, fleet, paths) ? 'active' : 'inactive',
        vehicle: { name: vehicle.name, plate: vehicle.plate, driverName: vehicle.driverName, driverPhone: vehicle.driverPhone },
      }];
    }),
    legacy: old.filter((row) => !history.some((item) => item.legacyAssignmentId === idOf(row)))
      .map(({ routeName, pickupStop }) => ({ routeName, pickupStop })),
  };
}
