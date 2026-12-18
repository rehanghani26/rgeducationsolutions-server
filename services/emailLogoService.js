import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getFileObject, getStoredFileId, isS3Key } from '../config/s3.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const uploadsRoot = path.resolve(__dirname, '..', 'uploads');

const LOGO_CACHE_TTL_MS = 5 * 60 * 1000;
const LOGO_CACHE_MAX = 50;
const logoBufferCache = new Map();

export const EMAIL_LOGO_CID = 'rges-school-logo@rges';

function mimeFromExtension(filePath = '') {
  const ext = path.extname(String(filePath)).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.svg') return 'image/svg+xml';
  return 'image/png';
}

function extensionFromMime(mime = 'image/png') {
  if (mime === 'image/jpeg') return '.jpg';
  if (mime === 'image/webp') return '.webp';
  if (mime === 'image/gif') return '.gif';
  if (mime === 'image/svg+xml') return '.svg';
  return '.png';
}

async function streamToBuffer(body) {
  if (!body) return null;
  if (Buffer.isBuffer(body)) return body;
  if (typeof body.transformToByteArray === 'function') {
    return Buffer.from(await body.transformToByteArray());
  }
  const chunks = [];
  for await (const chunk of body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function setCachedLogo(key, value) {
  if (logoBufferCache.size >= LOGO_CACHE_MAX) {
    const oldestKey = logoBufferCache.keys().next().value;
    logoBufferCache.delete(oldestKey);
  }
  logoBufferCache.set(key, { ...value, expiresAt: Date.now() + LOGO_CACHE_TTL_MS });
}

function getCachedLogo(key) {
  const hit = logoBufferCache.get(key);
  if (!hit) return null;
  if (hit.expiresAt < Date.now()) {
    logoBufferCache.delete(key);
    return null;
  }
  return hit;
}

async function readManagedLogoBuffer(reference) {
  const cached = getCachedLogo(reference);
  if (cached) return cached;

  const s3Key = getStoredFileId(reference);
  if (s3Key && isS3Key(s3Key)) {
    const obj = await getFileObject(s3Key);
    const buffer = await streamToBuffer(obj?.Body);
    if (!buffer?.length) return null;
    const contentType = obj?.ContentType || mimeFromExtension(s3Key);
    const entry = { buffer, contentType, filename: `school-logo${extensionFromMime(contentType)}` };
    setCachedLogo(reference, entry);
    return entry;
  }

  if (typeof reference === 'string' && reference.startsWith('/uploads/')) {
    const relative = reference.replace(/^\/uploads\/+/, '');
    const resolved = path.resolve(uploadsRoot, relative);
    if (!resolved.startsWith(uploadsRoot + path.sep)) return null;
    const buffer = await fs.readFile(resolved);
    if (!buffer?.length) return null;
    const contentType = mimeFromExtension(resolved);
    const entry = { buffer, contentType, filename: `school-logo${extensionFromMime(contentType)}` };
    setCachedLogo(reference, entry);
    return entry;
  }

  return null;
}

/**
 * Resolves a school logo reference into an email-safe image source (`data:` URI for preview,
 * `cid:` inline attachment or public `https://` URL for SMTP delivery).
 */
export async function resolveEmailLogo({ schoolLogo = '', forPreview = false } = {}) {
  const raw = String(schoolLogo || '').trim();
  if (!raw) return { src: '', attachment: null, hasLogo: false };

  // Inline data URL already provided
  const dataMatch = raw.match(/^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i);
  if (dataMatch) {
    const contentType = dataMatch[1].toLowerCase();
    if (forPreview) {
      return { src: raw, attachment: null, hasLogo: true };
    }
    if (contentType === 'image/svg+xml') {
      return { src: '', attachment: null, hasLogo: false };
    }
    const buffer = Buffer.from(dataMatch[2], 'base64');
    return {
      src: `cid:${EMAIL_LOGO_CID}`,
      attachment: {
        filename: `school-logo${extensionFromMime(contentType)}`,
        content: buffer,
        contentType,
        cid: EMAIL_LOGO_CID,
        contentDisposition: 'inline',
      },
      hasLogo: true,
    };
  }

  // Try S3 or local /uploads/
  try {
    const loaded = await readManagedLogoBuffer(raw);
    if (loaded?.buffer?.length) {
      if (forPreview) {
        return {
          src: `data:${loaded.contentType};base64,${loaded.buffer.toString('base64')}`,
          attachment: null,
          hasLogo: true,
        };
      }
      // Major webmail providers strip inline SVGs; fall back gracefully to monogram in SMTP
      if (loaded.contentType === 'image/svg+xml') {
        return { src: '', attachment: null, hasLogo: false };
      }
      return {
        src: `cid:${EMAIL_LOGO_CID}`,
        attachment: {
          filename: loaded.filename,
          content: loaded.buffer,
          contentType: loaded.contentType,
          cid: EMAIL_LOGO_CID,
          contentDisposition: 'inline',
        },
        hasLogo: true,
      };
    }
  } catch {
    // Graceful fallback if S3/local file cannot be read
  }

  // Public HTTPS/HTTP URL (non-private-S3)
  if (/^https?:\/\//i.test(raw) && !isS3Key(getStoredFileId(raw))) {
    return { src: raw, attachment: null, hasLogo: true };
  }

  return { src: '', attachment: null, hasLogo: false };
}
