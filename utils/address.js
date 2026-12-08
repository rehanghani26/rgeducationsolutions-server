export const postalAddressFields = ['addressLine1', 'addressLine2', 'city', 'state', 'postalCode', 'country'];
export const addressLimit = 500;

function invalidAddress(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

export function addressText(value, label = 'Address', max = addressLimit) {
  if (value == null) return '';
  if (typeof value !== 'string' || value.trim().length > max) {
    throw invalidAddress(label + ' must be text of up to ' + max + ' characters.');
  }
  return value.trim();
}

export function formatPostalAddress(address) {
  const street = address?.addressLine1 || '';
  const parts = new Set(street.split(',').map((part) => part.trim().toLowerCase()));
  const tail = postalAddressFields.slice(1).map((key) => address?.[key]).filter((value) => {
    if (!value || parts.has(value.toLowerCase())) return false;
    parts.add(value.toLowerCase());
    return true;
  });
  return [street, ...tail].filter(Boolean).join(', ');
}

export const exportAddressColumns = [
  ['Address', (record) => record?.address || formatPostalAddress({ ...(record?.addressDetails || {}), country: '' })],
  ['Address Line 1', (record) => record?.addressDetails?.addressLine1 || ''],
  ['Address Line 2', (record) => record?.addressDetails?.addressLine2 || ''],
  ['City', (record) => record?.addressDetails?.city || ''],
  ['State', (record) => record?.addressDetails?.state || ''],
  ['Postal Code', (record) => record?.addressDetails?.postalCode || ''],
];

export function normalizeAddress(input, { required = false, name = 'Address', max = addressLimit } = {}) {
  const source = typeof input === 'string' ? { label: input } : input ?? {};
  if (typeof source !== 'object' || Array.isArray(source)) throw invalidAddress('Enter a valid ' + name.toLowerCase() + '.');

  const aliases = {
    addressLine1: source.addressLine1 ?? source.streetAddress ?? source.street,
    postalCode: source.postalCode ?? source.pincode,
  };
  const parts = Object.fromEntries(postalAddressFields.map((key) => [key, addressText(aliases[key] ?? source[key], name)]));
  const label = addressText(source.label, name, max) || addressText(formatPostalAddress(parts), name, max);
  const { location } = source;
  if (location != null && (!Number.isFinite(location.lng) || Math.abs(location.lng) > 180 ||
      !Number.isFinite(location.lat) || Math.abs(location.lat) > 90)) {
    throw invalidAddress(name + ' has invalid coordinates.');
  }
  if (!label) {
    if (required) throw invalidAddress(name + ' is required.');
    return null;
  }
  return { label, ...parts, location: location == null ? null : { lng: location.lng, lat: location.lat } };
}

export function storedAddress(value, key = 'address', options) {
  if (value === undefined) return {};
  const details = normalizeAddress(value, options);
  return { [key]: details?.label || '', [key + 'Details']: details };
}

export function postedAddress(body, key = 'address', options) {
  const detailKey = key + 'Details';
  const value = body[key];
  const details = body[detailKey];
  if (details != null && (value === undefined || (typeof value === 'string' &&
      typeof details.label === 'string' && value.trim() === details.label.trim()))) {
    return storedAddress(details, key, options);
  }
  return storedAddress(value === undefined ? details : value, key, options);
}

export function normalizePortalAddress(portal) {
  if (!portal?.contact) return portal;
  return { ...portal, contact: { ...portal.contact, ...postedAddress(portal.contact) } };
}

export function postalAddressData(address) {
  return Object.fromEntries(postalAddressFields.map((key) => [key, address?.[key] ?? '']));
}

export function projectPostalAddress(input, existing = {}) {
  const changes = {};
  for (const key of postalAddressFields) {
    if (Object.hasOwn(input, key) && input[key] !== undefined) changes[key] = addressText(input[key]);
  }
  const hasDetails = Object.hasOwn(input, 'addressDetails') && input.addressDetails !== undefined;
  if (!Object.keys(changes).length && !hasDetails) return {};
  const details = hasDetails ? normalizeAddress(input.addressDetails) : existing.addressDetails;
  if (details && !Object.keys(changes).length) Object.assign(changes, postalAddressData(details));
  const fields = { ...postalAddressData(existing), ...changes };
  const matches = details && postalAddressFields.every((key) => (details[key] || '') === fields[key]);
  return { ...changes, addressDetails: normalizeAddress(matches ? { ...fields, label: details.label, location: details.location } : fields) };
}
