import { getStoredFileId, storedFileValue, validateManagedReference } from '../config/s3.js';

export function portalImageReferences(portal = {}) {
  portal ||= {};
  return [portal.heroImage, portal.principalImage, portal.directorImage,
    ...(Array.isArray(portal.galleryItems) ? portal.galleryItems : []).map((item) => item?.img)];
}

export function normalizePortalFiles(req, portal, previous = {}) {
  const next = { ...portal };
  const previousFiles = portalImageReferences(previous);
  const normalize = (value) => {
    const reference = storedFileValue(value);
    validateManagedReference(req, reference, 'school-erp/company-profile/portal', previousFiles);
    return reference;
  };
  for (const field of ['heroImage', 'principalImage', 'directorImage']) {
    if (Object.hasOwn(portal, field)) next[field] = normalize(portal[field]);
  }
  if (Array.isArray(portal.galleryItems)) {
    next.galleryItems = portal.galleryItems.map((item) => ({ ...item, img: normalize(item.img) }));
  }
  delete next.schoolLogo;
  return next;
}

export function publicPortalFiles(portal, origin, schoolId) {
  const toUrl = (value) => {
    const id = getStoredFileId(value);
    if (!id) return value;
    const query = new URLSearchParams({ id, ...(schoolId ? { schoolId } : {}) });
    return origin.replace(/\/$/, '') + '/api/v1/portal/media?' + query;
  };
  return {
    ...portal,
    schoolLogo: toUrl(portal.schoolLogo),
    heroImage: toUrl(portal.heroImage),
    principalImage: toUrl(portal.principalImage),
    directorImage: toUrl(portal.directorImage),
    galleryItems: (portal.galleryItems || []).map((item) => ({ ...item, img: toUrl(item.img) })),
  };
}
