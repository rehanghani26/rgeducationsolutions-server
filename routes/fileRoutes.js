import { portalImageReferences } from '../services/portalFileService.js';
﻿import express from 'express';
import { pipeline } from 'node:stream/promises';
import { getFileObject, getStoredFileId, isS3Key } from '../config/s3.js';
import { protect } from '../middleware/auth.js';
import { loadRoleAccess } from '../middleware/rbac.js';
import { allowsRoleAccess } from '../services/roleAccessService.js';
import { getSchool, readProcurement } from '../services/procurementStore.js';
import { checkFallback } from '../config/db.js';
import { FallbackDb } from '../services/dbFallback.js';
import Setting from '../models/Setting.js';
import { escapeRegex } from '../utils/commonUtil.js';
import { sendNotFound } from '../utils/responseUtil.js';

const router = express.Router();
const recordId = (record) => String(record?._id || record?.id || '');
const containsFile = (value, id) => getStoredFileId(value) === id;
const matchesRef = (ref, id) => containsFile(ref?.id || ref?.key, id) ||
  containsFile(ref?.img || ref?.pdf || ref?.url, id);

async function canReadFile(req, id) {
  const school = getSchool(req);
  const userId = recordId(req.user) || String(req.user.userId || '');
  const isOwnProfile = (record) => recordId(record) === String(req.user.profileId || userId) ||
    String(record.user || '') === userId;
  const scope = id.match(/\/tenant\/([^/]+)\/([^/]+)\//);
  if (scope && scope[1] !== encodeURIComponent(school)) return false;
  const isUploader = scope?.[2] === encodeURIComponent(userId);
  const can = (module, action) => !req.roleAccess?.platformDisabledModules?.includes(module) &&
    allowsRoleAccess(req.roleAccess, module, action);
  const store = readProcurement(req);
  const starts = (folder) => id.startsWith(folder + '/');
  const find = async (collection, fields, predicate) => {
    if (checkFallback()) return (await store.find(collection)).find(predicate);
    // The equality branch covers durable IDs. The URL match handles old signed links.
    const legacyUrl = new RegExp('/' + escapeRegex(id) + '(?:\\?|$)');
    const query = { $or: fields.flatMap((field) => [{ [field]: id }, { [field]: legacyUrl }]) };
    return (await store.find(collection, query)).find(predicate);
  };

  if (starts('school-erp/students/photos') || starts('school-erp/students/aadhaar') || starts('school-erp/students/documents')) {
    const isPhoto = starts('school-erp/students/photos');
    const isDocument = starts('school-erp/students/documents');
    const canRead = isPhoto ? can('students') : can('students', 'VIEW_STUDENT_FILES');
    if (scope && (canRead || (isUploader && (can('students', 'UPLOAD_STUDENT_FILE') ||
      (isPhoto && can('profile', 'UPDATE_PROFILE_AVATAR')))))) return true;
    const studentFields = isPhoto ? ['imagesRef.id', 'imagesRef.img', 'photo'] : isDocument
      ? ['documents.id', 'documents.url'] : ['AdharRef.id', 'AdharRef.pdf', 'aadhaarDocument'];
    const student = await find('students', studentFields, (item) => isPhoto
      ? matchesRef(item.imagesRef, id) || containsFile(item.photo, id)
      : isDocument ? (item.documents || []).some((document) => matchesRef(document, id))
      : matchesRef(item.AdharRef, id) || containsFile(item.aadhaarDocument, id));
    return Boolean(student && (canRead || isOwnProfile(student)));
  }
  if (starts('school-erp/avatars')) {
    if (isUploader && can('profile', 'UPDATE_PROFILE_AVATAR')) return true;
    return Boolean(await find('users', ['imagesRef.id', 'imagesRef.img', 'avatar', 'photo'], (item) => matchesRef(item.imagesRef, id) ||
      containsFile(item.avatar, id) || containsFile(item.photo, id)));
  }
  if (starts('school-erp/teachers')) {
    if (isUploader && (can('teachers', 'ADD_TEACHER') || can('teachers', 'EDIT_TEACHER'))) return true;
    // Existing teacher files are served by the record-authorized teacher file route.
    return false;
  }
  if (starts('school-erp/inventory')) {
    if (!can('inventory')) return false;
    if (scope) return true;
    return Boolean(await find('inventory', ['imageUrl', 'invoiceAttachment.id', 'invoiceAttachment.key', 'invoiceAttachment.url', 'additionalAttachments.id', 'additionalAttachments.key', 'additionalAttachments.url'], (item) => containsFile(item.imageUrl, id) ||
      matchesRef(item.invoiceAttachment, id) || (item.additionalAttachments || []).some((file) => matchesRef(file, id))) ||
      await find('inventoryPurchases', ['invoiceAttachmentUrl'], (item) => containsFile(item.invoiceAttachmentUrl, id)));
  }
  if (starts('school-erp/company-profile') || starts('company/logos')) {
    if (scope && isUploader && (can('settings', 'UPLOAD_PROFILE_IMAGE') || (starts('company/logos') && can('settings', 'UPLOAD_COMPANY_LOGO')) || (starts('school-erp/company-profile/portal') && can('portal', 'UPDATE_PORTAL')))) return true;
    const fallbackSettings = checkFallback() ? FallbackDb.getSettings() : null;
    const settings = checkFallback() ? (scope || String(fallbackSettings?.schoolId || 'IQRA_P01001').toUpperCase() === school ? fallbackSettings : null) : await Setting.findOne({ schoolId: school }).lean();
    return [settings?.schoolLogo, settings?.schoolLogoPublicId, settings?.companyLogo,
      settings?.schoolBanner, settings?.schoolBannerPublicId, req.tenant?.schoolLogo, ...portalImageReferences(settings?.portalSettings)].some((value) => containsFile(value, id));
  }
  if (starts('school-erp/transport')) {
    return Boolean(can('transport') && (scope || await find('transportVehicles', ['photo'], (item) => containsFile(item.photo, id))));
  }
  return false;
}

router.get('/', protect, loadRoleAccess, async (req, res, next) => {
  const id = req.query.id;
  if (!isS3Key(id)) return sendNotFound(res, 'File not found');
  try {
    if (!await canReadFile(req, id)) return sendNotFound(res, 'File not found');
    const file = await getFileObject(id);
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.type(file.ContentType || 'application/octet-stream');
    if (file.Metadata?.originalname) res.set('Content-Disposition', `inline; filename*=UTF-8''${file.Metadata.originalname.replace(/'/g, '%27')}`);
    if (file.ContentLength != null) res.set('Content-Length', String(file.ContentLength));
    await pipeline(file.Body, res);
  } catch (error) {
    if (res.headersSent) return res.destroy(error);
    if (error.name === 'NoSuchKey' || error.$metadata?.httpStatusCode === 404) return sendNotFound(res, 'File not found');
    return next(error);
  }
});

export default router;
