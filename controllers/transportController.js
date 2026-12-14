import * as transport from '../services/transportService.js';
import { checkLocationQuota, trackProviderUsage } from '../services/platformUsageService.js';
import { academicError } from '../utils/academicScope.js';
import { field } from '../utils/transportSchedule.js';
import { sendError, sendSuccess } from '../utils/responseUtil.js';

const handle = (work) => async (req, res) => {
  try {
    return sendSuccess(res, undefined, await work(req));
  } catch (error) {
    if (error.code === 11000) return sendError(res, 'A transport record already exists. Refresh and try again.', 409);
    if (error.name === 'ValidationError' || error.name === 'CastError') return sendError(res, 'Check the transport details and try again.', 400);
    if (!error.statusCode) console.error('Transport operation failed:', error);
    return sendError(res, error.statusCode ? error.message : 'Unable to load or save transport records.', error.statusCode || 500);
  }
};

export const workspace = handle(transport.workspace);
export const saveVehicle = handle((req) => transport.saveVehicle(req, req.params.id, req.body));
export const saveRoute = handle((req) => transport.saveRoute(req, req.params.id, req.body));
export const saveRun = handle((req) => transport.saveRun(req, req.params.id, req.body));
export const reuseRoute = handle((req) => transport.reuseRoute(req, req.params.id, req.body.routeId));
export const setStatus = handle((req) => transport.setStatus(req, req.params.kind, req.params.id, req.body.status));
export const students = handle(transport.students);
export const assign = handle((req) => transport.assign(req, req.body));
export const removeAssignment = handle((req) => transport.removeAssignment(req, req.params.id));
export const studentTransport = handle((req) => transport.studentTransport(req, req.params.studentId));

export async function computeRoute(placeIds, { key = process.env.GOOGLE_MAPS_SERVER_KEY, request = fetch } = {}) {
  if (!key) throw academicError('Route directions require GOOGLE_MAPS_SERVER_KEY on the server.', 503);
  if (!Array.isArray(placeIds) || placeIds.length < 2 || placeIds.length > 27) {
    throw academicError('Select two to 27 route locations.');
  }
  const waypoints = placeIds.map(value => {
    const placeId = field(value, 'route location', 512);
    if (!placeId.startsWith('rges-address:')) return { placeId };
    const address = placeId.slice('rges-address:'.length);
    if (!address.startsWith('pin:')) return { address: field(address, 'stop address', 512) };
    const parts = address.slice(4).split(',');
    const [longitude, latitude] = parts.map(Number);
    if (parts.length !== 2 || parts.some(part => !part.trim()) || !Number.isFinite(latitude) || Math.abs(latitude) > 90 ||
      !Number.isFinite(longitude) || Math.abs(longitude) > 180) throw academicError('Select valid coordinates for each stop.');
    return { location: { latLng: { latitude, longitude } } };
  });
  let response;
  try {
    response = await trackProviderUsage('location', 'Google', 'ComputeRoutes', () => request('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': 'routes.polyline.encodedPolyline,routes.distanceMeters,routes.legs.duration,routes.legs.startLocation.latLng,routes.legs.endLocation.latLng',
      },
      body: JSON.stringify({
        origin: waypoints[0], destination: waypoints.at(-1), intermediates: waypoints.slice(1, -1),
        travelMode: 'DRIVE', routingPreference: 'TRAFFIC_UNAWARE',
      }),
      signal: AbortSignal.timeout(10000),
    }));
  } catch {
    throw academicError('Google route directions could not be reached. Try again.', 502);
  }
  if (!response.ok) throw academicError('Google could not calculate these directions. Check the addresses and Routes API configuration.', 502);
  const { routes } = await response.json();
  const route = routes?.[0];
  const legs = route?.legs || [];
  if (!route?.polyline?.encodedPolyline || legs.length !== waypoints.length - 1) {
    throw academicError('No driving route was found through these stops.', 422);
  }
  const locations = [legs[0].startLocation, ...legs.map((leg) => leg.endLocation)]
    .map(({ latLng }) => ({ lat: latLng.latitude || 0, lng: latLng.longitude || 0 }));
  return {
    locations, distanceMeters: route.distanceMeters,
    encodedPolyline: route.polyline.encodedPolyline,
    travelMinutes: [0, ...legs.map((leg) => Math.ceil(parseFloat(leg.duration || '0') / 60))],
  };
}

export const directions = handle(async (req) => {
  const quota = await checkLocationQuota(req.schoolId, req.schoolAccess);
  if (!quota.allowed) {
    req.usageBlockedReason = quota.code === 'LOCATION_API_DISABLED' ? 'location_disabled' : 'location_quota';
    throw academicError(quota.message, quota.code === 'LOCATION_API_DISABLED' ? 403 : 429);
  }
  return computeRoute(req.body.placeIds);
});
