import mongoose from 'mongoose';
import { checkFallback } from '../config/db.js';
import { invalidateSchoolsCache } from '../middleware/tenant.js';
import School from '../models/School.js';
import Setting from '../models/Setting.js';
import { FallbackDb } from './dbFallback.js';
import { formatPostalAddress, postalAddressData, postalAddressFields, projectPostalAddress } from '../utils/address.js';
import tenantContext from '../utils/tenantContext.js';

export function schoolAddress(settings) {
  const fields = postalAddressData(settings);
  const details = settings?.addressDetails;
  const matches = details && postalAddressFields.every((key) => details[key] === fields[key]);
  return {
    ...fields,
    label: matches ? details.label : formatPostalAddress(fields),
    location: matches ? details.location : null,
  };
}

const schoolSyncFields = [
  'schoolName', 'schoolCode', 'contactEmail', 'schoolPhone', 'alternatePhone',
  'schoolLogo', 'schoolMotto', 'board', 'affiliationNumber',
];

export async function saveSchoolSettings(req, data) {
  const changesAddress = [...postalAddressFields, 'addressDetails'].some((key) => Object.hasOwn(data, key));
  if (checkFallback()) {
    const current = FallbackDb.getSettings();
    return FallbackDb.updateSettings({ ...data, ...projectPostalAddress(data, current) });
  }

  const schoolId = tenantContext.getSchoolId() || req.schoolId || req.user?.schoolId;
  if (!schoolId) throw Object.assign(new Error('School context is required.'), { statusCode: 400 });
  const filter = { schoolId };
  const save = async (session) => {
    const current = changesAddress ? await Setting.findOne(filter).session(session).lean() : null;
    const school = changesAddress ? await School.findOne({ schoolId }).session(session).lean() : null;
    const existing = current?.schoolName ? current : {
      ...school?.address,
      addressDetails: school?.address?.label ? school.address : null,
    };
    const changes = {
      ...(changesAddress && !current?.schoolName ? postalAddressData(existing) : {}),
      ...data,
      ...projectPostalAddress(data, existing),
    };
    const config = await Setting.findOneAndUpdate(filter, { $set: changes }, {
      new: true, upsert: true, session,
    }).select('-portalSettings -defaultDocumentTemplates');
    const masterChanges = Object.fromEntries(
      schoolSyncFields
        .filter((key) => changes[key] || (key === 'schoolLogo' && Object.hasOwn(data, 'schoolLogo') && changes[key] === ''))
        .map((key) => [key, changes[key]])
    );
    if (school) masterChanges.address = schoolAddress({ ...existing, ...changes });
    if (schoolId && Object.keys(masterChanges).length) {
      await School.updateOne({ schoolId }, { $set: masterChanges }, { session });
    }
    return config;
  };
  const config = changesAddress ? await mongoose.connection.transaction(save) : await save(null);
  if (schoolId) invalidateSchoolsCache();
  return config;
}
