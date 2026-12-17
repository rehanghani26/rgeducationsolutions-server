import { schoolAddress } from '../services/schoolSettingsService.js';
// 3. Configuration
import { checkFallback } from "../config/db.js";
import {
  uploadManagedFile,
  validateManagedReference,
  getStoredFileId,
  resolveFileUrl,
} from "../config/s3.js";

// 4. Models
import School from "../models/School.js";
import Setting from "../models/Setting.js";

// 6. Services
import { FallbackDb } from "../services/dbFallback.js";

// 7. Utilities
import {
  sendBadRequest,
  sendCreated,
  sendError,
  sendSuccess,
} from "../utils/responseUtil.js";

/**
 * @file companyController.js
 * @description Company profile controller.
 *
 * Upload flow: multer memoryStorage → uploadToS3 → S3 key stored in MongoDB.
 * Read  flow : S3 key in MongoDB → getPresignedUrl → presigned URL returned to client.
 */

// ─── Validation ───────────────────────────────────────────────────────────────

const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/svg+xml",
  "image/webp",
]);

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Persist the company / school logo key or URL to MongoDB / FallbackDb.
 *
 * @param {string} logoValue - S3 key (new uploads) or empty string (removal)
 */
const saveCompanyLogo = async (req, logoValue, originalName = "") => {
  const updateData = {
    companyLogo: logoValue || "",
    schoolLogo: logoValue || "",
    schoolLogoPublicId: logoValue || "",
    schoolLogoName: originalName,
  };

  if (checkFallback()) {
    return FallbackDb.updateSettings({ ...updateData, schoolId: req.schoolId || req.user?.schoolId });
  }

  const schoolId = req.user?.schoolId || req.schoolId;
  const saved = await Setting.findOneAndUpdate(
    { schoolId },
    { $set: updateData },
    { new: true, upsert: true }
  );
  if (schoolId) {
    await School.updateOne({ schoolId }, { $set: { schoolLogo: logoValue || "" } });
  }
  return saved;
};

const getCompanySettings = async (req) => {
  if (checkFallback()) {
    return FallbackDb.getSettings();
  }

  const schoolId = req.user?.schoolId || req.schoolId;
  if (!schoolId) return null;
  return Setting.findOne({ schoolId });
};

// ─── Controllers ──────────────────────────────────────────────────────────────

/**
 * Retrieves the institution's branding and company profile.
 *
 * @param {import('express').Request} req - Express request
 * @param {import('express').Response} res - Express response
 */
export const getCompanyProfile = async (req, res) => {
  try {
    const settings = await getCompanySettings(req);
    const address = schoolAddress(settings);
    const rawLogo = settings?.companyLogo || settings?.schoolLogo || req.tenant?.schoolLogo || "";
    const name = settings?.schoolName || req.tenant?.schoolName || "RGES";
    const motto = settings?.schoolMotto || req.tenant?.schoolMotto || "School ERP";

    const logo = await resolveFileUrl(rawLogo, 3600);

    return sendSuccess(res, undefined, null, 200, {
      company: {
        companyLogo: logo,
        schoolLogo: logo,
        companyName: name,
        schoolName: name,
        schoolMotto: motto,
        address: address.label ? address : req.tenant?.address || address,
      },
    });
  } catch (err) {
    console.error("getCompanyProfile error:", err.message);
    return sendError(res, "Failed to load company profile", 500);
  }
};

/**
 * Uploads institution company logo to S3 or fallback storage.
 *
 * @param {import('express').Request} req - Express request
 * @param {import('express').Response} res - Express response
 */
export const uploadCompanyLogo = async (req, res) => {
  try {
    if (!req.file) {
      return sendBadRequest(res, "Please upload a logo image");
    }

    if (!ALLOWED_MIME_TYPES.has(req.file.mimetype)) {
      return sendBadRequest(
        res,
        "Only JPG, PNG, SVG, and WEBP images are allowed"
      );
    }

    if (!process.env.AWS_S3_BUCKET_NAME) {
      return sendError(res, "AWS S3 is not configured on the server", 500);
    }

    const file = await uploadManagedFile(req, "company/logos", req.file);
    return sendCreated(res, "Company logo uploaded successfully", null, {
      ...file,
      companyLogo: file.id,
      publicId: file.id,
    });
  } catch (err) {
    console.error("Company logo upload failed:", err.message);
    return sendError(res, "Failed to upload company logo", 500);
  }
};

export const updateCompanyLogo = async (req, res) => {
  try {
    const { id, originalName } = req.body;
    const fileId = getStoredFileId(id);
    if (!fileId || typeof originalName !== "string" || !originalName.trim()) {
      return sendBadRequest(res, "Upload a logo before saving it.");
    }
    const current = await getCompanySettings(req);
    validateManagedReference(req, fileId, "company/logos", [current?.schoolLogo, current?.companyLogo]);
    await saveCompanyLogo(req, fileId, originalName);
    return sendSuccess(res, "Company logo updated", null, 200, { companyLogo: fileId, id: fileId, originalName });
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : "Failed to save company logo", error.statusCode || 500);
  }
};

/**
 * Removes company logo configuration.
 *
 * @param {import('express').Request} req - Express request
 * @param {import('express').Response} res - Express response
 */
export const deleteCompanyLogo = async (req, res) => {
  try {
    await saveCompanyLogo(req, "");

    return sendSuccess(res, "Company logo removed successfully", null, 200, {
      companyLogo: "",
    });
  } catch (err) {
    console.error("deleteCompanyLogo error:", err.message);
    return sendError(res, "Failed to remove company logo", 500);
  }
};
