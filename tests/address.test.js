import assert from 'node:assert/strict';
import { test } from 'node:test';
import Hostel from '../models/Hostel.js';
import School from '../models/School.js';
import Setting from '../models/Setting.js';
import Student from '../models/Student.js';
import Teacher from '../models/Teacher.js';
import User from '../models/User.js';
import Vendor from '../models/Vendor.js';
import { TransportRoute } from '../models/TransportFleet.js';
import { resolveAddress, reverseAddress, suggestAddresses } from '../services/addressLookup.js';
import { normalizeAddress, normalizePortalAddress, postedAddress, postalAddressData, projectPostalAddress } from '../utils/address.js';
import { routePoints } from '../utils/transportSchedule.js';

const location = { lng: 84.92, lat: 26.65 };
const selection = {
  label: '12, Church Road, Motihari', addressLine1: '12, Church Road', addressLine2: 'Second floor',
  city: 'Motihari', state: 'Bihar', country: 'India', postalCode: '845401', location,
};

test('accepts structured addresses and legacy values, including explicit clears', () => {
  assert.deepEqual(postedAddress({ address: selection }), { address: selection.label, addressDetails: selection });
  assert.deepEqual(postedAddress({ address: '  Old address  ' }), {
    address: 'Old address', addressDetails: normalizeAddress('Old address'),
  });
  assert.deepEqual(postedAddress({ address: '', addressDetails: selection }), { address: '', addressDetails: null });
  assert.deepEqual(postedAddress({ name: 'Student' }), {});
  assert.throws(() => normalizeAddress({ ...selection, location: { ...location, lat: 91 } }), { statusCode: 400 });
  assert.throws(() => normalizeAddress(100), { statusCode: 400 });
  assert.throws(() => normalizeAddress('a'.repeat(501)), { statusCode: 400 });
});

test('postal edits preserve other fields, and changing the address removes the old pin', () => {
  const current = { ...postalAddressData(selection), addressDetails: selection };
  assert.deepEqual(projectPostalAddress({ city: 'Motihari' }, current), { city: 'Motihari', addressDetails: selection });
  const patch = projectPostalAddress({ addressLine2: '', postalCode: ' 845402 ' }, current);
  assert.equal(patch.addressDetails.city, 'Motihari');
  assert.equal(patch.addressDetails.addressLine2, '');
  assert.equal(patch.addressDetails.postalCode, '845402');
  assert.equal(patch.addressDetails.location, null);
  assert.deepEqual(projectPostalAddress({ addressDetails: selection }), current);
  assert.deepEqual(projectPostalAddress({ schoolName: 'School' }, current), {});
});

test('Mongoose retains address details in every updated document shape', () => {
  const values = postedAddress({ address: selection });
  for (const Model of [Student, Teacher, User, Vendor, Hostel, Setting]) {
    assert.deepEqual(new Model(values).toObject().addressDetails, selection, Model.modelName);
  }
  const guardian = new Student(postedAddress({ guardianAddress: selection }, 'guardianAddress')).toObject();
  assert.deepEqual(guardian.guardianAddressDetails, selection);

  const school = new School({ address: selection }).toObject();
  assert.deepEqual(school.address, selection);
  const portal = new Setting({ portalSettings: normalizePortalAddress({ contact: { address: selection } }) }).toObject();
  assert.deepEqual(portal.portalSettings.contact.addressDetails, selection);

  const points = routePoints([
    { id: 'start', label: selection.label, placeId: 'rges-address:pin:84.92,26.65', addressDetails: selection },
    { id: 'end', label: 'School', placeId: 'rges-address:School' },
  ]);
  const route = new TransportRoute({ points }).toObject();
  assert.deepEqual(route.points[0].addressDetails, selection);
});

test('super-admin address lookup resolves the selected place for storage', async (t) => {
  const previousKey = process.env.AWS_LOCATION_API_KEY;
  process.env.AWS_LOCATION_API_KEY = 'test-key';
  t.after(() => {
    if (previousKey === undefined) delete process.env.AWS_LOCATION_API_KEY;
    else process.env.AWS_LOCATION_API_KEY = previousKey;
  });

  t.mock.method(globalThis, 'fetch', async (url, request) => {
    if (url.pathname === '/v2/suggest') {
      assert.equal(JSON.parse(request.body).QueryText, 'Church Road');
      return Response.json({ ResultItems: [{ Place: { PlaceId: 'test-place', Address: { Label: selection.label } } }] });
    }
    if (url.pathname === '/v2/reverse-geocode') {
      assert.deepEqual(JSON.parse(request.body), { QueryPosition: [location.lng, location.lat], MaxResults: 1, IntendedUse: 'Storage' });
      return Response.json({ ResultItems: [{
        Address: { Label: selection.label, Locality: 'Motihari' },
        Position: [84.9, 26.6],
      }] });
    }
    assert.equal(url.pathname, '/v2/place/test-place');
    assert.equal(url.searchParams.get('intended-use'), 'Storage');
    return Response.json({
      Address: { Label: selection.label, AddressNumber: '12', Street: 'Church Road', Locality: 'Motihari' },
      Position: [location.lng, location.lat],
    });
  });
  assert.deepEqual(await suggestAddresses(' Church Road '), [{ id: 'test-place', label: selection.label }]);
  const resolved = await resolveAddress('test-place');
  assert.equal(resolved.label, selection.label);
  assert.equal(resolved.city, selection.city);
  assert.deepEqual(resolved.location, location);
  const reversed = await reverseAddress(location);
  assert.equal(reversed.label, selection.label);
  assert.deepEqual(reversed.location, location);
  await assert.rejects(reverseAddress({ ...location, lat: 91 }), { statusCode: 400 });
});
