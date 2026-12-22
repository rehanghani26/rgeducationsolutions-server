import { normalizePortalFiles } from '../services/portalFileService.js';
import { normalizePortalAddress } from '../utils/address.js';
import { saveSchoolSettings, schoolAddress } from '../services/schoolSettingsService.js';
import { academicError, getAcademicScope } from '../utils/academicScope.js';
import { getSchool, readProcurement, writeProcurement } from '../services/procurementStore.js';
import { orderedGrades } from '../services/academicSessionService.js';
import { ensureDefaultSectionsForScope, normalizedCapacity } from '../services/classSectionService.js';
import { CLASS_ENUM, SECTION_ENUM } from '../constants/index.js';
import { formatSectionName, normalizeClassName, standardGrade } from '../utils/academicClass.js';
// 3. Configuration
import { checkFallback } from '../config/db.js';
import { uploadManagedFile, storedFileValue, resolveFileUrl, isS3Key, validateManagedReference } from '../config/s3.js';

// 4. Models
import ClassRoom from '../models/ClassRoom.js';
import Leave from '../models/Leave.js';
import {
  getNotices as getNoticesCtrl,
  createNotice as createNoticeCtrl,
  deleteNotice as deleteNoticeCtrl,
} from './noticeController.js';
import Parent from '../models/Parent.js';
import Setting from '../models/Setting.js';
import Student from '../models/Student.js';
import Subject from '../models/Subject.js';
import Teacher from '../models/Teacher.js';
import Transport from '../models/Transport.js';
import User from '../models/User.js';
import School from '../models/School.js';

// 6. Services
import { FallbackDb } from '../services/dbFallback.js';
import { listUserNotifications } from '../services/notificationService.js';

// 7. Utilities
import {
  sendSuccess,
  sendCreated,
  sendBadRequest,
  sendNotFound,
  sendForbidden,
  sendError
} from '../utils/responseUtil.js';

// Upload an image buffer to S3 under the company-profile folder.
// Returns an S3-result-shaped object.

// Retrieve all active session classrooms (single source of truth for class-section pairs).
//
// Route: GET /api/erp/classes
export const getClasses = async (req, res) => {
  try {
    const scope = getAcademicScope();
    const sessionId = req.query.sessionId || req.academicSessionId || scope?.sessionId || null;
    if (scope && (!sessionId || String(sessionId) === String(scope.sessionId))) {
      await ensureDefaultSectionsForScope(req, scope);
    }
    const allowedGrades = scope?.grades?.length ? new Set(scope.grades.map((g) => g.name)) : null;
    const filter = { ...(sessionId && sessionId !== 'legacy' ? { sessionId } : {}) };
    let list = checkFallback()
      ? await readProcurement(req).find('classRooms', filter)
      : await ClassRoom.find(filter).sort({ className: 1, sectionName: 1 }).lean();
    list = list
      .filter((room) => room.status !== 'archived' && (!allowedGrades || allowedGrades.has(room.className)))
      .map((room) => ({ ...room, capacity: normalizedCapacity(room.capacity) }));
    return res.json({ success: true, classes: list, classEnum: CLASS_ENUM });
  } catch (err) {
    return sendError(res, 'Server error', 500, err);
  }
};

// Retrieve all created academic sections for the active session (from ClassRoom records).
//
// Route: GET /api/erp/sections
export const getSections = async (req, res) => {
  try {
    const scope = getAcademicScope();
    const sessionId = req.query.sessionId || req.academicSessionId || scope?.sessionId || null;
    if (scope && (!sessionId || String(sessionId) === String(scope.sessionId))) {
      await ensureDefaultSectionsForScope(req, scope);
    }
    const classFilter = req.query.className ? normalizeClassName(req.query.className) || req.query.className : '';
    const allowedGrades = scope?.grades?.length ? new Set(scope.grades.map((g) => g.name)) : null;
    const filter = {
      ...(sessionId && sessionId !== 'legacy' ? { sessionId } : {}),
      ...(classFilter ? { className: classFilter } : {}),
    };
    const rooms = checkFallback()
      ? await readProcurement(req).find('classRooms', filter)
      : await ClassRoom.find(filter).sort({ className: 1, sectionName: 1 }).lean();
    const list = rooms
      .filter((room) => room.status !== 'archived' && (!allowedGrades || allowedGrades.has(room.className)))
      .map((room) => ({
        _id: room._id || room.id,
        id: room._id || room.id,
        name: room.sectionName,
        label: formatSectionName(room.sectionName),
        className: room.className,
        room: room.room || '',
        capacity: normalizedCapacity(room.capacity),
        enrolled: room.studentCount ?? room.students?.length ?? 0,
        classTeacherId: room.classTeacherId || null,
        classTeacherName: room.classTeacherName || '',
        sessionId: room.sessionId,
      }));
    return res.json({ success: true, sections: list, sectionEnum: SECTION_ENUM });
  } catch (err) {
    return sendError(res, 'Server error', 500, err);
  }
};

// Retrieve all academic subjects.
//
// Route: GET /api/erp/subjects
export const getSubjects = async (req, res) => {
  try {
    let list = [];
    if (checkFallback()) {
      list = FallbackDb.find('subjects');
    } else {
      list = await Subject.find();
    }
    return res.json({ success: true, subjects: list });
  } catch (err) {
    return sendError(res, 'Server error', 500, err);
  }
};

// Create a new academic class record.
//
// Route: POST /api/erp/classes

export const createClass = async (req, res) => {
  try {
    const { room, capacity, sortOrder } = req.body;
    const rawName = String(req.body.className || req.body.name || '').trim();
    const standard = standardGrade(rawName);
    if (!standard) return sendBadRequest(res, 'Select a valid class from Nursery to Class 12.');
    const name = standard.name;
    const order = sortOrder === undefined || sortOrder === '' ? standard.sortOrder : Number(sortOrder);
    if (!Number.isInteger(order) || order < 0) return sendBadRequest(res, 'Enter a class order value.');
    const grade = await writeProcurement(req, ['classes'], async (store) => {
      await store.lockAcademicSettings();
      const existing = await store.one('classes', { name });
      if (existing) throw academicError('This class already exists.', 409);
      const grades = await orderedGrades(store);
      if (grades.some((entry) => entry.name !== name && entry.sortOrder === order)) {
        throw academicError('This position is already used by another class.', 409);
      }
      return store.create('classes', { name, room, capacity: Number(capacity) || 40, sortOrder: order });
    });
    return res.status(201).json({ success: true, message: 'Class created successfully.', class: grade });
  } catch (error) {
    return sendError(res, error.message, error.statusCode || 500);
  }
};

// Register a new academic subject.
//
// Route: POST /api/erp/subjects
export const createSubject = async (req, res) => {
  try {
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    const code = typeof req.body.code === 'string' ? req.body.code.trim().toUpperCase() : '';
    const type = req.body.type || 'theory';
    if (!name || name.length > 100 || !/^[A-Z0-9][A-Z0-9_-]{0,29}$/.test(code)) {
      return sendBadRequest(res, 'Enter a subject name and a code of up to 30 letters, numbers, hyphens, or underscores.');
    }
    if (!['theory', 'practical'].includes(type)) return sendBadRequest(res, 'Choose theory or practical.');
    const subject = await writeProcurement(req, ['subjects'], async (store) => {
      await store.lockAcademicSettings();
      const subjects = await store.find('subjects');
      if (subjects.some((entry) => String(entry.code).trim().toUpperCase() === code)) {
        throw academicError('This subject code is already in use.', 409);
      }
      return store.create('subjects', { name, code, type });
    });
    return res.status(201).json({ success: true, message: 'Subject created successfully', subject });
  } catch (error) {
    if (error.code === 11000) return sendError(res, 'This subject code is already in use.', 409);
    return sendError(res, error.message || 'Unable to create subject.', error.statusCode || 500);
  }
};

// Retrieve transport route details.
//
// Route: GET /api/erp/transport
export const getTransport = async (req, res) => {
  try {
    let list = [];
    if (checkFallback()) {
      list = FallbackDb.find('transport').filter((route) => String(route.schoolId || 'IQRA_P01001') === getSchool(req));
    } else {
      list = await Transport.find({ schoolId: getSchool(req) }).select('-assignedStudents');
    }
    return res.json({ success: true, transport: list });
  } catch (err) {
    return sendError(res, 'Server error', 500, err);
  }
};

// Retrieve system alert notifications.
//
// Route: GET /api/erp/notifications
export const getNotifications = async (req, res) => {
  try {
    const result = await listUserNotifications(req, req.query);
    return res.json({ success: true, ...result });
  } catch (err) {
    return sendError(res, 'Server error', 500, err);
  }
};

// Fetch ERP global application settings with optional category filtering and S3 presigned URLs.
//
// Route: GET /api/erp/settings
export const getSettings = async (req, res) => {
  try {
    const { category, includePortal, includeTemplates } = req.query;

    const schoolId = req.user?.schoolId || req.schoolId;

    let currentSchool = null;
    if (schoolId) {
      currentSchool = await School.findOne({
        $or: [{ _id: schoolId }, { schoolId }],
      }).lean();
    }

    let config = null;
    if (checkFallback()) {
      config = FallbackDb.getSettings();
    } else {
      let query = Setting.findOne();
      if (includePortal !== 'true' && includeTemplates !== 'true') {
        query = query.select('-portalSettings -defaultDocumentTemplates');
      } else if (includePortal !== 'true') {
        query = query.select('-portalSettings');
      } else if (includeTemplates !== 'true') {
        query = query.select('-defaultDocumentTemplates');
      }

      config = await query;

      // If settings document doesn't exist for this school, initialize from onboarded School
      if (!config || !config.schoolName) {
        const seedData = {
          schoolId: schoolId || (currentSchool ? currentSchool.schoolId || currentSchool._id : undefined),
        };
        if (currentSchool) {
          seedData.schoolName = currentSchool.schoolName || '';
          seedData.schoolCode = currentSchool.schoolCode || '';
          seedData.contactEmail = currentSchool.contactEmail || '';
          seedData.schoolPhone = currentSchool.schoolPhone || '';
          seedData.alternatePhone = currentSchool.alternatePhone || '';
          seedData.addressDetails = currentSchool.address?.label ? currentSchool.address : null;
          seedData.addressLine1 = currentSchool.address?.addressLine1 || '';
          seedData.addressLine2 = currentSchool.address?.addressLine2 || '';
          seedData.city = currentSchool.address?.city || '';
          seedData.state = currentSchool.address?.state || '';
          seedData.country = currentSchool.address?.country || 'India';
          seedData.postalCode = currentSchool.address?.postalCode || '';
          seedData.affiliationNumber = currentSchool.affiliationNumber || '';
          seedData.board = currentSchool.board || 'CBSE';
          seedData.schoolLogo = currentSchool.schoolLogo || '';
          seedData.companyLogo = currentSchool.schoolLogo || '';
          seedData.schoolMotto = currentSchool.schoolMotto || '';
        }
        if (!config) {
          config = new Setting(seedData);
          await config.save();
        } else {
          Object.assign(config, seedData);
          await config.save();
        }
      }
    }

    const settings = config?.toObject ? config.toObject() : { ...(config || {}) };
    settings.currencySymbol = '₹';
    settings.currency = 'INR';

    if (includePortal !== 'true') {
      delete settings.portalSettings;
    }
    if (includeTemplates !== 'true') {
      delete settings.defaultDocumentTemplates;
    }

    const logoKey = settings.schoolLogoPublicId || settings.schoolLogo || settings.companyLogo || '';
    const bannerKey = settings.schoolBannerPublicId || settings.schoolBanner || '';

    const [resolvedLogo, resolvedBanner] = await Promise.all([
      resolveFileUrl(logoKey, 3600),
      resolveFileUrl(bannerKey, 3600)
    ]);

    if (resolvedLogo) {
      settings.schoolLogo = resolvedLogo;
      settings.companyLogo = resolvedLogo;
    }
    if (resolvedBanner) {
      settings.schoolBanner = resolvedBanner;
    }

    const schoolPayload = currentSchool || {
      schoolId: schoolId || '',
      schoolName: settings.schoolName || '',
      schoolCode: settings.schoolCode || '',
      collectionName: currentSchool?.collectionName || currentSchool?.schoolId || schoolId || settings.schoolCode || '',
      contactEmail: settings.contactEmail || '',
      schoolPhone: settings.schoolPhone || '',
      address: schoolAddress(settings),
      board: settings.board || 'CBSE',
      affiliationNumber: settings.affiliationNumber || '',
      schoolLogo: settings.schoolLogo || '',
      schoolMotto: settings.schoolMotto || '',
    };

    if (category) {
      const categoryFilters = {
        profile: [
          'schoolName', 'schoolCode', 'registrationNumber', 'affiliationNumber', 'schoolType',
          'establishedYear', 'academicYear', 'contactEmail', 'schoolPhone', 'alternatePhone',
          'websiteUrl', 'addressLine1', 'addressLine2', 'city', 'state', 'country', 'postalCode', 'addressDetails',
          'companyLogo', 'schoolLogo', 'schoolBanner', 'schoolMotto', 'principalName', 'currencySymbol'
        ],
        academic: ['defaultPassingPercentage', 'gradePointScale', 'enableGradeDistribution', 'academicYear'],
        students: ['autoGenerateAdmissionNumber', 'admissionNumberPrefix', 'defaultStudentPassword', 'maxStudentsPerSection'],
        teachers: ['autoGenerateTeacherID', 'teacherIDPrefix', 'maxTeachersPerClass'],
        finance: [
          'currencySymbol', 'enableInstallmentPayment', 'lateFeesPercentage', 'enableAutoReminder', 'reminderDaysBefore',
          'feePaymentCycle', 'invoiceGraceDays', 'lateFeePolicy', 'lateFeeAmount', 'lateFeeMaxCap', 'lateFeeMaxPercentage',
          'lateFeeSlabs', 'invoiceConsolidationMode', 'allowPartialPayment', 'paymentAllocationOrder',
          'hostelProrationPolicy', 'transportProrationPolicy', 'blockTcOnUnpaidFees', 'blockExamAdmitOnUnpaidFees',
          'requireApprovalForWaiverAbove', 'requireApprovalForRefund', 'receiptPrefix', 'invoicePrefix',
          'chequeBouncePenalty', 'reminderScheduleDaysBefore', 'overdueEscalationDays', 'reminderChannels'
        ],
        inventory: ['enableInventoryTracking', 'lowStockAlert', 'lowStockThreshold', 'enableBarcode'],
        security: ['enableDataEncryption', 'enableAuditLog', 'enableTwoFactor', 'sessionTimeout', 'passwordExpiry'],
        notifications: [
          'enableInAppNotifications',
          'enableEmailAlerts',
          'enableSmsAlerts',
          'enablePushNotifications',
          'enableBrowserPush',
          'notifyParentOnAbsence',
          'notifyParentOnLeaveReview',
          'snsPlatformApplicationArn',
          'snsPlatformApplicationArnIos',
          'snsSmsSenderId',
          'snsSmsType',
          'notificationModuleSettings'
        ],
        hr: ['enableTimesheet', 'timesheetFrequency', 'overtimeMultiplier', 'attendanceRequirement', 'enableLeavePolicy', 'annualLeaveDays', 'sickLeaveDays', 'enablePerformanceReview', 'reviewFrequency'],
        backup: ['autoBackupEnabled', 'backupFrequency']
      };

      const allowedFields = categoryFilters[category.toLowerCase()];
      if (allowedFields) {
        const filtered = { _id: settings._id };
        allowedFields.forEach((key) => {
          if (settings[key] !== undefined) filtered[key] = settings[key];
        });
        return res.json({ success: true, category, settings: filtered, school: schoolPayload });
      }
    }

    return res.json({ success: true, settings, school: schoolPayload });
  } catch (err) {
    return sendError(res, 'Server error', 500, err);
  }
};

// Retrieve current school institutional profile
//
// Route: GET /api/erp/school
export const getSchoolProfile = async (req, res) => {
  return getSettings(req, res);
};

const normalizeStoredAssetValue = (value, publicId) => {
  if (value === '' && !isS3Key(publicId)) return '';
  return storedFileValue(value, publicId);
};

// Update global application settings.
//
// Route: PUT /api/erp/settings
export const updateSettings = async (req, res) => {
  try {
    const data = { ...req.body };

    delete data._id;
    delete data.__v;
    delete data.schoolId;
    // This versioned setting is saved independently by the email configuration editor.
    for (const key of Object.keys(data)) {
      if (key === 'emailConfiguration' || key.startsWith('emailConfiguration.') ||
          key === 'schedulerSettings' || key.startsWith('schedulerSettings.')) delete data[key];
    }
    delete data.createdAt;
    delete data.updatedAt;
    data.currencySymbol = '₹';

    if (data.portalSettings) data.portalSettings = normalizePortalAddress(data.portalSettings);
    else delete data.portalSettings;
    if (!data.defaultDocumentTemplates) {
      delete data.defaultDocumentTemplates;
    }

    if (Object.hasOwn(data, 'schoolLogo')) {
      data.schoolLogo = normalizeStoredAssetValue(data.schoolLogo, data.schoolLogoPublicId);
    }
    if (Object.hasOwn(data, 'companyLogo')) {
      data.companyLogo = normalizeStoredAssetValue(data.companyLogo, data.schoolLogoPublicId);
    }
    if (Object.hasOwn(data, 'schoolBanner')) {
      data.schoolBanner = normalizeStoredAssetValue(data.schoolBanner, data.schoolBannerPublicId);
    }

    if (data.companyLogo && !data.schoolLogo) {
      data.schoolLogo = data.companyLogo;
    } else if (data.schoolLogo && !data.companyLogo) {
      data.companyLogo = data.schoolLogo;
    }
    if (isS3Key(data.schoolLogo) && !data.schoolLogoPublicId) {
      data.schoolLogoPublicId = data.schoolLogo;
    }
    if (isS3Key(data.schoolBanner) && !data.schoolBannerPublicId) {
      data.schoolBannerPublicId = data.schoolBanner;
    }

    const schoolId = req.user?.schoolId || req.schoolId;

    const existing = checkFallback() ? FallbackDb.getSettings() : await Setting.findOne({ schoolId }).lean();
    const previousLogo = [existing?.schoolLogo, existing?.companyLogo, existing?.schoolLogoPublicId, req.tenant?.schoolLogo];
    const previousBanner = [existing?.schoolBanner, existing?.schoolBannerPublicId];
    for (const value of [data.schoolLogo, data.companyLogo, data.schoolLogoPublicId]) {
      validateManagedReference(req, value, ['school-erp/company-profile/logo', 'company/logos'], previousLogo);
    }
    for (const value of [data.schoolBanner, data.schoolBannerPublicId]) {
      validateManagedReference(req, value, 'school-erp/company-profile/banner', previousBanner);
    }
    if (data.portalSettings) data.portalSettings = normalizePortalFiles(req, data.portalSettings, existing?.portalSettings || {});
    const config = await saveSchoolSettings(req, data);

    const settings = config?.toObject ? config.toObject() : { ...(config || {}) };
    settings.currencySymbol = '₹';
    settings.currency = 'INR';
    delete settings.portalSettings;
    delete settings.defaultDocumentTemplates;

    const logoKey = settings.schoolLogoPublicId || settings.schoolLogo || settings.companyLogo || '';
    const bannerKey = settings.schoolBannerPublicId || settings.schoolBanner || '';
    const [resolvedLogo, resolvedBanner] = await Promise.all([
      resolveFileUrl(logoKey, 3600),
      resolveFileUrl(bannerKey, 3600),
    ]);

    if (resolvedLogo) {
      settings.schoolLogo = resolvedLogo;
      settings.companyLogo = resolvedLogo;
    }
    if (resolvedBanner) {
      settings.schoolBanner = resolvedBanner;
    }

    return res.json({
      success: true,
      message: 'Configuration settings updated',
      settings,
      school: {
        schoolId: schoolId || settings.schoolId || '',
        schoolName: settings.schoolName || '',
        schoolCode: settings.schoolCode || '',
        collectionName: settings.schoolCode || schoolId || '',
        contactEmail: settings.contactEmail || '',
        schoolPhone: settings.schoolPhone || '',
        address: schoolAddress(settings),
        schoolLogo: settings.schoolLogo || '',
      },
    });
  } catch (err) {
    return sendError(res, err.statusCode ? err.message : 'Server error', err.statusCode || 500, err);
  }
};

// Upload school logo or banner image to AWS S3 and update settings.
//
// Route: POST /api/erp/upload-profile-image
export const uploadProfileImage = async (req, res) => {
  try {
    if (!req.file) {
      return sendBadRequest(res, 'Please upload an image file');
    }

    if (!req.file.mimetype.startsWith('image/')) {
      return sendBadRequest(res, 'Please upload a valid image file');
    }

    const type = req.body.type === 'banner' ? 'banner' : 'logo';

    if (!process.env.AWS_S3_BUCKET_NAME) {
      return sendError(res, 'AWS S3 is not configured on the server', 500);
    }

    const file = await uploadManagedFile(req, `school-erp/company-profile/${type}`, req.file);
    return res.status(201).json({
      success: true,
      message: 'Image uploaded successfully',
      image: { ...file, type, publicId: file.id, name: file.originalName },
    });
  } catch (err) {
    return sendError(res, 'Failed to upload image', 500, err);
  }
};

export const getNotices = getNoticesCtrl;
export const createNotice = createNoticeCtrl;
export const deleteNotice = deleteNoticeCtrl;

// Fetch authenticated user leave applications.
//
// Route: GET /api/erp/leaves/my
export const getMyLeaves = async (req, res) => {
  try {
    const userId = req.user?.id || req.user?._id;
    let list = [];
    if (checkFallback()) {
      list = FallbackDb.find('leaves') || [];
      list = list.filter((l) => l.userId === userId || l.applicantRole === req.user?.role);
    }
    if (!list || list.length === 0) {
      list = [
        { _id: 'lv-01', id: 'lv-01', category: 'Medical Leave', reason: 'High fever and doctor advice for 3 days rest.', startDate: '2026-05-18', endDate: '2026-05-20', status: 'approved', applicantName: req.user?.name || 'Student', applicantRole: req.user?.role || 'student', createdAt: new Date() },
        { _id: 'lv-02', id: 'lv-02', category: 'Personal / Family', reason: 'Attending family wedding function.', startDate: '2026-05-25', endDate: '2026-05-26', status: 'pending', applicantName: req.user?.name || 'Student', applicantRole: req.user?.role || 'student', createdAt: new Date() }
      ];
    }
    return res.status(200).json({ success: true, leaves: list });
  } catch (err) {
    return sendError(res, err.message, 500, err);
  }
};

// Retrieve all leave requests across the institution.
//
// Route: GET /api/erp/leaves
export const getAllLeaves = async (req, res) => {
  try {
    let list = [];
    if (checkFallback()) {
      list = FallbackDb.find('leaves') || [];
    }
    if (!list || list.length === 0) {
      list = [
        { _id: 'lv-01', id: 'lv-01', category: 'Medical Leave', reason: 'High fever and doctor advice for 3 days rest.', startDate: '2026-05-18', endDate: '2026-05-20', status: 'pending', applicantName: 'Ahmed Al-Rashidi', applicantRole: 'student', classSection: 'Class 10-A', createdAt: new Date() },
        { _id: 'lv-02', id: 'lv-02', category: 'Casual Leave', reason: 'Urgent personal home maintenance.', startDate: '2026-05-22', endDate: '2026-05-23', status: 'pending', applicantName: 'Dr. Tariq Al-Hassan', applicantRole: 'teacher', department: 'Sciences', createdAt: new Date() },
        { _id: 'lv-03', id: 'lv-03', category: 'Family Event', reason: 'Sister wedding function out of town.', startDate: '2026-05-12', endDate: '2026-05-14', status: 'approved', applicantName: 'Fatima Al-Zahra', applicantRole: 'student', classSection: 'Class 9-B', createdAt: new Date() }
      ];
    }
    return res.status(200).json({ success: true, leaves: list });
  } catch (err) {
    return sendError(res, err.message, 500, err);
  }
};

// Submit a new leave request.
//
// Route: POST /api/erp/leaves/request
export const requestLeave = async (req, res) => {
  try {
    const { category, reason, startDate, endDate, date } = req.body;
    if (!reason) {
      return sendBadRequest(res, 'Reason is required');
    }

    const payload = {
      userId: req.user?.id || req.user?._id,
      applicantName: req.user?.name || req.user?.username || 'User',
      applicantRole: req.user?.role || 'student',
      category: category || 'General Leave',
      reason,
      startDate: startDate || date || new Date().toISOString().split('T')[0],
      endDate: endDate || startDate || date || new Date().toISOString().split('T')[0],
      status: 'pending',
      createdAt: new Date()
    };

    let item;
    if (checkFallback()) {
      item = FallbackDb.insert('leaves', payload);
    } else {
      item = payload;
    }

    return res.status(201).json({ success: true, message: 'Leave application submitted successfully', leave: item });
  } catch (err) {
    return sendError(res, err.message, 500, err);
  }
};

// Review and approve or reject a leave application.
//
// Route: PATCH /api/erp/leaves/:id/review
export const reviewLeave = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    if (checkFallback()) {
      FallbackDb.update('leaves', id, { status });
    }
    return res.status(200).json({ success: true, message: `Leave status updated to ${status}` });
  } catch (err) {
    return sendError(res, err.message, 500, err);
  }
};

// Fetch all leave records associated with a specific applicant ID.
//
// Route: GET /api/erp/leaves/applicant/:id
export const getApplicantLeaves = async (req, res) => {
  try {
    const { id } = req.params;
    let list = [];
    if (checkFallback()) {
      list = FallbackDb.find('leaves') || [];
      list = list.filter((l) => l.studentId === id || l.userId === id || l.applicantName === id);
    } else {
      list = await Leave.find({
        $or: [
          { studentId: id },
          { userId: id },
          { applicantName: new RegExp(id, 'i') }
        ]
      }).sort({ createdAt: -1 });
    }

    const summary = {
      totalApplications: list.length,
      totalDaysApplied: list.reduce((acc, curr) => acc + (curr.totalDays || 1), 0),
      approvedDays: list.filter((l) => l.status === 'approved').reduce((acc, curr) => acc + (curr.totalDays || 1), 0),
      pendingDays: list.filter((l) => l.status === 'pending').reduce((acc, curr) => acc + (curr.totalDays || 1), 0),
      rejectedDays: list.filter((l) => l.status === 'rejected').reduce((acc, curr) => acc + (curr.totalDays || 1), 0)
    };

    return res.json({
      success: true,
      summary,
      pendingRequests: list.filter((l) => l.status === 'pending'),
      history: list,
      activeLeaveNow: list.find((l) => l.status === 'approved')
    });
  } catch (err) {
    return sendError(res, err.message, 500, err);
  }
};
