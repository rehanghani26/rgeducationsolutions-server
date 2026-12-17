// 1. Node.js built-in modules
import { randomBytes } from "crypto";
import path from "path";

// 2. External packages
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

/**
 * @file s3.js
 * @description AWS S3 client configuration and helpers for private-bucket uploads and presigned URL access.
 *
 * All S3 objects live in a PRIVATE bucket.
 * - Uploads   : PutObjectCommand (server-side, IAM credentials)
 * - Downloads : presigned GetObjectCommand URL (time-limited, no public access)
 *
 * Backward-compatibility: Cloudinary URLs and local /uploads/ paths stored in existing
 * records are passed through unchanged.
 */

// ─── Validation ───────────────────────────────────────────────────────────────

const validateEnv = () => {
  const required = [
    "AWS_REGION",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_S3_BUCKET_NAME",
  ];
  const missing = required.filter((k) => !process.env[k]);
  if (missing.length) {
    throw new Error(`AWS S3 configuration missing: ${missing.join(", ")}`);
  }
};

// ─── S3 Client (lazy-initialised so the server still boots without AWS vars) ──

let _s3Client = null;
const getS3Client = () => {
  if (!_s3Client) {
    validateEnv();
    _s3Client = new S3Client({
      region: process.env.AWS_REGION,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
      },
    });
  }
  return _s3Client;
};

// ─── Type Helpers ─────────────────────────────────────────────────────────────

/**
 * Returns true when the value looks like an S3 object key.
 *
 * @param {any} value
 * @returns {boolean}
 */
export const isS3Key = (value) =>
  typeof value === "string" &&
  /^(?:school-erp|company\/logos)\/[A-Za-z0-9_./%-]+$/.test(value) &&
  !value.split("/").some((part) => part === ".." || part === ".");

export function getStoredFileId(value) {
  if (isS3Key(value)) return value;
  if (typeof value !== "string") return "";
  try {
    const url = new URL(value);
    if (/\/api(?:\/v1)?\/portal\/media$/.test(url.pathname)) {
      const id = url.searchParams.get("id");
      return isS3Key(id) ? id : "";
    }
    const bucket = process.env.AWS_S3_BUCKET_NAME;
    if (!bucket || !url.hostname.endsWith("amazonaws.com")) return "";
    let key = decodeURIComponent(url.pathname.slice(1));
    if (url.hostname.startsWith(bucket + ".s3")) return isS3Key(key) ? key : "";
    if (url.hostname.startsWith("s3") && key.startsWith(bucket + "/")) {
      key = key.slice(bucket.length + 1);
      return isS3Key(key) ? key : "";
    }
  } catch { /* Existing non-S3 references are handled by their callers. */ }
  return "";
}

export const storedFileValue = (value, id) =>
  getStoredFileId(id) || getStoredFileId(value) || value || "";

export function validateManagedReference(req, value, folders, previous = []) {
  const id = getStoredFileId(value);
  if (!id) return;
  const school = encodeURIComponent(String(req.schoolId || req.user?.schoolId || "").toUpperCase());
  const allowedFolders = Array.isArray(folders) ? folders : [folders];
  const isScoped = allowedFolders.some((folder) => id.startsWith(folder + "/tenant/" + school + "/"));
  const wasStored = previous.some((reference) => getStoredFileId(reference) === id);
  if (!isScoped && !wasStored) {
    const error = new Error("Invalid file reference for this school.");
    error.statusCode = 400;
    throw error;
  }
}

function detectedMimeType(buffer) {
  const magic = buffer.subarray(0, 12).toString("hex");
  if (magic.startsWith("ffd8ff")) return "image/jpeg";
  if (magic.startsWith("89504e470d0a1a0a")) return "image/png";
  if (magic.startsWith("52494646") && magic.endsWith("57454250")) return "image/webp";
  if (magic.startsWith("255044462d")) return "application/pdf";
  return "";
}

export async function uploadManagedFile(req, folder, file, contentType = file.mimetype) {
  const school = String(req.schoolId || req.user?.schoolId || "").toUpperCase();
  const owner = String(req.user?.id || req.user?._id || req.user?.userId || "");
  if (!school || !owner) throw new Error("File upload requires an authenticated school account");
  const expected = contentType === "image/jpg" ? "image/jpeg" : contentType;
  const detected = detectedMimeType(file.buffer);
  if (["image/jpeg", "image/png", "image/webp", "application/pdf"].includes(expected) && expected !== detected) {
    const error = new Error("The file contents do not match the selected file type.");
    error.statusCode = 400;
    throw error;
  }
  contentType = detected || expected || "application/octet-stream";
  const id = generateS3Key(folder + "/tenant/" + encodeURIComponent(school) + "/" + encodeURIComponent(owner), file.originalname);
  await uploadToS3({
    buffer: file.buffer, key: id, contentType,
    originalName: file.originalname,
  });
  return { id, originalName: file.originalname, mimeType: contentType, size: file.size };
}

export async function getFileObject(id) {
  return getS3Client().send(new GetObjectCommand({
    Bucket: process.env.AWS_S3_BUCKET_NAME,
    Key: id,
  }));
}

// ─── Core Functions ───────────────────────────────────────────────────────────

/**
 * Generate a unique, collision-resistant S3 object key.
 *
 * @param {string} folder - Destination key prefix (e.g. 'school-erp/students/photos')
 * @param {string} [originalName=''] - Original file name for extension preservation
 * @returns {string} Unique key
 */
export const generateS3Key = (folder, originalName = "") => {
  const extension = path.extname(originalName).toLowerCase();
  const ext = /^\.[a-z0-9]{1,12}$/.test(extension) ? extension : "";
  const uniqueHex = randomBytes(8).toString("hex");
  return `${folder}/${Date.now()}-${uniqueHex}${ext}`;
};

/**
 * Upload a Buffer to the private S3 bucket.
 *
 * @param {Object} opts
 * @param {Buffer} opts.buffer - File data buffer
 * @param {string} opts.key - Destination S3 key
 * @param {string} opts.contentType - MIME type
 * @param {string} [opts.contentDisposition] - Content disposition header
 * @returns {Promise<string>} Uploaded S3 key
 */
export const uploadToS3 = async ({
  buffer,
  key,
  contentType,
  contentDisposition,
  originalName,
}) => {
  const client = getS3Client();
  const command = new PutObjectCommand({
    Bucket: process.env.AWS_S3_BUCKET_NAME,
    Key: key,
    Body: buffer,
    ContentType: contentType,
    ...(originalName ? { Metadata: { originalname: encodeURIComponent(originalName) } } : {}),
    ...(contentDisposition ? { ContentDisposition: contentDisposition } : {}),
  });
  await client.send(command);
  return key;
};

/**
 * Generate a presigned GET URL for a private S3 object.
 *
 * @param {string} key - S3 object key
 * @param {number} [expiresIn=3600] - Presigned URL validity in seconds
 * @returns {Promise<string>} Presigned URL
 */
export const getPresignedUrl = async (key, expiresIn = 3600) => {
  if (!key) throw new Error("S3 key is required to generate a presigned URL");
  const client = getS3Client();
  const command = new GetObjectCommand({
    Bucket: process.env.AWS_S3_BUCKET_NAME,
    Key: key,
  });
  return getSignedUrl(client, command, { expiresIn });
};

/**
 * Normalize managed file references for API responses.
 * Legacy external URLs and local upload paths remain readable.
 *
 * @param {string} value - Stored URL or S3 key
 * @returns {Promise<string>}
 */
export const resolveFileUrl = async (value) => {
  if (!value) return "";
  return getStoredFileId(value) || value; // Cloudinary URL, /uploads/ path — pass through unchanged
};

/**
 * Best-effort batch deletion of private S3 objects.
 * Skips silently when AWS S3 environment variables are not configured.
 *
 * @param {string[]} keys
 * @returns {Promise<{ deletedCount: number, attemptedCount: number }>}
 */
export const deleteS3Objects = async (keys = []) => {
  const uniqueKeys = [...new Set((keys || []).filter((k) => isS3Key(k)))];
  if (!uniqueKeys.length) return { deletedCount: 0, attemptedCount: 0 };
  if (
    !process.env.AWS_REGION ||
    !process.env.AWS_ACCESS_KEY_ID ||
    !process.env.AWS_SECRET_ACCESS_KEY ||
    !process.env.AWS_S3_BUCKET_NAME
  ) {
    return { deletedCount: 0, attemptedCount: uniqueKeys.length };
  }
  const client = getS3Client();
  let deletedCount = 0;
  for (let i = 0; i < uniqueKeys.length; i += 1000) {
    const chunk = uniqueKeys.slice(i, i + 1000);
    const response = await client.send(
      new DeleteObjectsCommand({
        Bucket: process.env.AWS_S3_BUCKET_NAME,
        Delete: {
          Objects: chunk.map((Key) => ({ Key })),
          Quiet: true,
        },
      })
    );
    const errorCount = response?.Errors?.length || 0;
    deletedCount += Math.max(0, chunk.length - errorCount);
  }
  return { deletedCount, attemptedCount: uniqueKeys.length };
};
