/**
 * Normalize existing S3 URLs and migrate legacy DB-hosted media.
 * Dry run by default. Run with --apply after reviewing the counts.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { createHash } from 'node:crypto';
import { getStoredFileId, uploadToS3 } from '../config/s3.js';

const apply = process.argv.includes('--apply');
const schoolArgument = process.argv.find((argument) => argument.startsWith('--school='));
const schoolId = schoolArgument?.slice('--school='.length).trim().toUpperCase();
const filter = schoolId ? { schoolId } : {};
const totals = {};

function normalizeReference(record, field, reference, legacyField) {
  const existing = record[reference] || {};
  const id = getStoredFileId(existing.id) || getStoredFileId(existing[legacyField]) || getStoredFileId(record[field]);
  if (!id) return {};
  return { [field]: id, [reference]: { ...existing, id, [legacyField]: id } };
}

function normalizeAttachment(file) {
  if (!file) return file;
  const id = getStoredFileId(file.id) || getStoredFileId(file.key) || getStoredFileId(file.url);
  return id ? { ...file, id, key: id, url: '', originalName: file.originalName || file.filename || '' } : file;
}

function normalizeValues(record, fields) {
  return Object.fromEntries(fields.flatMap((field) => {
    const id = getStoredFileId(record[field]);
    return id ? [[field, id]] : [];
  }));
}

async function migrateLegacyFile(record, folder, buffer, originalName, contentType) {
  const school = encodeURIComponent(String(record.schoolId || '').toUpperCase());
  if (!school) throw new Error('A legacy file is missing its school identifier.');
  const hash = createHash('sha256').update(buffer).digest('hex');
  const ext = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf' }[contentType] || '';
  const id = `${folder}/tenant/${school}/migration/${record._id}-${hash}${ext}`;
  if (apply) await uploadToS3({ key: id, buffer, originalName, contentType });
  return id;
}

const migrations = {
  students: async (record) => ({
    ...normalizeReference(record, 'photo', 'imagesRef', 'img'),
    ...normalizeReference(record, 'aadhaarDocument', 'AdharRef', 'pdf'),
    ...(Array.isArray(record.documents) ? { documents: record.documents.map((item) => {
      const id = getStoredFileId(item.id) || getStoredFileId(item.url);
      return id ? { ...item, id, url: '' } : item;
    }) } : {}),
  }),
  users: async (record) => {
    const values = normalizeReference(record, 'avatar', 'imagesRef', 'img');
    const id = values.avatar || getStoredFileId(record.photo);
    return id ? { ...values, avatar: id, photo: id, imagesRef: { ...record.imagesRef, id, img: id } } : {};
  },
  settings: async (record) => {
    const logo = getStoredFileId(record.schoolLogoPublicId) || getStoredFileId(record.schoolLogo) || getStoredFileId(record.companyLogo);
    const banner = getStoredFileId(record.schoolBannerPublicId) || getStoredFileId(record.schoolBanner);
    return {
      ...(logo ? { schoolLogo: logo, companyLogo: logo, schoolLogoPublicId: logo } : {}),
      ...(banner ? { schoolBanner: banner, schoolBannerPublicId: banner } : {}),
      ...(record.portalSettings ? { portalSettings: { ...record.portalSettings,
        ...normalizeValues(record.portalSettings, ['heroImage', 'principalImage', 'directorImage']),
        ...(Array.isArray(record.portalSettings.galleryItems) ? { galleryItems: record.portalSettings.galleryItems.map((item) => ({ ...item, ...normalizeValues(item, ['img']) })) } : {}),
      } } : {}),
    };
  },
  schools: async (record) => normalizeValues(record, ['schoolLogo']),
  inventories: async (record) => ({
    ...normalizeValues(record, ['imageUrl']),
    ...(record.invoiceAttachment ? { invoiceAttachment: normalizeAttachment(record.invoiceAttachment) } : {}),
    ...(Array.isArray(record.additionalAttachments) ? { additionalAttachments: record.additionalAttachments.map(normalizeAttachment) } : {}),
    ...(Array.isArray(record.items) ? { items: record.items.map((item) => ({ ...item, ...normalizeValues(item, ['imageUrl']) })) } : {}),
  }),
  inventorypurchases: async (record) => normalizeValues(record, ['invoiceAttachmentUrl']),
  issuedcertificates: async (record) => {
    const id = getStoredFileId(record.additionalSnapshot?.photo);
    return id ? { additionalSnapshot: { ...record.additionalSnapshot, photo: id } } : {};
  },
  teachers: async (record) => {
    const changes = {};
    for (const [field, kind] of [['photoFile', 'photo'], ['aadhaarFile', 'aadhaar']]) {
      const file = record[field];
      if (!file?.data || file.id) continue;
      const originalName = file.originalName || file.name || kind;
      const id = await migrateLegacyFile(record, 'school-erp/teachers/' + kind, Buffer.from(file.data, 'base64'), originalName, file.mimeType);
      changes[field] = { id, originalName, name: originalName, mimeType: file.mimeType };
    }
    return changes;
  },
  transportvehicles: async (record) => {
    const match = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(record.photo || '');
    if (!match) return normalizeValues(record, ['photo']);
    const originalName = record.photoName || 'vehicle.' + match[1].split('/')[1];
    const id = await migrateLegacyFile(record, 'school-erp/transport', Buffer.from(match[2], 'base64'), originalName, match[1]);
    return { photo: id, photoName: originalName };
  },
};

const uri = process.env.MONGODB_URI?.trim();
if (!uri) throw new Error('MONGODB_URI is required to run this migration.');

try {
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10_000 });
  for (const [name, migrate] of Object.entries(migrations)) {
    const collection = mongoose.connection.db.collection(name);
    let count = 0;
    for await (const record of collection.find(filter)) {
      const candidate = await migrate(record);
      const changes = Object.fromEntries(Object.entries(candidate).filter(([field, value]) =>
        JSON.stringify(value) !== JSON.stringify(record[field])));
      if (!Object.keys(changes).length) continue;
      if (apply) {
        // Compare the old values so a concurrent profile update is never overwritten.
        const expected = Object.fromEntries(Object.keys(changes).map((field) => [field, Object.hasOwn(record, field) ? record[field] : { $exists: false }]));
        const result = await collection.updateOne({ _id: record._id, ...expected }, { $set: changes });
        count += result.modifiedCount;
      } else count++;
    }
    totals[name] = count;
  }
  console.log(JSON.stringify({ mode: apply ? 'applied' : 'dry-run', schoolId: schoolId || 'all', records: totals }, null, 2));
} finally {
  await mongoose.disconnect();
}
