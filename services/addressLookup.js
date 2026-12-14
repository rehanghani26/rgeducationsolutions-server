import { addressText, normalizeAddress } from '../utils/address.js';
import { trackProviderUsage } from './platformUsageService.js';

function lookupError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

async function places(operation, path, params, body) {
  const key = process.env.AWS_LOCATION_API_KEY;
  if (!key) throw lookupError('Address search is unavailable. Enter the address manually.', 503);
  const region = process.env.AWS_LOCATION_REGION || 'ap-south-1';
  const url = new URL(path, 'https://places.geo.' + region + '.amazonaws.com');
  url.search = new URLSearchParams({ ...params, key });
  const response = await trackProviderUsage('location', 'Amazon Location', operation, () => fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  })).catch(() => null);
  if (!response?.ok) throw lookupError('Address search is unavailable. Enter the address manually.', 502);
  return response.json();
}

export async function suggestAddresses(query) {
  const text = addressText(query, 'Address search');
  if (text.length < 2) return [];
  const { ResultItems = [] } = await places('Suggest', '/v2/suggest', {}, {
    QueryText: text, BiasPosition: [78.96, 20.59], MaxResults: 6,
  });
  return ResultItems.filter((item) => item.Place?.PlaceId && (item.Place.Address?.Label || item.Title))
    .map((item) => ({ id: item.Place.PlaceId, label: item.Place.Address?.Label || item.Title }));
}

export async function resolveAddress(id) {
  const placeId = addressText(id, 'Address reference', 1024);
  if (!placeId) throw lookupError('Choose an address.', 400);
  const place = await places('GetPlace', '/v2/place/' + encodeURIComponent(placeId), { 'intended-use': 'Storage' });
  const point = place.Position;
  return placeAddress(place, point ? { lng: point[0], lat: point[1] } : null);
}

function placeAddress({ Address = {}, Title }, location) {
  return normalizeAddress({
    label: Address.Label || Title,
    addressLine1: [Address.AddressNumber, Address.Street].filter(Boolean).join(' ') || Title,
    city: Address.Locality || Address.District || Address.SubRegion?.Name,
    state: Address.Region?.Name,
    country: Address.Country?.Name,
    postalCode: Address.PostalCode,
    location,
  }, { required: true });
}

export async function reverseAddress(coordinates) {
  const { lng, lat } = coordinates ?? {};
  if (!Number.isFinite(lng) || Math.abs(lng) > 180 || !Number.isFinite(lat) || Math.abs(lat) > 90) {
    throw lookupError('Enter valid location coordinates.', 400);
  }
  const { ResultItems = [] } = await places('ReverseGeocode', '/v2/reverse-geocode', {}, {
    QueryPosition: [lng, lat], MaxResults: 1, IntendedUse: 'Storage',
  });
  const [place] = ResultItems;
  return place?.Address?.Label || place?.Title ? placeAddress(place, { lng, lat }) : null;
}
