import { normalizeAddress } from './address.js';
import { randomUUID } from 'node:crypto';
import { academicError } from './academicScope.js';

export const idOf = (record) => String(record?._id || record?.id || '');
export const clean = (value) => typeof value === 'string' ? value.trim() : '';
export const keyOf = (value) => clean(value).toLowerCase();
export const minutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
const day = 86400000;
const clockLabel = (value) => [Math.floor(value / 60), value % 60].map((part) => String(part).padStart(2, '0')).join(':');
const stopTimeFields = [
  ['pickup', 'expectedPickupTime', 'Pickup'],
  ['dropoff', 'expectedDropoffTime', 'Drop-off'],
];

export function field(value, label, limit = 120, required = true) {
  const text = clean(value);
  if (text.length > limit || (required && !text)) throw academicError('Enter a valid ' + label + '.');
  return text;
}

export function integer(value, label, min, max) {
  const number = clean(value) === '' && typeof value !== 'number' ? NaN : Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw academicError('Enter ' + label + ' between ' + min + ' and ' + max + '.');
  }
  return number;
}

export function routePoints(raw) {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 27) {
    throw academicError('Add a start, a destination, and up to 25 intermediate stops.');
  }
  if (raw.some((point) => !point || typeof point !== 'object' || Array.isArray(point))) {
    throw academicError('Enter a valid location for each stop.');
  }
  const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  const readTime = (value) => {
    const time = field(value, 'stop time', 5, false);
    if (time && !clock.test(time)) throw academicError('Enter a valid stop time.');
    return time;
  };
  const points = raw.map((point, index) => ({
    id: point.id ? field(point.id, 'stop ID', 80) : randomUUID(),
    label: field(clean(point.label) || point.address, 'stop address', 600),
    placeId: field(point.placeId, 'address for stop ' + (index + 1), 512),
    address: field(point.address, 'address', 600, false),
    streetAddress: field(point.streetAddress, 'street address', 500, false),
    ...(point.addressDetails != null && { addressDetails: normalizeAddress(point.addressDetails, { name: 'Stop address', max: 600 }) }),
    plannedTime: readTime(point.plannedTime),
    expectedPickupTime: readTime(point.expectedPickupTime),
    expectedDropoffTime: readTime(point.expectedDropoffTime),
    travelMinutes: index === 0 ? 0 : integer(point.travelMinutes === '' ? 0 : point.travelMinutes ?? 0, 'travel minutes', 0, 720),
    waitMinutes: index === raw.length - 1 ? 0 : integer(point.waitMinutes === '' ? 0 : point.waitMinutes ?? 0, 'wait minutes', 0, 180),
    ...(point.zoneName != null && String(point.zoneName).trim() !== '' && { zoneName: field(point.zoneName, 'zone name', 80, false) }),
    ...(point.distanceKm != null && point.distanceKm !== '' && Number.isFinite(Number(point.distanceKm)) && Number(point.distanceKm) >= 0 && {
      distanceKm: Math.round(Number(point.distanceKm) * 100) / 100,
    }),
  }));
  if (new Set(points.map((point) => point.id)).size !== points.length) {
    throw academicError('Each stop must have its own stop ID.');
  }
  return points;
}

function dateValue(value) {
  const date = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(value + 'T00:00:00Z');
  if (!date || !Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== value) {
    throw academicError('Enter valid run dates.');
  }
  return date;
}

export function validateRun(body, scope, points) {
  const { startTime, endTime, startDate, endDate, direction } = body;
  const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  if (typeof startTime !== 'string' || typeof endTime !== 'string' || !clock.test(startTime) || !clock.test(endTime) || minutes(startTime) >= minutes(endTime)) {
    throw academicError('Enter a departure and an arrival time on the same day.');
  }
  const start = dateValue(startDate);
  const end = dateValue(endDate);
  const firstDay = new Date(scope.session.startDate).toISOString().slice(0, 10);
  const lastDay = new Date(scope.session.endDate).toISOString().slice(0, 10);
  if (start > end || startDate < firstDay || endDate > lastDay) {
    throw academicError('Choose a date range within the selected academic session.');
  }
  if (!['pickup', 'dropoff'].includes(direction)) throw academicError('Choose pickup or drop-off.');
  const days = [...new Set(Array.isArray(body.days) ? body.days : [])];
  if (!days.length || days.some((value) => !Number.isInteger(value) || value < 0 || value > 6)) {
    throw academicError('Select operating days.');
  }
  const schedule = { startTime, endTime, startDate, endDate, direction, days, points };
  if (!shareOperatingDay(schedule, schedule)) throw academicError('The date range contains none of the operating days.');
  const duration = points.reduce((total, point) => total + point.waitMinutes + point.travelMinutes, 0);
  if (minutes(startTime) + duration > minutes(endTime)) {
    throw academicError('The arrival time must allow for all travel and wait minutes.');
  }
  let previousTime = startTime;
  for (const point of points) {
    if (!point.plannedTime) continue;
    if (point.plannedTime < previousTime || point.plannedTime > endTime) {
      throw academicError('Expected stop times must follow the stop order and fall within the run window.');
    }
    previousTime = point.plannedTime;
  }
  return schedule;
}

export function shareOperatingDay(a, b) {
  const start = Date.parse(a.startDate > b.startDate ? a.startDate : b.startDate);
  const end = Date.parse(a.endDate < b.endDate ? a.endDate : b.endDate);
  const days = a.days.filter((value) => b.days.includes(value));
  for (let time = start; time <= end && time < start + day * 7; time += day) {
    if (days.includes(new Date(time).getUTCDay())) return true;
  }
  return false;
}

export function overlap(a, b) {
  return a.startTime < b.endTime && b.startTime < a.endTime && shareOperatingDay(a, b);
}

export function runWindows(run) {
  if (!run.sharedStops) return [run];
  return stopTimeFields.flatMap(([direction, fieldName]) => {
    const points = run.points.filter((point) => point[fieldName]);
    if (!points.length) return [];
    const startTime = points[0][fieldName];
    const lastTime = points.at(-1)[fieldName];
    const endTime = lastTime === startTime ? clockLabel(minutes(lastTime) + 1) : lastTime;
    return [{ ...run, direction, startTime, endTime, points }];
  });
}

export function validateSharedRun(points, scope, existing, days) {
  for (const [, fieldName, label] of stopTimeFields) {
    let previous = '';
    for (const point of points) {
      const time = point[fieldName];
      if (!time) continue;
      if (time < previous) throw academicError(label + ' times must follow the shared stop order.');
      previous = time;
    }
  }
  const schedule = {
    sharedStops: true, direction: null, startTime: null, endTime: null, points, days,
    startDate: existing?.startDate || new Date(scope.session.startDate).toISOString().slice(0, 10),
    endDate: existing?.endDate || new Date(scope.session.endDate).toISOString().slice(0, 10),
  };
  const [pickup, dropoff] = runWindows(schedule);
  if (pickup && dropoff && overlap(pickup, dropoff)) throw academicError('Pickup and drop-off times overlap on this run.');
  return schedule;
}

export function stopTimes(run) {
  if (run.sharedStops) return run.points;
  let minute = minutes(run.startTime);
  return run.points.map((point, index) => {
    minute += point.travelMinutes || 0;
    if (index === run.points.length - 1) minute = minutes(run.endTime);
    const arrival = clockLabel(minute);
    minute += point.waitMinutes || 0;
    return { ...point, arrival, departure: clockLabel(minute), expectedTime: point.plannedTime || null };
  });
}
