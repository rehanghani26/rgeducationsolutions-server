import express from 'express';
import { protect } from '../middleware/auth.js';
import { recordUsage } from '../services/platformUsageService.js';
import { sendBadRequest } from '../utils/responseUtil.js';

const router = express.Router();
const locationOperations = {
  'Amazon Location': ['Suggest', 'GetPlace', 'ReverseGeocode', 'CalculateRoutes', 'Map resource'],
  Geoapify: ['Autocomplete', 'ReverseGeocode', 'Map resource'],
  Mapbox: ['ForwardGeocode', 'PermanentGeocode', 'ReverseGeocode', 'Directions', 'Map resource'],
  Google: ['Maps SDK', 'Map view', 'Place details'],
  OpenStreetMap: ['Map resource', 'Tile image'],
  OSRM: ['Directions'],
};

router.post('/location', protect, (req, res) => {
  const { events } = req.body || {};
  if (!Array.isArray(events) || !events.length || events.length > 100 || events.some((entry) =>
    !entry || !Object.hasOwn(locationOperations, entry.provider) || !locationOperations[entry.provider].includes(entry.operation) ||
    !Number.isSafeInteger(entry.count) || entry.count < 1 || entry.count > 10000 ||
    (entry.status !== null && (!Number.isInteger(entry.status) || entry.status < 100 || entry.status > 599)))) {
    return sendBadRequest(res, 'Invalid location usage events.');
  }

  for (const { provider, operation, status, count } of events) {
    recordUsage({ kind: 'location', provider, operation, status, count, schoolId: req.usageSchoolId, source: 'browser' });
  }
  return res.status(204).end();
});

export default router;
