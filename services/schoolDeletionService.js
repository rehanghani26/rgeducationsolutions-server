import mongoose from 'mongoose';
import { deleteS3Objects, getStoredFileId } from '../config/s3.js';
import School from '../models/School.js';
import { purgeSchoolUsageBuffer } from './platformUsageService.js';
import { closeSchoolSseConnections } from './sseHub.js';
import { logActivity } from '../utils/activityLogger.js';

export const GLOBAL_COLLECTIONS = new Set([
  'schools',
  'rges_admins',
  'rgesadmins',
  'rgesadmin',
  'platformadmins',
  'common_products',
  'commonproducts',
  'common_categories',
  'commoncategories',
  'commoncategorys',
  'subscriptions',
  'platformsettings',
  'units',
  'productbrands',
]);

const ASSET_BEARING_COLLECTIONS = [
  'schools',
  'settings',
  'students',
  'teachers',
  'users',
  'notices',
  'inventories',
  'inventorypurchases',
  'customdocumenttemplates',
  'expenses',
  'purchases',
  'homeworks',
  'libraries',
  'books',
  'hostels',
  'issuedcertificates',
];

const S3_KEY_PATTERN = /^(?:school-erp|company\/logos)\/[^\s]+$/;

export function buildSchoolIdVariants(school) {
  const candidates = [
    school?._id,
    school?.schoolId,
    typeof school?._id === 'string' ? school._id.toUpperCase() : '',
    typeof school?.schoolId === 'string' ? school.schoolId.toUpperCase() : '',
  ];
  return [...new Set(candidates.map((value) => String(value || '').trim()).filter(Boolean))];
}

export function matchesDeleteConfirmation(school, confirmation) {
  const given = typeof confirmation === 'string' ? confirmation.trim().toLowerCase() : '';
  if (!given || !school) return false;
  const accepted = [school.schoolCode, school.schoolName]
    .map((value) => String(value || '').trim().toLowerCase())
    .filter(Boolean);
  return accepted.includes(given);
}

export function extractS3KeysFromDoc(node, outSet = new Set(), depth = 0, seen = new Set()) {
  if (depth > 6 || node == null) return outSet;
  if (typeof node === 'string') {
    const trimmed = node.trim();
    const id = getStoredFileId(trimmed);
    if (id) outSet.add(id);
    else if (S3_KEY_PATTERN.test(trimmed)) outSet.add(trimmed);
    return outSet;
  }
  if (typeof node !== 'object' || node instanceof Date || node instanceof RegExp) return outSet;
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(node)) return outSet;
  if (seen.has(node)) return outSet;
  seen.add(node);

  if (Array.isArray(node)) {
    for (const item of node) {
      extractS3KeysFromDoc(item, outSet, depth + 1, seen);
    }
    return outSet;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === '_id' || key === '__v') continue;
    extractS3KeysFromDoc(value, outSet, depth + 1, seen);
  }
  return outSet;
}

async function listTenantCollections(db) {
  const listed = await db.listCollections({}, { nameOnly: true }).toArray();
  return listed
    .map((entry) => entry.name)
    .filter((name) => name && !name.startsWith('system.') && !GLOBAL_COLLECTIONS.has(name.toLowerCase()));
}

function tenantFilter(collectionName, school, idVariants) {
  if (collectionName.toLowerCase() === 'auditlogs') {
    return {
      $or: [
        { schoolId: { $in: idVariants } },
        { module: 'platform-school-access', recordId: String(school._id) },
      ],
    };
  }
  return { schoolId: { $in: idVariants } };
}

export async function getSchoolDeletionPreview(school) {
  const db = mongoose.connection.db;
  const idVariants = buildSchoolIdVariants(school);
  const collectionNames = await listTenantCollections(db);

  const counts = await Promise.all(
    collectionNames.map(async (name) => {
      const count = await db.collection(name).countDocuments(tenantFilter(name, school, idVariants));
      return { collection: name, count };
    })
  );

  const nonEmpty = counts.filter((entry) => entry.count > 0).sort((a, b) => b.count - a.count);
  const totalRecords = nonEmpty.reduce((sum, entry) => sum + entry.count, 0);
  const byName = new Map(nonEmpty.map((entry) => [entry.collection.toLowerCase(), entry.count]));

  return {
    schoolId: school.schoolId || school._id,
    schoolCode: school.schoolCode,
    schoolName: school.schoolName,
    totalRecords,
    collectionsAffected: nonEmpty.length,
    highlights: {
      students: byName.get('students') || 0,
      teachers: byName.get('teachers') || 0,
      users: byName.get('users') || 0,
      sessions: byName.get('academicsessions') || 0,
      auditLogs: byName.get('auditlogs') || 0,
      usageLogs: byName.get('platformusage') || 0,
    },
    collections: nonEmpty,
  };
}

export async function deleteCompleteSchool({ school, reason, actor, ipAddress }) {
  const db = mongoose.connection.db;
  const idVariants = buildSchoolIdVariants(school);
  const schoolIdStr = String(school.schoolId || school._id);

  // Lock access immediately before purging records so in-flight tenant requests stop.
  await School.updateOne(
    { _id: school._id },
    { $set: { status: 'suspended', holdReason: 'Permanent school deletion in progress' } }
  );

  purgeSchoolUsageBuffer(idVariants);
  closeSchoolSseConnections(idVariants);

  // Best-effort S3 asset collection prior to deleting database records.
  const collectedS3Keys = new Set();
  const existingNames = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  for (const name of ASSET_BEARING_COLLECTIONS) {
    if (!existingNames.has(name)) continue;
    const filter = name === 'schools'
      ? { $or: [{ _id: school._id }, { schoolId: { $in: idVariants } }] }
      : { schoolId: { $in: idVariants } };
    const cursor = db.collection(name).find(filter).batchSize(200);
    for await (const doc of cursor) {
      extractS3KeysFromDoc(doc, collectedS3Keys);
    }
  }

  let s3ObjectsDeleted = 0;
  try {
    const s3Res = await deleteS3Objects([...collectedS3Keys]);
    s3ObjectsDeleted = s3Res.deletedCount;
  } catch (error) {
    console.warn('S3 cleanup skipped/partial during school deletion:', error.message);
  }

  const tenantCollections = await listTenantCollections(db);
  const collectionsDeleted = [];
  let totalDeletedRecords = 0;

  for (const name of tenantCollections) {
    const filter = tenantFilter(name, school, idVariants);
    const result = await db.collection(name).deleteMany(filter);
    const deletedCount = result?.deletedCount || 0;
    if (deletedCount > 0) {
      totalDeletedRecords += deletedCount;
      collectionsDeleted.push({ collection: name, deletedCount });
    }
  }

  // Delete buffered telemetry again in case any in-flight flush landed mid-purge.
  purgeSchoolUsageBuffer(idVariants);
  if (existingNames.has('platformusage')) {
    const extraUsage = await db.collection('platformusage').deleteMany({ schoolId: { $in: idVariants } });
    if (extraUsage?.deletedCount) {
      totalDeletedRecords += extraUsage.deletedCount;
    }
  }

  const schoolResult = await db.collection('schools').deleteOne({
    $or: [{ _id: school._id }, { schoolId: { $in: idVariants } }],
  });
  totalDeletedRecords += schoolResult?.deletedCount || 0;

  await logActivity({
    schoolId: 'GLOBAL',
    userId: actor?._id || null,
    action: 'DELETE',
    module: 'platform-schools',
    ipAddress,
    details: `Permanently deleted school ${school.schoolName} (${school.schoolCode}) and ${totalDeletedRecords} records`,
    metadata: {
      reason,
      deletedSchoolId: schoolIdStr,
      deletedSchoolCode: school.schoolCode,
      deletedSchoolName: school.schoolName,
      totalDeletedRecords,
      collectionsDeleted,
      s3ObjectsDeleted,
    },
  });

  return {
    deletedSchoolId: schoolIdStr,
    deletedSchoolCode: school.schoolCode,
    deletedSchoolName: school.schoolName,
    totalDeletedRecords,
    collectionsDeleted,
    s3ObjectsDeleted,
  };
}
