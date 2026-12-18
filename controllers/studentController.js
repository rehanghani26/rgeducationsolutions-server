import { allowsRoleAccess, normalizeRole } from '../services/roleAccessService.js';
import { postedAddress } from '../utils/address.js';
// 1. Node.js built-in modules

// 2. External packages
import mongoose from 'mongoose';

// 3. Configuration
import { checkFallback } from '../config/db.js';
import {
  uploadManagedFile,
  storedFileValue,
  getStoredFileId,
  getPresignedUrl,
  resolveFileUrl,
  validateManagedReference,
} from '../config/s3.js';

// 4. Models
import AcademicSession from '../models/AcademicSession.js';
import ClassRoom from '../models/ClassRoom.js';
import Parent from '../models/Parent.js';
import Student from '../models/Student.js';
import StudentSessionHistory from '../models/StudentSessionHistory.js';
import User from '../models/User.js';

// 6. Services
import { FallbackDb } from '../services/dbFallback.js';
import { getSchool, readProcurement } from '../services/procurementStore.js';
import { changeStudentStatus, createEnrolledStudent, findScopedEnrollment, scopedStudentRoster, updateEnrolledStudent } from '../services/studentEnrollmentService.js';
import { isStudentUnavailable, isStudentVisible, studentVisibilityFilter } from '../utils/studentStatus.js';
import { CLASS_ENUM } from '../constants/index.js';
import { formatClassName, formatSectionName, gradeByValue, normalizeClassName, normalizeSectionName } from '../utils/academicClass.js';
import { academicError, getAcademicScope } from '../utils/academicScope.js';
import tenantContext from '../utils/tenantContext.js';
import { consumeStudentEmailCode, issueStudentEmailCode } from '../services/studentEmailVerification.js';

// 7. Utilities
import { logActivity, getRecordActivity } from '../utils/activityLogger.js';
import { normalizeEmail, formatFullName, generateSecurePassword, isValidEmail, realParentEmail } from '../utils/commonUtil.js';
import { currentAcademicYear, isLegacyStudent, isStudentLegacyValue, studentRosterCsv, studentRosterFields } from '../utils/studentUtil.js';
import { parsePagination, paginateResult, paginateArray } from '../utils/paginateQuery.js';
import {
  sendSuccess,
  sendCreated,
  sendBadRequest,
  sendNotFound,
  sendError,
} from '../utils/responseUtil.js';

/**
 * Standardize admission number format.
 *
 * @param {string} admissionNumber - Raw admission number string.
 * @returns {string} Trimmed uppercase admission number.
 */
const normalizeAdmissionNumber = (admissionNumber = '') => admissionNumber.trim().toUpperCase();

/**
 * Generate temporary random credentials for new students.
 *
 * @returns {string} Formatted secure temporary password.
 */
const generateRandomPassword = () =>
  `Std@${Math.random().toString(36).slice(2, 8)}${Math.floor(100 + Math.random() * 900)}`;

/**
 * Generate temporary random credentials for newly provisioned parents.
 *
 * @returns {string} Formatted secure temporary parent password.
 */
const generateParentPassword = () =>
  `Par@${Math.random().toString(36).slice(2, 8)}${Math.floor(100 + Math.random() * 900)}`;

/**
 * Generate globally unique admission number: STD-YYYY-XXXX.
 * Checks both MongoDB and FallbackDb.
 *
 * @returns {Promise<string>} Next unique sequential admission number.
 */
const getNextAdmissionNumber = async (req) => {
  const year = new Date().getFullYear();
  const prefix = `STD-${year}-`;
  const pattern = new RegExp(`^STD-${year}-\\d{4}$`);

  let lastNum = 0;

  if (checkFallback()) {
    const nums = (await readProcurement(req).find('students'))
      .map((s) => s.admissionNumber)
      .filter((id) => pattern.test(id || ''))
      .map((id) => Number(id.replace(prefix, '')))
      .filter((n) => !isNaN(n));
    lastNum = nums.length ? Math.max(...nums) : 0;
  } else {
    const last = await Student.findOne({ admissionNumber: pattern })
      .sort({ admissionNumber: -1 })
      .select('admissionNumber');
    if (last?.admissionNumber) {
      lastNum = Number(last.admissionNumber.replace(prefix, '')) || 0;
    }
  }

  return `${prefix}${String(lastNum + 1).padStart(4, '0')}`;
};

/**
 * Get the next sequential roll number for a given className + sectionName.
 * Roll numbers restart from 1 per section per academic year.
 *
 * @param {string} className - Class enum name.
 * @param {string} sectionName - Section enum name.
 * @param {string} academicYear - Academic year for the enrollment.
 * @returns {Promise<number>} Next available roll number.
 */
const getNextRollNumber = async (classEnum, sectionEnum, academicYear) => {
  if (!classEnum || !sectionEnum) {
    return Math.floor(1000 + Math.random() * 9000);
  }

  if (checkFallback()) {
    const existing = FallbackDb.find('students').filter(
      (s) =>
        (s.class || s.className) === classEnum &&
        (s.section || s.sectionName) === sectionEnum &&
        (!s.academicYear || s.academicYear === academicYear) &&
        s.rollNumber != null
    );
    const maxRoll = existing.length
      ? Math.max(...existing.map((s) => Number(s.rollNumber) || 0))
      : 0;
    return maxRoll + 1;
  }

  const last = await Student.findOne({
    class: classEnum,
    section: sectionEnum,
    academicYear,
    rollNumber: { $ne: null },
  })
    .sort({ rollNumber: -1 })
    .select('rollNumber');

  return (Number(last?.rollNumber) || 0) + 1;
};

/**
 * Resolve canonical class definition from freeform string or object.
 *
 * @param {string|Object} val - Raw class query parameter or body field.
 * @returns {{ name: string, label?: string }|null} Matching class definition.
 */
const resolveClass = (val) => {
  const scopedGrade = gradeByValue(getAcademicScope()?.grades || [], val);
  if (scopedGrade) return scopedGrade;
  if (!val) return null;
  const target = typeof val === 'object' ? val.className || val.name || '' : val;
  if (!target || target === 'N/A' || target === 'null' || target === 'undefined') return null;
  const canonical = normalizeClassName(target);
  return canonical ? { name: canonical, label: formatClassName(canonical) } : null;
};

/**
 * Resolve canonical section definition from freeform string or object.
 *
 * @param {string|Object} val - Raw section input.
 * @returns {{ name: string, label: string }|null} Matching section definition.
 */
const resolveSection = (val) => {
  if (!val) return null;
  const target = typeof val === 'object' ? val.sectionName || val.name || '' : val;
  if (!target || target === 'N/A' || target === 'null' || target === 'undefined') return null;
  const canonical = normalizeSectionName(target);
  return canonical ? { name: canonical, label: formatSectionName(canonical) } : null;
};

/**
 * Construct and normalize student registration payload with auto-generated identifiers.
 *
 * @param {Object} data - Raw request payload.
 * @returns {Promise<Object>} Normalized student model payload.
 */
function normalizeStudentDocuments(req, documents, previous = []) {
  return (Array.isArray(documents) ? documents : []).map((document) => {
    const id = getStoredFileId(document.id || document.url);
    validateManagedReference(req, id, 'school-erp/students/documents', previous.flatMap((item) => [item.id, item.url]));
    return { ...document, id, originalName: document.originalName || '', url: id ? '' : document.url || '' };
  });
}

const buildStudentPayload = async (data, req) => {
  validateManagedReference(req, storedFileValue(data.photo || data.imagesRef?.img || data.studentImg, data.imagesRef?.id || data.photoId), 'school-erp/students/photos');
  validateManagedReference(req, storedFileValue(data.aadhaarDocument || data.AdharRef?.pdf || data.aadhaarPdf || data.adharPdf, data.AdharRef?.id || data.aadhaarRef?.id), 'school-erp/students/aadhaar');
  const admissionNumber = await getNextAdmissionNumber(req);

  const matchedClass = resolveClass(data.class || data.className);
  const matchedSection = resolveSection(data.section || data.sectionName);

  const resolvedClass = matchedClass ? matchedClass.name : null;
  const resolvedSection = matchedSection ? matchedSection.name : null;

  const academicYear = data.academicYear || data.sessionName || data.session || currentAcademicYear();
  const rollNumber = await getNextRollNumber(resolvedClass, resolvedSection, academicYear);

  const name = formatFullName(data) || `Student ${admissionNumber}`;
  const email = normalizeEmail(
    data.email || `${admissionNumber.toLowerCase().replace(/-/g, '.')}@school.local`
  );

  const scope = getAcademicScope();
  const sessionId = scope?.sessionId || data.sessionId || null;
  const {
    classId: _ignoredClassId,
    sectionId: _ignoredSectionId,
    className: _ignoredClassName,
    sectionName: _ignoredSectionName,
    classDetails: _ignoredClassDetails,
    sectionDetails: _ignoredSectionDetails,
    ...restData
  } = data;

  return {
    ...restData,
    firstName: data.firstName || name.split(' ')[0] || 'Student',
    lastName: data.lastName || name.split(' ').slice(1).join(' ') || '',
    name,
    email,
    admissionNumber,
    rollNumber,
    academicYear,
    sessionId,
    gender: data.gender || 'Male',
    dob: data.dob || data.dateOfBirth || undefined,
    bloodGroup: data.bloodGroup || undefined,
    class: resolvedClass,
    section: resolvedSection,
    contactNumber: data.contactNumber || data.phone || data.parentContact || '',
    alternatePhone: data.alternatePhone || '',
    ...postedAddress(data),
    parentName: data.parentName || `Guardian of ${name}`,
    parentContact: data.parentContact || data.contactNumber || '',
    parentEmail: normalizeEmail(data.parentEmail),
    aadhaarNumber: data.aadhaarNumber ? String(data.aadhaarNumber).trim() : '',
    photo: storedFileValue(data.photo || data.imagesRef?.img || data.studentImg, data.imagesRef?.id || data.photoId),
    aadhaarDocument:
      storedFileValue(data.aadhaarDocument || data.AdharRef?.pdf || data.aadhaarPdf || data.adharPdf, data.AdharRef?.id || data.aadhaarRef?.id),
    imagesRef: {
      id:
        getStoredFileId(data.imagesRef?.id || data.photo) || data.imagesRef?.id ||
        data.photoId ||
        (data.photo || data.imagesRef?.img ? `img_${Date.now()}` : ''),
      originalName: data.imagesRef?.originalName || '',
      img: storedFileValue(data.photo || data.imagesRef?.img || data.studentImg, data.imagesRef?.id || data.photoId),
    },
    AdharRef: {
      id:
        getStoredFileId(data.AdharRef?.id || data.aadhaarDocument) || data.AdharRef?.id ||
        data.aadhaarRef?.id ||
        (data.aadhaarDocument || data.AdharRef?.pdf ? `doc_${Date.now()}` : ''),
      originalName: data.AdharRef?.originalName || '',
      pdf: storedFileValue(data.aadhaarDocument || data.AdharRef?.pdf || data.aadhaarPdf || data.adharPdf, data.AdharRef?.id || data.aadhaarRef?.id),
    },
    joiningDate: data.joiningDate || data.admissionDate || new Date(),
    admissionDate: data.admissionDate || data.joiningDate || new Date(),
    isLegacyStudent: isLegacyStudent(data.isLegacyStudent),
    admissionType: data.admissionType || 'New Admission',
    previousSchoolName: data.previousSchoolName?.trim() || '',
    previousClass: data.previousClass?.trim() || '',
    previousBoard: data.previousBoard?.trim() || '',
    transferCertificateNumber: data.transferCertificateNumber?.trim()?.toUpperCase() || '',
    transferCertificateDate: data.transferCertificateDate || null,
    enrollmentStatus: data.enrollmentStatus || 'Enrolled',

    houseName: data.houseName?.trim() || '',
    studentCategory: data.studentCategory?.trim() || 'General',
    nationality: data.nationality?.trim() || 'Indian',
    motherTongue: data.motherTongue?.trim() || 'Hindi',
    mediumOfInstruction: data.mediumOfInstruction?.trim() || 'English',
    studentType: data.studentType?.trim() || 'Day Scholar',
    specialEducationNeeds: data.specialEducationNeeds?.trim() || 'None',
    careerInterest: data.careerInterest?.trim() || '',

    fatherName: typeof data.fatherName === 'string' ? data.fatherName.trim() : '',
    fatherOccupation: data.fatherOccupation?.trim() || '',
    fatherOrganization: data.fatherOrganization?.trim() || '',
    motherName: data.motherName?.trim() || '',
    motherContact: data.motherContact?.trim() || '',
    motherOccupation: data.motherOccupation?.trim() || '',
    guardianRelation: data.guardianRelation?.trim() || '',
    ...postedAddress(data, 'guardianAddress', { name: 'Guardian address' }),

    status: data.status || 'active',
    role: 'student',
    forcePasswordChange: Boolean(data.forcePasswordChange),
    twoFactorEnabled: Boolean(data.twoFactorEnabled),
    loginRestriction: data.loginRestriction || 'none',
    documents: normalizeStudentDocuments(req, data.documents),
    academicHistory: data.academicHistory || [],
    isEmailVerified: Boolean(data.isEmailVerified),
  };
};

/**
 * Link or provision parent account during student onboarding.
 *
 * @param {Object} payload - Student onboarding payload.
 * @param {string} studentId - Student identifier.
 * @param {string} studentPassword - Student password for reference.
 * @returns {Promise<Object>} Linked parent ID and account metadata.
 */
const createOrLinkParent = async (payload, studentId, studentPassword) => {
  const explicitEmail = normalizeEmail(payload.parentEmail);
  const cleanPhone = String(payload.parentContact || '').trim();
  const cleanName = String(payload.parentName || '').trim() || `Guardian of ${payload.name || 'Student'}`;
  const fallbackEmail = cleanPhone ? normalizeEmail(`${cleanPhone}@parent.school.local`) : '';
  const parentEmail = explicitEmail || fallbackEmail;

  if (!cleanPhone && !explicitEmail) {
    return { parentId: null, parentAccount: null };
  }

  if (checkFallback()) {
    const schoolId = getSchool({ schoolId: tenantContext.getSchoolId() });
    const parents = FallbackDb.find('parents').filter((record) => getSchool(record) === schoolId);
    let parent =
      (cleanPhone ? parents.find((record) => record.phone === cleanPhone) : null) ||
      (explicitEmail ? parents.find((record) => record.email === explicitEmail) : null);

    if (!parent) {
      parent = FallbackDb.create('parents', {
        schoolId,
        name: cleanName,
        phone: cleanPhone,
        email: parentEmail,
        children: [studentId],
        status: 'active',
      });
    } else {
      const children = [...new Set([...(parent.children || []).map(String), String(studentId)])];
      const patch = { children };
      if (explicitEmail && explicitEmail !== parent.email) patch.email = explicitEmail;
      if (cleanName && !parent.name) patch.name = cleanName;
      if (cleanPhone && !parent.phone) patch.phone = cleanPhone;
      parent = FallbackDb.update('parents', parent.id || parent._id, patch) || parent;
    }
    const parentRefId = parent.id || parent._id;
    FallbackDb.update('students', studentId, { parentId: parentRefId });
    return { parentId: parentRefId, parentAccount: null };
  }

  const orClauses = [];
  if (cleanPhone) orClauses.push({ phone: cleanPhone });
  if (explicitEmail) orClauses.push({ email: explicitEmail });
  let parent = await Parent.findOne({ $or: orClauses });

  if (!parent) {
    if (!cleanPhone) {
      return { parentId: null, parentAccount: null };
    }
    parent = await Parent.create({
      name: cleanName,
      phone: cleanPhone,
      email: parentEmail,
      children: [studentId],
      status: 'active',
    });
  } else {
    let changed = false;
    const sid = String(studentId);
    if (!parent.children.some((child) => String(child) === sid)) {
      parent.children.push(studentId);
      changed = true;
    }
    if (explicitEmail && explicitEmail !== parent.email) {
      parent.email = explicitEmail;
      changed = true;
    }
    if (cleanName && !parent.name) {
      parent.name = cleanName;
      changed = true;
    }
    if (cleanPhone && !parent.phone) {
      parent.phone = cleanPhone;
      changed = true;
    }
    if (changed) await parent.save();
  }

  await Student.findByIdAndUpdate(studentId, { parentId: parent._id });
  return { parentId: parent._id, parentAccount: null };
};

const syncStudentParentOnUpdate = async (studentRecord, updateData) => {
  const parentTouched = ['parentEmail', 'parentContact', 'parentName'].some((field) =>
    Object.hasOwn(updateData, field)
  );
  if (!studentRecord || !parentTouched) return studentRecord;

  const studentId = studentRecord._id || studentRecord.id;
  const existingParentId = studentRecord.parentId?._id || studentRecord.parentId?.id || studentRecord.parentId;
  const patch = {};
  if (Object.hasOwn(updateData, 'parentName') && studentRecord.parentName) {
    patch.name = studentRecord.parentName;
  }
  if (Object.hasOwn(updateData, 'parentContact') && studentRecord.parentContact) {
    patch.phone = studentRecord.parentContact;
  }
  if (Object.hasOwn(updateData, 'parentEmail')) {
    patch.email = studentRecord.parentEmail || '';
  }

  if (checkFallback() || !mongoose.Types.ObjectId.isValid(String(studentId))) {
    if (existingParentId && FallbackDb.findById('parents', existingParentId)) {
      const updatedParent = Object.keys(patch).length
        ? FallbackDb.update('parents', existingParentId, patch)
        : FallbackDb.findById('parents', existingParentId);
      return updatedParent ? { ...studentRecord, parentId: updatedParent } : studentRecord;
    }
    if (studentRecord.parentContact || studentRecord.parentEmail) {
      const { parentId } = await createOrLinkParent(studentRecord, studentId);
      if (parentId) {
        return { ...studentRecord, parentId: FallbackDb.findById('parents', parentId) || parentId };
      }
    }
    return studentRecord;
  }

  if (existingParentId && mongoose.Types.ObjectId.isValid(String(existingParentId))) {
    const parent = await Parent.findById(existingParentId);
    if (parent) {
      Object.assign(parent, patch);
      if (Object.keys(patch).length) await parent.save();
      const plain = studentRecord.toObject ? studentRecord.toObject() : { ...studentRecord };
      plain.parentId = parent.toObject ? parent.toObject() : parent;
      return plain;
    }
  }

  if (studentRecord.parentContact || studentRecord.parentEmail) {
    const { parentId } = await createOrLinkParent(studentRecord, studentId);
    if (parentId) {
      const plain = studentRecord.toObject ? studentRecord.toObject() : { ...studentRecord };
      plain.parentId = await Parent.findById(parentId).lean();
      return plain;
    }
  }
  return studentRecord;
};

/**
 * Enrich student record with canonical class, section, and parent details.
 *
 * @param {Object} stud - Raw database student record.
 * @returns {Object|null} Enriched student plain object.
 */
const enrichStudent = (stud) => {
  if (!stud) return null;
  const {
    permissions: _legacyPermissions,
    statusHistory,
    refreshToken,
    classId: _cid,
    sectionId: _sid,
    className: _cn,
    sectionName: _sn,
    classDetails: _cd,
    sectionDetails: _sd,
    ...s
  } = stud.toObject ? stud.toObject() : stud;

  const matchedClass = resolveClass(s.class || _cn);
  const matchedSection = resolveSection(s.section || _sn);

  const canonicalClass = matchedClass
    ? matchedClass.name
    : s.class && s.class !== 'null' && s.class !== 'undefined'
      ? s.class
      : (_cn && _cn !== 'null' && _cn !== 'undefined' ? _cn : 'N/A');
  const canonicalSection = matchedSection
    ? matchedSection.name
    : s.section && s.section !== 'null' && s.section !== 'undefined'
      ? s.section
      : (_sn && _sn !== 'null' && _sn !== 'undefined' ? _sn : 'N/A');

  const resolvedParent = s.parentId
    ? typeof s.parentId === 'object'
      ? s.parentId
      : FallbackDb.findById('parents', s.parentId)
    : null;

  return {
    ...s,
    isLegacyStudent: isLegacyStudent(s.isLegacyStudent),
    parentEmail: realParentEmail(s.parentEmail) || realParentEmail(resolvedParent?.email),
    class: canonicalClass,
    section: canonicalSection,
    user: s.user || {
      _id: s._id || s.id,
      username: (s.admissionNumber || '').toLowerCase(),
      email: s.email,
      role: 'student',
      isActive: s.status !== 'inactive',
    },
    parentDetails: resolvedParent,
  };
};

/**
 * Normalize stored student file references for API readers.
 *
 * @param {Object} student - Plain student object.
 * @returns {Promise<Object>} Student object with durable file references.
 */
const resolveStudentFileUrls = async (student) => {
  if (!student) return student;

  const photoKey = student.imagesRef?.id;
  const aadhaarKey = student.AdharRef?.id;
  const photoSource = typeof photoKey === 'string' && photoKey.startsWith('school-erp/students/photos/')
    ? photoKey : student.photo || student.imagesRef?.img;
  const aadhaarSource = typeof aadhaarKey === 'string' && aadhaarKey.startsWith('school-erp/students/aadhaar/')
    ? aadhaarKey : student.aadhaarDocument || student.AdharRef?.pdf;
  const [photoUrl, aadhaarUrl] = await Promise.all([
    resolveFileUrl(photoSource),
    resolveFileUrl(aadhaarSource),
  ]);

  return {
    ...student,
    photo: photoUrl,
    aadhaarDocument: aadhaarUrl,
    imagesRef: {
      ...student.imagesRef,
      id: getStoredFileId(photoSource) || student.imagesRef?.id || '',
      img: photoUrl,
    },
    AdharRef: {
      ...student.AdharRef,
      id: getStoredFileId(aadhaarSource) || student.AdharRef?.id || '',
      pdf: aadhaarUrl,
    },
  };
};

/**
 * Fetch paginated students with search, status, class, and section filters.
 *
 * @route GET /api/students
 */
export const getStudents = async (req, res) => {
  try {
    const { page, limit, skip, sort, search, status } = parsePagination(req.query);
    const searchFields = [
      'name',
      'admissionNumber',
      'rollNumber',
      'email',
      'parentName',
      'contactNumber',
    ];

    const userRole = normalizeRole(req.user?.role);
    const isStaffDirectory = req.query.view === 'directory' && !['student', 'parent'].includes(userRole);
    const includeOnHold = isStaffDirectory && !status;
    const unavailableStatus = isStudentUnavailable({ status }) ? status : undefined;
    const canFilterOnHold = isStaffDirectory && unavailableStatus === 'hold';
    if (unavailableStatus && !canFilterOnHold && !allowsRoleAccess(req.roleAccess, 'students', 'EDIT_STUDENT')) {
      return sendError(res, 'Your role does not have access to this student status filter.', 403);
    }
    const roster = await scopedStudentRoster(req, { unavailableStatus, includeOnHold });
    if (roster) {
      const classValue = req.query.class || req.query.className;
      const sectionValue = req.query.section || req.query.sectionName;
      const grade = resolveClass(classValue);
      const section = resolveSection(sectionValue);
      const sortField = sort.startsWith('-') ? sort.slice(1) : sort;
      const sortDir = sort.startsWith('-') ? -1 : 1;
      const matching = roster.map(enrichStudent).filter((student) =>
        (!classValue || (grade ? student.class === grade.name : student.class === classValue)) &&
        (!section || student.section === section.name)
      ).sort((a, b) => {
        const av = a[sortField];
        const bv = b[sortField];
        if (av == null && bv == null) return 0;
        if (av == null) return 1;
        if (bv == null) return -1;
        if (av instanceof Date || bv instanceof Date || sortField === 'createdAt' || sortField === 'updatedAt') {
          return (new Date(av).getTime() - new Date(bv).getTime()) * sortDir;
        }
        if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * sortDir;
        return String(av).localeCompare(String(bv)) * sortDir;
      });
      const result = paginateArray(matching, { page, limit, search, status, searchFields });
      const data = await Promise.all(result.data.map(resolveStudentFileUrls));
      return res.json({ success: true, ...result, students: data, data });
    }

    const queryClassRaw = req.query.className || req.query.class;
    const querySectionRaw = req.query.sectionName || req.query.section;

    let parsedClassStr = queryClassRaw ? String(queryClassRaw).trim() : null;
    let parsedSectionStr = querySectionRaw ? String(querySectionRaw).trim() : null;

    if (parsedClassStr && parsedClassStr.includes('-')) {
      const parts = parsedClassStr.split(/\s*[-–—|]\s*/);
      if (parts.length >= 2) {
        const potentialClass = parts[0].trim();
        const potentialSec = parts[1].trim();
        if (resolveClass(potentialClass)) {
          parsedClassStr = potentialClass;
          if (!parsedSectionStr || parsedSectionStr === 'All' || parsedSectionStr === 'all') {
            if (/^section[\s_]*/i.test(potentialSec) || /^[a-z]$/i.test(potentialSec)) {
              parsedSectionStr = potentialSec;
            }
          }
        }
      }
    }

    const targetClass = resolveClass(parsedClassStr);
    const targetSection =
      parsedSectionStr && parsedSectionStr.toLowerCase() !== 'all'
        ? resolveSection(parsedSectionStr)
        : null;

    if (checkFallback()) {
      let list = (await readProcurement(req).find('students'))
        .filter((student) => unavailableStatus
          ? student.status === unavailableStatus
          : isStudentVisible(student) || (includeOnHold && student.status === 'hold'))
        .map(enrichStudent);

      if (userRole === 'student') {
        const studentId = String(req.user.profileId || req.user._id || req.user.id || '');
        const adm = String(req.user.admissionNumber || '').toLowerCase();
        list = list.filter(
          (s) =>
            String(s.id || s._id) === studentId ||
            String(s.user) === String(req.user._id) ||
            (adm && String(s.admissionNumber || '').toLowerCase() === adm)
        );
      } else if (userRole === 'parent') {
        const parentId = String(req.user.profileId || req.user._id || req.user.id || '');
        const parent =
          FallbackDb.findById('parents', parentId) ||
          FallbackDb.findOne('parents', { user: req.user._id });
        const childIds = (parent?.children || []).map(String);
        list = list.filter((s) => childIds.includes(String(s.id || s._id)));
      }

      if (targetClass) {
        list = list.filter((s) => {
          const matched = resolveClass(s.className || s.class);
          return matched && matched.name === targetClass.name;
        });
      }

      if (targetSection) {
        list = list.filter((s) => {
          const matched = resolveSection(s.sectionName || s.section);
          return matched && matched.name === targetSection.name;
        });
      }

      const result = paginateArray(list, {
        page,
        limit,
        search,
        status,
        searchFields,
      });

      const resolved = await Promise.all(result.data.map(resolveStudentFileUrls));
      return res.json({ success: true, students: resolved, ...result, data: resolved });
    }

    // MongoDB Mode
    const conditions = [];

    if (userRole === 'student') {
      const orClauses = [{ _id: req.user._id }];
      if (req.user.profileId && mongoose.Types.ObjectId.isValid(req.user.profileId)) {
        orClauses.push({ _id: req.user.profileId });
      }
      if (req.user.admissionNumber) {
        orClauses.push({ admissionNumber: req.user.admissionNumber });
      }
      if (req.user.email) {
        orClauses.push({ email: req.user.email });
      }
      if (req.user.user) {
        orClauses.push({ user: req.user.user });
      }
      conditions.push({ $or: orClauses });
    } else if (userRole === 'parent') {
      let childIds = [];
      try {
        const parent = await Parent.findOne({
          $or: [
            ...(req.user.profileId && mongoose.Types.ObjectId.isValid(req.user.profileId)
              ? [{ _id: req.user.profileId }]
              : []),
            { user: req.user._id },
          ],
        });
        if (parent?.children?.length) {
          childIds = parent.children;
        }
      } catch (e) {
        // Ignored fallback
      }
      conditions.push({ _id: { $in: childIds } });
    }

    if (search) {
      const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const orClauses = [
        { name: regex },
        { firstName: regex },
        { lastName: regex },
        { admissionNumber: regex },
        { email: regex },
        { parentName: regex },
        { contactNumber: regex },
      ];
      const numVal = Number(search);
      if (!isNaN(numVal) && search.trim() !== '') {
        orClauses.push({ rollNumber: numVal });
      }
      conditions.push({ $or: orClauses });
    }

    if (status) {
      conditions.push({ status });
    }

    if (targetClass) {
      const classLabel = formatClassName(targetClass.name);
      const classRegex = new RegExp(`^(?:${targetClass.name}|${classLabel})$`, 'i');
      conditions.push({
        $or: [
          { class: targetClass.name },
          { class: classRegex },
          { className: targetClass.name },
          { className: classRegex },
        ],
      });
    }

    if (targetSection) {
      const secLabel = formatSectionName(targetSection.name);
      const secCode = targetSection.name.replace(/^SECTION_/i, '');
      const secRegex = new RegExp(`^(?:${targetSection.name}|${secLabel}|${secCode})$`, 'i');
      conditions.push({
        $or: [
          { section: targetSection.name },
          { section: secRegex },
          { sectionName: targetSection.name },
          { sectionName: secRegex },
        ],
      });
    }

    if (!unavailableStatus) conditions.push(includeOnHold ? { status: { $ne: 'transferred' } } : studentVisibilityFilter);
    const filter =
      conditions.length > 1 ? { $and: conditions } : conditions.length === 1 ? conditions[0] : {};

    const sortObj = {};
    const sortField = sort.startsWith('-') ? sort.slice(1) : sort;
    sortObj[sortField] = sort.startsWith('-') ? -1 : 1;

    const [students, total] = await Promise.all([
      Student.find(filter)
        .populate('user', 'username email role isActive lastLogin')
        .populate('parentId', 'name phone email')
        .sort(sortObj)
        .skip(skip)
        .limit(limit)
        .lean(),
      Student.countDocuments(filter),
    ]);

    const resolvedStudents = await Promise.all(
      students.map(enrichStudent).map(resolveStudentFileUrls)
    );

    return res.json({
      success: true,
      students: resolvedStudents,
      data: resolvedStudents,
      ...paginateResult(resolvedStudents, total, { page, limit }),
    });
  } catch (error) {
    return sendError(res, 'Server error', 500, error);
  }
};

/**
 * Retrieve detailed student information by ID or admission number.
 *
 * @route GET /api/students/:id
 */
export const getStudentById = async (req, res) => {
  try {
    const { id } = req.params;
    let student = null;
    let statusHistory;
    const canManageStatus = allowsRoleAccess(req.roleAccess, 'students', 'EDIT_STUDENT');

    if (checkFallback() || !mongoose.Types.ObjectId.isValid(id)) {
      student =
        FallbackDb.findById('students', id) ||
        FallbackDb.findOne('students', { admissionNumber: id });
      if (canManageStatus) statusHistory = student?.statusHistory;
      if (student) student = enrichStudent(student);
      if (student && !student.userDetails) {
        student.userDetails = {
          _id: student._id || student.id,
          username: (student.admissionNumber || '').toLowerCase(),
          email: student.email,
          role: 'student',
          isActive: student.status !== 'inactive',
          lastLogin: student.lastLogin,
          loginHistory: student.loginHistory || [],
        };
      }
      if (student?.user) {
        const account = FallbackDb.findById('users', student.user);
        if (account?.schoolId === req.schoolId) {
          const { id, _id, username, email, role, isActive, lastLogin, loginHistory } = account;
          student.userDetails = { id, _id, username, email, role, isActive, lastLogin, loginHistory };
        }
      }
    } else {
      student = await Student.findById(id)
        .select(canManageStatus ? '+statusHistory' : '')
        .populate(
          'user',
          'username email role isActive lastLogin loginHistory forcePasswordChange'
        )
        .populate('parentId')
        .lean();
      if (canManageStatus) statusHistory = student?.statusHistory;
      if (student) student = enrichStudent(student);
      if (student && !student.userDetails) {
        student.userDetails = {
          _id: student._id || student.id,
          username: (student.admissionNumber || '').toLowerCase(),
          email: student.email,
          role: 'student',
          isActive: student.status !== 'inactive' && isStudentVisible(student),
          lastLogin: student.lastLogin,
          loginHistory: student.loginHistory || [],
        };
      }
    }

    if (!student) {
      return sendNotFound(res, 'Student not found');
    }

    if (student.schoolId && student.schoolId !== req.schoolId) return sendNotFound(res, 'Student not found');
    if (normalizeRole(req.user?.role) === 'student' &&
        String(student._id || student.id) !== String(req.user.profileId || req.user.userId)) {
      return sendNotFound(res, 'Student not found');
    }

    const scope = getAcademicScope();
    const canReadHeldProfile = student.status === 'hold' && !['student', 'parent'].includes(normalizeRole(req.user?.role));
    if (isStudentUnavailable(student) && !canManageStatus && !canReadHeldProfile && !scope?.readOnly) {
      return sendNotFound(res, 'Student not found');
    }
    if (scope && !scope.legacy) {
      const enrollment = await findScopedEnrollment(req, student._id || student.id);
      if (enrollment) {
        student = enrichStudent({ ...student, class: enrollment.className,
          section: enrollment.sectionName,
          sessionId: enrollment.sessionId, academicYear: enrollment.sessionName,
          rollNumber: enrollment.rollNumber, currentClassRoomId: enrollment.classRoomId,
          status: enrollment.promotionStatus === 'passout' ? 'Passout' : scope.readOnly ? 'active' : student.status,
        });
      } else if (!scope.readOnly && isStudentUnavailable(student) && (canManageStatus || canReadHeldProfile)) {
        student.needsPlacement = canManageStatus && Boolean(scope.grades.length);
      } else if (!scope.readOnly && String(student.sessionId || '') === String(scope.sessionId) && isStudentVisible(student)) {
        // Student directly linked to the active session (e.g. created prior to session range initialization)
      } else {
        return sendNotFound(res, 'Student has no enrollment in the selected academic session.');
      }
    }
    student = await resolveStudentFileUrls(student);
    if (isStudentUnavailable(student) && student.userDetails) student.userDetails.isActive = false;
    if (canManageStatus && statusHistory?.length) student.statusHistory = statusHistory;
    return res.json({ success: true, student });
  } catch (error) {
    return sendError(res, 'Server error', 500, error);
  }
};

/**
 * Retrieve audit log activity and login history for a student.
 *
 * @route GET /api/students/:id/activity
 */
export const getStudentActivity = async (req, res) => {
  try {
    const { id } = req.params;
    const logs = await getRecordActivity('students', id);
    let loginHistory = [];

    const student =
      checkFallback() || !mongoose.Types.ObjectId.isValid(id)
        ? FallbackDb.findById('students', id) ||
          FallbackDb.findOne('students', { admissionNumber: id })
        : await Student.findById(id).populate('user', 'loginHistory lastLogin');

    if (student) {
      loginHistory = student.loginHistory || [];
      if (!loginHistory.length && student.user) {
        const user = checkFallback() ? FallbackDb.findById('users', student.user) : student.user;
        loginHistory = user?.loginHistory || [];
      }
    }

    return res.json({ success: true, logs, loginHistory });
  } catch (error) {
    return sendError(res, 'Server error', 500, error);
  }
};

/**
 * Dispatch 6-digit email OTP for student verification.
 *
 * @route POST /api/students/send-email-otp
 */
export const sendStudentEmailOtp = async (req, res) => {
  try {
    const { email, name } = req.body;
    if (!email || !email.trim()) {
      return sendBadRequest(res, 'Email address is required');
    }

    const normalizedEmail = normalizeEmail(email);
    if (!isValidEmail(normalizedEmail) || /[,;<>"\s]/.test(normalizedEmail)) {
      return sendBadRequest(res, 'Please provide a valid email address');
    }

    await issueStudentEmailCode({
      schoolId: req.user.schoolId,
      email: normalizedEmail,
      name: (name || 'Student').trim(),
    });

    return res.json({
      success: true,
      message: `A 6-digit verification code was sent to ${normalizedEmail}`,
      email: normalizedEmail,
    });
  } catch (error) {
    return sendError(res, error.message || 'Failed to send verification code', error.statusCode || 500);
  }
};

/**
 * Verify 6-digit student email OTP and persist verification status if studentId provided.
 *
 * @route POST /api/students/verify-email-otp
 */
export const verifyStudentEmailOtp = async (req, res) => {
  try {
    const { email, otp, studentId } = req.body;
    if (!email || !otp) {
      return sendBadRequest(res, 'Email address and 6-digit verification code are required');
    }

    const normalizedEmail = normalizeEmail(email);
    const enteredOtp = String(otp).trim();

    const schoolId = req.user.schoolId;
    const fallback = checkFallback();
    const filter = { _id: studentId, schoolId, email: normalizedEmail };
    if (studentId && ((!fallback && !mongoose.Types.ObjectId.isValid(studentId)) ||
      !(fallback ? FallbackDb.findOne('students', filter) : await Student.exists(filter)))) {
      return sendNotFound(res, 'Student with that email address not found.');
    }
    if (!/^\d{6}$/.test(enteredOtp) || !await consumeStudentEmailCode({ schoolId, email: normalizedEmail, otp: enteredOtp })) {
      return sendBadRequest(res, 'Invalid or expired verification code. Please request a new code.');
    }
    if (studentId) {
      if (fallback) {
        const match = FallbackDb.findOne('students', filter);
        if (!match) return sendNotFound(res, 'Student email address changed.');
        const updated = FallbackDb.update('students', studentId, { isEmailVerified: true });
        if (updated?.user && FallbackDb.findOne('users', { _id: updated.user, schoolId, email: normalizedEmail })) {
          FallbackDb.update('users', updated.user, { isEmailVerified: true });
        }
      } else {
        const student = await Student.findOneAndUpdate(
          filter,
          { isEmailVerified: true },
          { new: true }
        );
        if (!student) return sendNotFound(res, 'Student email address changed.');
        if (student.user) {
          await User.updateOne({ _id: student.user, schoolId, email: normalizedEmail }, { isEmailVerified: true });
        }
      }
    }

    return res.json({
      success: true,
      isEmailVerified: true,
      message: 'Student email verified successfully!',
    });
  } catch (error) {
    return sendError(res, error.message || 'Failed to verify email code', 500, error);
  }
};

/**
 * Create and register a single student record and linked parent/user accounts.
 *
 * @route POST /api/students
 */
export const createStudent = async (req, res) => {
  try {
    if (req.body.isLegacyStudent !== undefined && !isStudentLegacyValue(req.body.isLegacyStudent)) {
      return sendBadRequest(res, 'Legacy student must be true or false');
    }
    const payload = await buildStudentPayload(req.body, req);
    let password = req.body.password;
    if (!password || password.length < 6) {
      password = generateRandomPassword();
    }

    if (!payload.name) payload.name = `Student ${payload.admissionNumber}`;
    if (!payload.contactNumber) payload.contactNumber = '';
    if (!payload.parentName) payload.parentName = `Guardian of ${payload.name}`;
    if (!payload.parentContact) payload.parentContact = payload.contactNumber;
    if (payload.parentEmail && !isValidEmail(payload.parentEmail)) {
      return sendBadRequest(res, 'Enter a valid parent email address');
    }

    if (!payload.aadhaarNumber || !payload.aadhaarNumber.trim()) {
      return sendBadRequest(res, 'Aadhaar number is mandatory for student registration');
    }
    if (!payload.photo || !payload.photo.trim()) {
      return sendBadRequest(
        res,
        'Student photo (1MB or less) is mandatory for student registration'
      );
    }
    if (!payload.aadhaarDocument || !payload.aadhaarDocument.trim()) {
      return sendBadRequest(
        res,
        'Aadhaar PDF document (1MB or less) is mandatory for student registration'
      );
    }

    if (req.body.confirmPassword !== undefined && password !== req.body.confirmPassword) {
      return sendBadRequest(res, 'Password and confirm password do not match');
    }

    if (checkFallback()) {
      const duplicateStudent =
        FallbackDb.findOne('students', {
          admissionNumber: payload.admissionNumber,
        }) || FallbackDb.findOne('students', { email: payload.email });
      if (duplicateStudent) {
        return res.status(409).json({
          success: false,
          message: 'Student admission number or email already exists',
        });
      }

      const existingUser =
        FallbackDb.findOne('users', { email: payload.email }) ||
        FallbackDb.findOne('users', { admissionNumber: payload.admissionNumber });
      if (existingUser) {
        const linkedStudent = FallbackDb.findOne('students', {
          user: existingUser.id || existingUser._id,
        });
        if (linkedStudent || existingUser.role !== 'student') {
          return res.status(409).json({
            success: false,
            message: 'Student admission number or email already exists',
          });
        }
        FallbackDb.delete('users', existingUser.id || existingUser._id);
      }

      const parentEmail = payload.parentEmail ||
        (payload.parentContact ? normalizeEmail(`${payload.parentContact}@parent.school.local`) : '');
      let parent =
        (payload.parentContact ? FallbackDb.findOne('parents', { phone: payload.parentContact }) : null) ||
        (payload.parentEmail ? FallbackDb.findOne('parents', { email: payload.parentEmail }) : null);

      if (!parent && (parentEmail || payload.parentContact)) {
        const existingParentUser =
          (parentEmail ? FallbackDb.findOne('users', { email: parentEmail }) : null) ||
          (payload.parentContact ? FallbackDb.findOne('users', {
            username: `par_${payload.parentContact}`,
          }) : null);
        if (existingParentUser) {
          return res.status(409).json({
            success: false,
            message: `Parent email (${parentEmail}) or contact username is already registered to another user account.`,
          });
        }
      }

      const studentRecord = await createEnrolledStudent(req, {
        ...payload,
        password,
        tempPassword: password,
        role: 'student',
      });

      const { parentId } = await createOrLinkParent(payload, studentRecord.id, password);
      if (parentId) studentRecord.parentId = parentId;

      await logActivity({
        userId: req.user?._id || req.user?.id,
        action: 'CREATE',
        module: 'students',
        recordId: studentRecord.id,
        details: `Created student ${payload.name}`,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
      });

      return res.status(201).json({
        success: true,
        message: 'Student and login credentials processed successfully',
        student: enrichStudent(studentRecord),
        accountCreated: {
          admissionNumber: payload.admissionNumber,
          email: payload.email,
          temporaryPassword: password,
        },
      });
    }

    const existingStudent = await Student.findOne({
      admissionNumber: payload.admissionNumber,
    });
    if (existingStudent) {
      return res.status(409).json({
        success: false,
        message: `Admission number ${payload.admissionNumber} is already in use.`,
      });
    }

    const emailConflict = await Student.findOne({ email: payload.email });
    if (emailConflict) {
      return res.status(409).json({
        success: false,
        message: `Email ${payload.email} is already registered to another student.`,
      });
    }

    // Students are stored exclusively in Student collection
    const studentRecord = await createEnrolledStudent(req, {
      ...payload,
      password,
      tempPassword: password,
      role: 'student',
      schoolId: req.schoolId || req.user?.schoolId || payload.schoolId || 'IQRA_P01001',
    });

    try {
      await createOrLinkParent(payload, studentRecord._id, password);
    } catch (_pErr) {
      console.warn('createOrLinkParent non-blocking warning:', _pErr.message);
    }

    await logActivity({
      userId: req.user?._id,
      action: 'CREATE',
      module: 'students',
      recordId: studentRecord._id,
      details: `Created student ${payload.name}`,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    return res.status(201).json({
      success: true,
      message: 'Student and login credentials processed successfully',
      student: enrichStudent(studentRecord),
      accountCreated: {
        admissionNumber: payload.admissionNumber,
        email: payload.email,
        temporaryPassword: password,
      },
    });
  } catch (error) {
    return sendError(res, error.message || 'Server error', error.statusCode || 500, error);
  }
};

/**
 * Update student profile information and synchronized user credentials.
 *
 * @route PUT /api/students/:id
 */
export const updateStudent = async (req, res) => {
  try {
    const { id } = req.params;
    if (req.body.isLegacyStudent !== undefined && !isStudentLegacyValue(req.body.isLegacyStudent)) {
      return sendBadRequest(res, 'Legacy student must be true or false');
    }
    const updateData = { ...req.body, ...postedAddress(req.body), ...postedAddress(req.body, 'guardianAddress', { name: 'Guardian address' }) };
    if (isStudentUnavailable(updateData)) return sendBadRequest(res, 'Use Change Status on the student profile.');
    for (const key of Object.keys(updateData)) {
      if (key.startsWith('$') || ['statusVersion', 'statusHistory', 'refreshToken'].includes(key.split('.')[0])) {
        delete updateData[key];
      }
    }
    if (updateData.isLegacyStudent !== undefined) {
      updateData.isLegacyStudent = isLegacyStudent(updateData.isLegacyStudent);
    }
    delete updateData.password;
    delete updateData.confirmPassword;
    if (updateData.email) updateData.email = normalizeEmail(updateData.email);
    if (Object.hasOwn(updateData, 'parentEmail')) {
      const cleanParentEmail = normalizeEmail(updateData.parentEmail);
      if (cleanParentEmail && !isValidEmail(cleanParentEmail)) {
        return sendBadRequest(res, 'Enter a valid parent email address');
      }
      updateData.parentEmail = cleanParentEmail;
    }
    if (Object.hasOwn(updateData, 'parentName')) {
      updateData.parentName = String(updateData.parentName || '').trim();
    }
    if (Object.hasOwn(updateData, 'parentContact')) {
      updateData.parentContact = String(updateData.parentContact || '').trim();
    }
    if (updateData.admissionNumber) {
      updateData.admissionNumber = normalizeAdmissionNumber(updateData.admissionNumber);
    }

    const matchedClass = resolveClass(
      updateData.class || updateData.className
    );
    const matchedSection = resolveSection(
      updateData.section || updateData.sectionName
    );
    delete updateData.classId;
    delete updateData.sectionId;
    delete updateData.className;
    delete updateData.sectionName;
    delete updateData.classDetails;
    delete updateData.sectionDetails;

    if (matchedClass) {
      updateData.class = matchedClass.name;
    }
    if (matchedSection) {
      updateData.section = matchedSection.name;
    }

    if (updateData.firstName || updateData.lastName) {
      updateData.name = `${updateData.firstName || ''} ${updateData.lastName || ''}`.trim();
    }

    const existingFileRecord = (updateData.imagesRef || Object.hasOwn(updateData, 'photo') || updateData.AdharRef ||
      Object.hasOwn(updateData, 'aadhaarDocument') || Object.hasOwn(updateData, 'documents'))
      ? await readProcurement(req).get('students', id) : null;
    if (!existingFileRecord && (updateData.imagesRef || Object.hasOwn(updateData, 'photo') || updateData.AdharRef || Object.hasOwn(updateData, 'aadhaarDocument') || Object.hasOwn(updateData, 'documents'))) return sendNotFound(res, 'Student not found');
    if (updateData.imagesRef || Object.hasOwn(updateData, 'photo')) {
      const pUrl = storedFileValue(updateData.imagesRef?.img || updateData.photo, updateData.imagesRef?.id || updateData.photoId);
      const pId =
        getStoredFileId(pUrl) || updateData.imagesRef?.id || updateData.photoId || (pUrl ? `img_${Date.now()}` : '');
      validateManagedReference(req, pUrl, 'school-erp/students/photos', [existingFileRecord.photo, existingFileRecord.imagesRef?.id, existingFileRecord.imagesRef?.img]);
      updateData.photo = pUrl;
      updateData.imagesRef = { id: pId, originalName: updateData.imagesRef?.originalName || '', img: pUrl };
    }
    if (updateData.AdharRef || Object.hasOwn(updateData, 'aadhaarDocument')) {
      const aUrl = storedFileValue(updateData.AdharRef?.pdf || updateData.aadhaarDocument, updateData.AdharRef?.id || updateData.aadhaarDocId);
      const aId =
        getStoredFileId(aUrl) || updateData.AdharRef?.id || updateData.aadhaarDocId || (aUrl ? `doc_${Date.now()}` : '');
      validateManagedReference(req, aUrl, 'school-erp/students/aadhaar', [existingFileRecord.aadhaarDocument, existingFileRecord.AdharRef?.id, existingFileRecord.AdharRef?.pdf]);
      updateData.aadhaarDocument = aUrl;
      updateData.AdharRef = { id: aId, originalName: updateData.AdharRef?.originalName || '', pdf: aUrl };
    }

    if (Object.hasOwn(updateData, 'documents')) updateData.documents = normalizeStudentDocuments(req, updateData.documents, existingFileRecord.documents);

    if (updateData.isEmailVerified !== undefined) {
      updateData.isEmailVerified = Boolean(updateData.isEmailVerified);
    }
    if (Object.hasOwn(updateData, 'email')) {
      const existingEmailRecord =
        existingFileRecord ||
        (await readProcurement(req).get('students', id)) ||
        (checkFallback() ? FallbackDb.findOne('students', { admissionNumber: id }) : null);
      if (
        existingEmailRecord &&
        updateData.email !== normalizeEmail(existingEmailRecord.email) &&
        !Object.hasOwn(req.body || {}, 'isEmailVerified')
      ) {
        updateData.isEmailVerified = false;
      }
    }
    if (updateData.admissionDate && updateData.joiningDate === undefined) {
      updateData.joiningDate = updateData.admissionDate;
    } else if (updateData.joiningDate && updateData.admissionDate === undefined) {
      updateData.admissionDate = updateData.joiningDate;
    }
    if (updateData.transferCertificateNumber) {
      updateData.transferCertificateNumber = String(updateData.transferCertificateNumber).trim().toUpperCase();
    }
    delete updateData.permissions;

    let updatedRecord = null;

    if (checkFallback() || !mongoose.Types.ObjectId.isValid(id)) {
      const existing = await readProcurement(req).get('students', id);
      if (!existing) return sendNotFound(res, 'Student not found');
      if (isStudentUnavailable(existing)) return sendError(res, 'Use Change Status on the student profile.', 409);
      updatedRecord =
        (await updateEnrolledStudent(req, id, updateData)) || FallbackDb.update('students', id, updateData) ||
        FallbackDb.findOne('students', { admissionNumber: id });
      if (updatedRecord?.user) {
        FallbackDb.update('users', updatedRecord.user, {
          username: updatedRecord.admissionNumber.toLowerCase(),
          admissionNumber: updatedRecord.admissionNumber,
          email: updatedRecord.email,
          name: updatedRecord.name,
          isActive: updatedRecord.status === 'active',
          isEmailVerified: Boolean(updatedRecord.isEmailVerified),
        });
      }
    } else {
      updatedRecord = (await updateEnrolledStudent(req, id, updateData)) ||
        await Student.findOneAndUpdate({ _id: id, ...studentVisibilityFilter }, updateData, { new: true, runValidators: true });
      if (updatedRecord?.user) {
        await User.findByIdAndUpdate(updatedRecord.user, {
          username: updatedRecord.admissionNumber.toLowerCase(),
          admissionNumber: updatedRecord.admissionNumber,
          email: updatedRecord.email,
          name: updatedRecord.name,
          isActive: updatedRecord.status === 'active',
          forcePasswordChange: updatedRecord.forcePasswordChange,
          accountExpiryDate: updatedRecord.accountExpiryDate,
          loginRestriction: updatedRecord.loginRestriction,
          twoFactorEnabled: updatedRecord.twoFactorEnabled,
          isEmailVerified: Boolean(updatedRecord.isEmailVerified),
        });
      }
    }

    if (!updatedRecord) {
      return sendNotFound(res, 'Student not found');
    }

    updatedRecord = await syncStudentParentOnUpdate(updatedRecord, updateData);

    await logActivity({
      userId: req.user?._id || req.user?.id,
      action: 'UPDATE',
      module: 'students',
      recordId: id,
      details: `Updated student ${updatedRecord.name}`,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    return res.json({
      success: true,
      message: 'Student updated successfully',
      student: enrichStudent(updatedRecord),
    });
  } catch (error) {
    return sendError(res, error.message || 'Server error', error.statusCode || 500, error);
  }
};

/**
 * Deactivate student status.
 *
 * @route PATCH /api/students/:id/deactivate
 */
export const deactivateStudent = async (req, res) => {
  req.body.status = 'inactive';
  return updateStudent(req, res);
};

export async function updateStudentStatus(req, res) {
  try {
    const result = await changeStudentStatus(req, req.params.id, req.body || {});
    return sendSuccess(res, 'Student status updated.', result);
  } catch (error) {
    return sendError(res, error.statusCode ? error.message : 'Student status could not be updated.',
      error.statusCode || 500, error);
  }
}

/**
 * Reset student account password.
 *
 * @route POST /api/students/:id/reset-password
 */
export const resetStudentPassword = async (req, res) => {
  try {
    const { id } = req.params;
    const password = req.body.generateRandomPassword
      ? generateRandomPassword()
      : req.body.password || req.body.newPassword;
    if (!password || password.length < 6) {
      return sendBadRequest(res, 'Password must be at least 6 characters');
    }

    const student =
      checkFallback() || !mongoose.Types.ObjectId.isValid(id)
        ? FallbackDb.findById('students', id) ||
          FallbackDb.findOne('students', { admissionNumber: id })
        : await Student.findById(id);
    if (!student) {
      return sendNotFound(res, 'Student not found');
    }

    if (checkFallback()) {
      FallbackDb.update('students', student.id || student._id, {
        password,
        tempPassword: password,
        forcePasswordChange: Boolean(req.body.forcePasswordChange),
        failedLoginAttempts: 0,
        lockUntil: null,
      });
    } else {
      student.password = password;
      student.tempPassword = password;
      student.forcePasswordChange = Boolean(req.body.forcePasswordChange);
      student.failedLoginAttempts = 0;
      student.lockUntil = null;
      await student.save();
    }

    return res.json({
      success: true,
      message: 'Student password reset successfully',
      account: {
        admissionNumber: student.admissionNumber,
        email: student.email,
        temporaryPassword: password,
      },
    });
  } catch (error) {
    return sendError(res, error.message || 'Server error', error.statusCode || 500, error);
  }
};

/**
 * Permanently delete student and linked user records.
 *
 * @route DELETE /api/students/:id
 */
export const deleteStudent = async (req, res) => {
  try {
    const { id } = req.params;
    let success = false;
    let studentName = '';

    if (checkFallback() || !mongoose.Types.ObjectId.isValid(id)) {
      const student =
        FallbackDb.findById('students', id) ||
        FallbackDb.findOne('students', { admissionNumber: id });
      if (student) {
        studentName = student.name;
        if (student.user) FallbackDb.delete('users', student.user);
        success = FallbackDb.delete('students', student.id || id);
      }
    } else {
      const student = await Student.findById(id);
      if (student) {
        studentName = student.name;
        await User.deleteMany({
          $or: [
            ...(student.user && mongoose.Types.ObjectId.isValid(student.user) ? [{ _id: student.user }] : []),
            ...(student.email ? [{ email: student.email }] : []),
            ...(student.admissionNumber ? [{ admissionNumber: student.admissionNumber }] : []),
            { profileId: id },
          ],
        }).catch(() => null);
        await Student.findByIdAndDelete(id);
        success = true;
      }
    }

    if (!success) {
      return sendNotFound(res, 'Student not found');
    }

    await logActivity({
      userId: req.user?._id || req.user?.id,
      action: 'DELETE',
      module: 'students',
      recordId: id,
      details: `Deleted student ${studentName}`,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    return res.json({
      success: true,
      message: 'Student and linked user account deleted successfully',
    });
  } catch (error) {
    return sendError(res, 'Server error', 500, error);
  }
};

/**
 * Bulk delete multiple students.
 *
 * @route POST /api/students/bulk-delete
 */
export const bulkDeleteStudents = async (req, res) => {
  try {
    const { ids = [] } = req.body;
    if (!ids.length) {
      return sendBadRequest(res, 'No student IDs provided');
    }

    let deleted = 0;
    for (const id of ids) {
      if (checkFallback() || !mongoose.Types.ObjectId.isValid(id)) {
        const student =
          FallbackDb.findById('students', id) ||
          FallbackDb.findOne('students', { admissionNumber: id });
        if (student) {
          if (student.user) FallbackDb.delete('users', student.user);
          if (FallbackDb.delete('students', student.id || id)) deleted++;
        }
      } else {
        const student = await Student.findById(id);
        if (student) {
          if (student.user && mongoose.Types.ObjectId.isValid(student.user)) {
            await User.findByIdAndDelete(student.user);
          }
          await Student.findByIdAndDelete(id);
          deleted++;
        }
      }
    }

    await logActivity({
      userId: req.user?._id || req.user?.id,
      action: 'BULK',
      module: 'students',
      details: `Bulk deleted ${deleted} students`,
      ipAddress: req.ip,
      metadata: { ids },
    });

    return res.json({
      success: true,
      message: `${deleted} students deleted`,
      deleted,
    });
  } catch (error) {
    return sendError(res, 'Server error', 500, error);
  }
};

/**
 * Promote selected students to a target class.
 *
 * @route POST /api/students/bulk-promote
 */
export const bulkPromoteStudents = async (req, res) => {
  try {
    const { ids = [], class: rawClassAlias, className: rawClass, section: rawSectionAlias, sectionName: rawSection } = req.body;
    const targetClassRaw = rawClassAlias || rawClass;
    const targetSectionRaw = rawSectionAlias || rawSection;
    const targetClass = normalizeClassName(targetClassRaw) || targetClassRaw;
    const targetSection = targetSectionRaw ? normalizeSectionName(targetSectionRaw) || targetSectionRaw : '';
    if (getAcademicScope()?.grades.length && ids.length && targetClass) {
      for (const id of ids) await updateEnrolledStudent(req, id, { class: targetClass, ...(targetSection && { section: targetSection }) });
      return res.json({ success: true, promoted: ids.length, message: 'Student placements updated.' });
    }
    if (!ids.length || !targetClass) {
      return sendBadRequest(res, 'Student IDs and target class are required');
    }

    let promoted = 0;
    const update = {
      class: targetClass,
      ...(targetSection ? { section: targetSection } : {}),
    };

    for (const id of ids) {
      if (checkFallback()) {
        const student = await readProcurement(req).get('students', id);
        if (student && isStudentVisible(student) && FallbackDb.update('students', id, update)) promoted++;
      } else {
        const result = await Student.findOneAndUpdate({ _id: id, ...studentVisibilityFilter }, update);
        if (result) promoted++;
      }
    }

    await logActivity({
      userId: req.user?._id || req.user?.id,
      action: 'BULK',
      module: 'students',
      details: `Promoted ${promoted} students to class ${targetClass}`,
      ipAddress: req.ip,
      metadata: { ids, class: targetClass, section: targetSection },
    });

    return res.json({
      success: true,
      message: `${promoted} students promoted`,
      promoted,
    });
  } catch (error) {
    return sendError(res, 'Server error', 500, error);
  }
};

/**
 * Export student roster to CSV format.
 *
 * @route GET /api/students/export
 */
export const exportStudents = async (req, res) => {
  try {
    const rawStudents = (await scopedStudentRoster(req)) || (checkFallback()
      ? (await readProcurement(req).find('students')).filter(isStudentVisible)
      : await Student.find(studentVisibilityFilter).select(studentRosterFields).populate('parentId', 'email').lean());
    let students = rawStudents;
    if (checkFallback()) {
      students = rawStudents.map((s) => ({
        ...s,
        parentId: s.parentId && typeof s.parentId !== 'object'
          ? FallbackDb.findById('parents', s.parentId)
          : s.parentId,
      }));
    } else {
      const missingParentIds = [...new Set(
        rawStudents
          .filter((s) => !s.parentEmail && s.parentId && typeof s.parentId !== 'object' && mongoose.Types.ObjectId.isValid(String(s.parentId)))
          .map((s) => String(s.parentId))
      )];
      if (missingParentIds.length) {
        const parents = await Parent.find({ _id: { $in: missingParentIds } }).select('email').lean();
        const byParentId = new Map(parents.map((p) => [String(p._id), p]));
        students = rawStudents.map((s) => (
          s.parentEmail || !s.parentId || typeof s.parentId === 'object'
            ? s
            : { ...s, parentId: byParentId.get(String(s.parentId)) || s.parentId }
        ));
      }
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename=students.csv');
    return res.send(studentRosterCsv(students));
  } catch (error) {
    return sendError(res, 'Server error', 500, error);
  }
};

/**
 * Retrieve credentials for display/print by administrator.
 *
 * @route GET /api/students/:id/credentials
 */
export const getStudentCredentials = async (req, res) => {
  try {
    const { id } = req.params;
    let student = null;
    let userRecord = null;

    if (checkFallback() || !mongoose.Types.ObjectId.isValid(id)) {
      student =
        FallbackDb.findById('students', id) ||
        FallbackDb.findOne('students', { admissionNumber: id });
      if (student?.user) {
        userRecord = FallbackDb.findById('users', student.user);
      }
    } else {
      student = await Student.findById(id);
      if (student?.user) {
        userRecord = await User.findById(student.user);
      }
    }

    const username = userRecord?.username || student?.admissionNumber || id;
    const email =
      userRecord?.email || student?.email || `${String(username).toLowerCase()}@school.local`;

    let password =
      student?.tempPassword ||
      userRecord?.tempPassword ||
      (student?.password && !student.password.startsWith('$2') ? student.password : '') ||
      '';

    if (password.startsWith('$2a$') || password.startsWith('$2b$')) {
      password = student?.tempPassword || userRecord?.tempPassword || '';
    }

    return res.json({
      success: true,
      credentials: {
        username,
        email,
        password,
        name: student?.name || username,
        admissionNumber: student?.admissionNumber || username,
      },
    });
  } catch (error) {
    return sendError(res, 'Server error', 500, error);
  }
};

/**
 * Bulk import multiple student records from structured array.
 *
 * @route POST /api/students/bulk-import
 */
export const bulkImportStudents = async (req, res) => {
  try {
    const { students } = req.body || {};
    if (!Array.isArray(students) || students.length === 0) {
      return sendBadRequest(res, 'No student data provided for import');
    }

    let successCount = 0;
    const errors = [];

    const useFallback = checkFallback();
    const store = readProcurement(req);
    const school = getSchool(req);
    let activeSession = getAcademicScope()?.session;
    if (!activeSession) {
      if (useFallback) {
        const sessions = await store.find('academicSessions');
        activeSession = sessions.find((session) => session.isCurrent) || sessions[0];
      } else {
        activeSession = await AcademicSession.findOne({ isCurrent: true }).lean()
          || await AcademicSession.findOne().sort({ startDate: -1 }).lean();
      }
    }

    const activeSessionId = activeSession?._id || activeSession?.id;
    for (let i = 0; i < students.length; i++) {
      const raw = students[i];
      try {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new Error('Invalid student row.');
        }
        const first = String(raw.firstName || raw.name || '').trim();
        const last = String(raw.lastName || '').trim();
        const invalidName = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/u;
        if (!/[\p{L}\p{N}]/u.test(first) || invalidName.test(first) || invalidName.test(last)) {
          throw new Error('Enter a valid student name.');
        }
        const trailers = ['firstname', 'first name', 'total', 'subtotal', 'classname', 'sectionname', 'classid', 'sectionid', 'students', 'summary', 'count'];
        const lowerFirst = first.toLowerCase();
        if (trailers.includes(lowerFirst) || (!last && lowerFirst.startsWith('cls-'))) {
          throw new Error('Remove the repeated header or summary row.');
        }
        if (raw.isLegacyStudent !== undefined && !isStudentLegacyValue(raw.isLegacyStudent)) {
          throw new Error('Legacy student must be true or false.');
        }

        const payload = await buildStudentPayload({
          ...raw,
          academicYear: activeSession?.sessionName || raw.academicYear,
          sessionId: activeSessionId || raw.sessionId,
        }, req);
        if (payload.parentEmail && !isValidEmail(payload.parentEmail)) {
          throw new Error('parentEmail must be a valid email address.');
        }
        const conflictingEmail = useFallback
          ? await store.one('students', { email: payload.email }) ||
            FallbackDb.find('users').some((record) => getSchool(record) === school && record.email === payload.email)
          : await Student.exists({ email: payload.email }) || await User.exists({ email: payload.email });
        if (conflictingEmail) {
          throw new Error('This student email is already registered.');
        }
        const password = typeof raw.password === 'string' && raw.password.length >= 6
          ? raw.password
          : generateSecurePassword('Std@');
        const studentRecord = await createEnrolledStudent(req, { ...payload, password, tempPassword: password, role: 'student' });
        if (payload.parentContact || payload.parentEmail) {
          try { await createOrLinkParent(payload, studentRecord._id || studentRecord.id, password); }
          catch (error) { console.warn('Could not link parent account:', error.message); }
        }
        successCount++;
      } catch (err) {
        errors.push({
          index: i,
          name: raw?.firstName || raw?.name || `Row ${i + 1}`,
          error: err.code === 11000 ? 'A student with these details already exists. Check the directory before retrying.' : err.message,
        });
      }
    }

    await logActivity({
      userId: req.user?._id || req.user?.id,
      action: 'BULK',
      module: 'students',
      details: `Bulk imported ${successCount} students`,
      ipAddress: req.ip,
      metadata: { total: students.length, successCount, errorCount: errors.length },
    });

    return res.json({
      success: true,
      count: successCount,
      total: students.length,
      errors,
      message: `Successfully imported ${successCount} out of ${students.length} students.${errors.length ? ` (${errors.length} failed)` : ''}`,
    });
  } catch (error) {
    return sendError(res, 'Bulk import failed', 500, error);
  }
};

/**
 * Remove corrupted students and their linked user accounts
 * (e.g. records created with null bytes / binary characters during raw xlsx import)
 *
 * @route POST /api/students/clean-corrupted
 */
export const cleanCorruptedStudents = async (req = {}, res = null) => {
  try {
    let deletedCount = 0;

    // Check FallbackDb first
    const fallbackStudents = FallbackDb.find('students') || [];
    const corruptedFallback = fallbackStudents.filter(
      (s) =>
        /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/.test(s.firstName || '') ||
        /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/.test(s.name || '') ||
        /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/.test(s.parentName || '') ||
        (s.className === 'N/A' && s.class === 'N/A' && s.rollNumber > 1000)
    );
    corruptedFallback.forEach((s) => {
      FallbackDb.delete('students', s.id || s._id);
      if (s.user) FallbackDb.delete('users', s.user);
      deletedCount++;
    });

    // Check MongoDB
    if (!checkFallback()) {
      const isCorruptedStr = (str) => {
        if (!str || typeof str !== 'string') return false;
        return /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/.test(str);
      };

      // Query students and inspect in JavaScript to avoid any database regex engine incompatibilities
      const candidates = await Student.find({})
        .select('_id user firstName name parentName className class rollNumber admissionNumber')
        .lean();

      const corruptedStudents = candidates.filter(
        (s) =>
          isCorruptedStr(s.firstName) ||
          isCorruptedStr(s.name) ||
          isCorruptedStr(s.parentName) ||
          (s.className === 'N/A' && s.class === 'N/A' && s.rollNumber > 1000)
      );

      if (corruptedStudents.length > 0) {
        const studentIds = corruptedStudents.map((s) => s._id);
        const userIds = corruptedStudents.map((s) => s.user).filter(Boolean);
        const admissionNumbers = corruptedStudents.map((s) => s.admissionNumber).filter(Boolean);

        await User.deleteMany({
          $or: [
            { _id: { $in: userIds } },
            { profileId: { $in: studentIds } },
            { admissionNumber: { $in: admissionNumbers } },
            { username: { $in: admissionNumbers.map((a) => a.toLowerCase()) } },
          ],
        });

        await StudentSessionHistory.deleteMany({
          $or: [
            { studentId: { $in: studentIds } },
            { admissionNumber: { $in: admissionNumbers } },
          ],
        });

        const delRes = await Student.deleteMany({ _id: { $in: studentIds } });
        deletedCount += delRes.deletedCount || studentIds.length;
      }

      // Remove all legacy student and parent records from User collection
      await User.deleteMany({ role: { $in: ['student', 'parent'] } });

      // Backfill password on any students currently in Student collection without a password
      const studentsMissingPassword = await Student.find({
        $or: [
          { password: { $exists: false } },
          { password: null },
          { password: '' },
        ],
      });
      for (const st of studentsMissingPassword) {
        const fallbackPw = st.tempPassword || generateRandomPassword();
        st.password = fallbackPw;
        st.tempPassword = fallbackPw;
        await st.save();
      }

      // Also clean any orphaned User records that have binary characters in name/username
      const candidateUsers = await User.find({}).lean();
      const corruptedUserIds = candidateUsers
        .filter((u) => isCorruptedStr(u.name) || isCorruptedStr(u.username))
        .map((u) => u._id);

      if (corruptedUserIds.length > 0) {
        await User.deleteMany({ _id: { $in: corruptedUserIds } });
      }
    }

    if (res) {
      return res.json({
        success: true,
        deletedCount,
        message: `Successfully cleaned up ${deletedCount} corrupted student records.`,
      });
    }
    return deletedCount;
  } catch (error) {
    if (res) return sendError(res, error.message || 'Failed to clean corrupted records', 500, error);
    console.error('cleanCorruptedStudents error:', error);
    return 0;
  }
};

// ─── PROMOTE / DEMOTE STUDENTS (Bulk Whole School, Class-wise, or Individual) ───

const CLASS_ORDER = CLASS_ENUM;

/**
 * Determine the next class in the academic progression sequence.
 *
 * @param {string} currentClass - Current class name.
 * @returns {string} Target promoted class enum or 'Passout'.
 */
const getNextClass = (currentClass) => {
  if (!currentClass) return 'CLASS_1';
  const normalized = normalizeClassName(String(currentClass).split(' - ')[0].trim());
  const idx = normalized ? CLASS_ORDER.indexOf(normalized) : -1;
  if (idx === -1) return 'CLASS_1';
  if (idx === CLASS_ORDER.length - 1) return 'Passout';
  return CLASS_ORDER[idx + 1];
};

/**
 * Determine the previous class in the academic progression sequence.
 *
 * @param {string} currentClass - Current class name.
 * @param {string} status - Current student status.
 * @returns {string} Target demoted class enum.
 */
const getPrevClass = (currentClass, status) => {
  if (status === 'Passout' || currentClass === 'Passout') return 'CLASS_12';
  if (!currentClass) return 'NURSERY';
  const normalized = normalizeClassName(String(currentClass).split(' - ')[0].trim());
  const idx = normalized ? CLASS_ORDER.indexOf(normalized) : -1;
  if (idx <= 0) return CLASS_ORDER[0];
  return CLASS_ORDER[idx - 1];
};

/**
 * Promote or demote students across institution, class, or individual selection.
 *
 * @route POST /api/students/promote
 */
export const promoteStudents = async (req, res) => {
  try {
    const {
      mode = 'whole_school',
      action = 'promote',
      sourceClass = '',
      studentIds = [],
      targetSession = '',
    } = req.body;

    const isPromote = action === 'promote';
    const scope = getAcademicScope();
    if (scope?.grades.length) {
      if (mode === 'whole_school') throw academicError('Use the session upgrade preview to promote the whole school.', 409);
      if (targetSession && targetSession !== scope.session.sessionName) throw academicError('Use whole-school rollover to move students between sessions.', 409);
      const roster = await scopedStudentRoster(req);
      const grade = resolveClass(sourceClass);
      const eligible = roster.filter((student) => student.status === 'active' && (mode === 'class_wise'
        ? grade && (student.class || student.className) === grade.name : mode === 'individual' && studentIds.map(String).includes(String(student._id || student.id))));
      const moved = [];
      for (const student of eligible) {
        const currentGrade = student.class || student.className;
        const position = scope.grades.findIndex((item) => item.name === currentGrade);
        const next = position >= 0 && scope.grades[position + (isPromote ? 1 : -1)];
        if (!next) continue;
        await updateEnrolledStudent(req, student._id || student.id, { class: next.name });
        moved.push({ studentId: student._id || student.id, name: student.name, from: currentGrade, to: next.name });
      }
      return res.json({ success: true, updatedCount: moved.length, logs: moved });
    }
    let updatedCount = 0;
    const updateLogs = [];

    if (checkFallback()) {
      let allStudents = FallbackDb.find('students') || [];

      allStudents = allStudents.map((s) => {
        if (s.schoolId !== req.schoolId || isStudentUnavailable(s)) return s;
        let shouldUpdate = false;
        if (mode === 'whole_school') {
          shouldUpdate = true;
        } else if (mode === 'class_wise') {
          const sClass = String(s.class || s.className || '')
            .split(' - ')[0]
            .trim();
          shouldUpdate =
            sClass.toLowerCase() === String(sourceClass).split(' - ')[0].trim().toLowerCase();
        } else if (mode === 'individual') {
          shouldUpdate = studentIds.includes(String(s.id)) || studentIds.includes(String(s._id));
        }

        if (shouldUpdate) {
          const currentCls = normalizeClassName(s.class || s.className) || s.class || s.className || 'CLASS_1';
          const newCls = isPromote ? getNextClass(currentCls) : getPrevClass(currentCls, s.status);
          const isPassout = newCls === 'Passout';

          updatedCount++;
          updateLogs.push({ studentId: s.id || s._id, name: s.name, from: currentCls, to: newCls });

          return {
            ...s,
            class: isPassout ? currentCls : newCls,
            status: isPassout
              ? 'Passout'
              : isPromote && s.status === 'Passout'
                ? 'Passout'
                : 'active',
            academicYear: targetSession || s.academicYear,
            promotionHistory: [
              ...(s.promotionHistory || []),
              {
                fromClass: currentCls,
                toClass: newCls,
                action: isPassout ? 'passout' : action,
                sessionName: targetSession,
                promotedAt: new Date().toISOString(),
                promotedBy: req.user?.name || 'admin',
              },
            ],
          };
        }
        return s;
      });

      FallbackDb.updateAll('students', allStudents);

      await logActivity({
        userId: req.user?._id || req.user?.id,
        action: isPromote ? 'PROMOTE' : 'DEMOTE',
        module: 'students',
        details: `${isPromote ? 'Promoted' : 'Demoted'} ${updatedCount} students (${mode})`,
        ipAddress: req.ip,
      });

      return res.json({
        success: true,
        updatedCount,
        message: `Successfully ${isPromote ? 'promoted' : 'demoted'} ${updatedCount} student(s)!`,
        logs: updateLogs,
      });
    }

    // MongoDB Mode
    const activeSession = await AcademicSession.findOne({ isCurrent: true }).lean();

    let query = {};
    if (mode === 'class_wise') {
      const clsName = String(sourceClass).split(' - ')[0].trim();
      query = {
        $or: [
          { className: { $regex: new RegExp(`^${clsName}`, 'i') } },
          { class: { $regex: new RegExp(`^${clsName}`, 'i') } },
        ],
      };
    } else if (mode === 'individual') {
      query = { _id: { $in: studentIds } };
    }

    const students = await Student.find({ ...query, ...studentVisibilityFilter });

    for (const student of students) {
      const currentCls = normalizeClassName(student.class || student.className) || student.class || student.className || 'CLASS_1';
      const newCls = isPromote
        ? getNextClass(currentCls)
        : getPrevClass(currentCls, student.status);
      const isPassout = newCls === 'Passout';

      student.class = isPassout ? currentCls : newCls;
      student.status = isPassout
        ? 'Passout'
        : isPromote && student.status === 'Passout'
          ? 'Passout'
          : 'active';
      if (targetSession) student.academicYear = targetSession;

      student.promotionHistory = student.promotionHistory || [];
      student.promotionHistory.push({
        fromClass: currentCls,
        toClass: newCls,
        action: isPassout ? 'passout' : action,
        sessionName: targetSession || activeSession?.sessionName || '',
        sessionId: activeSession?._id || null,
        promotedAt: new Date(),
        promotedBy: req.user?.name || 'admin',
      });

      await student.save();

      if (activeSession) {
        await StudentSessionHistory.findOneAndUpdate(
          { studentId: student._id, status: 'active' },
          {
            status: 'completed',
            completedAt: new Date(),
            completedBy: req.user?.name || 'admin',
            action: isPassout ? 'passout' : action,
          }
        );

        if (!isPassout) {
          await StudentSessionHistory.findOneAndUpdate(
            { studentId: student._id, sessionId: activeSession._id },
            {
              studentId: student._id,
              studentName: student.name,
              admissionNumber: student.admissionNumber,
              sessionId: activeSession._id,
              sessionName: activeSession.sessionName,
              className: newCls,
              sectionName: student.section || student.sectionName || '',
              rollNumber: student.rollNumber,
              action: 'promoted',
              status: 'active',
              enrolledAt: new Date(),
              enrolledBy: req.user?.name || 'admin',
            },
            { upsert: true, new: true }
          );
        }
      }

      updatedCount++;
      updateLogs.push({ studentId: student._id, name: student.name, from: currentCls, to: newCls });
    }

    await logActivity({
      userId: req.user?._id || req.user?.id,
      action: isPromote ? 'PROMOTE' : 'DEMOTE',
      module: 'students',
      details: `${isPromote ? 'Promoted' : 'Demoted'} ${updatedCount} students (${mode})`,
      ipAddress: req.ip,
    });

    return res.json({
      success: true,
      updatedCount,
      message: `Successfully ${isPromote ? 'promoted' : 'demoted'} ${updatedCount} student(s)!`,
      logs: updateLogs,
    });
  } catch (error) {
    return sendError(res, error.message || 'Promotion operation failed', error.statusCode || 500, error);
  }
};

/**
 * Rollback student promotions enacted within the configured hour window.
 *
 * @route POST /api/students/rollback-promotion
 */
export const rollbackPromotion = async (req, res) => {
  try {
    if (getAcademicScope()?.grades.length) throw academicError('Completed session upgrades are protected.', 409);
    const { maxHours = 24 } = req.body;
    const cutoffTime = new Date(Date.now() - maxHours * 60 * 60 * 1000);
    let revertedCount = 0;
    const revertLogs = [];

    if (checkFallback()) {
      let allStudents = FallbackDb.find('students') || [];

      allStudents = allStudents.map((s) => {
        const history = s.promotionHistory || [];
        if (s.schoolId !== req.schoolId || isStudentUnavailable(s)) return s;
        if (!history.length) return s;

        const lastEntry = history[history.length - 1];
        const entryTime = new Date(lastEntry.promotedAt);

        if (entryTime >= cutoffTime && lastEntry.action !== 'rolled_back') {
          revertedCount++;
          const prevClass = normalizeClassName(lastEntry.fromClass) || lastEntry.fromClass || 'CLASS_1';

          revertLogs.push({
            studentId: s.id || s._id,
            name: s.name,
            from: s.class || s.className,
            revertedTo: prevClass,
          });

          return {
            ...s,
            class: prevClass,
            status: 'active',
            promotionHistory: [
              ...history.slice(0, -1),
              {
                ...lastEntry,
                action: 'rolled_back',
                rolledBackAt: new Date().toISOString(),
                rolledBackBy: req.user?.name || 'admin',
              },
            ],
          };
        }
        return s;
      });

      if (revertedCount > 0) {
        FallbackDb.updateAll('students', allStudents);
      }

      await logActivity({
        userId: req.user?._id || req.user?.id,
        action: 'ROLLBACK_PROMOTION',
        module: 'students',
        details: `Rolled back promotion for ${revertedCount} students within ${maxHours}h window`,
        ipAddress: req.ip,
      });

      return res.json({
        success: true,
        revertedCount,
        message:
          revertedCount > 0
            ? `Successfully rolled back promotion for ${revertedCount} student(s) to previous state!`
            : `No student promotions found within the last ${maxHours} hours to rollback.`,
        logs: revertLogs,
      });
    }

    // MongoDB Mode
    const students = await Student.find({
      'promotionHistory.promotedAt': { $gte: cutoffTime },
      ...studentVisibilityFilter,
    });

    for (const student of students) {
      const history = student.promotionHistory || [];
      if (!history.length) continue;

      const lastEntry = history[history.length - 1];
      const entryTime = new Date(lastEntry.promotedAt);

      if (entryTime >= cutoffTime && lastEntry.action !== 'rolled_back') {
        revertedCount++;
        const prevClass = normalizeClassName(lastEntry.fromClass) || lastEntry.fromClass || 'CLASS_1';

        student.class = prevClass;
        student.status = 'active';

        lastEntry.action = 'rolled_back';
        lastEntry.rolledBackAt = new Date();
        lastEntry.rolledBackBy = req.user?.name || 'admin';

        await student.save();
        revertLogs.push({
          studentId: student._id,
          name: student.name,
          from: student.class,
          revertedTo: prevClass,
        });
      }
    }

    await logActivity({
      userId: req.user?._id || req.user?.id,
      action: 'ROLLBACK_PROMOTION',
      module: 'students',
      details: `Rolled back promotion for ${revertedCount} students within ${maxHours}h window`,
      ipAddress: req.ip,
    });

    return res.json({
      success: true,
      revertedCount,
      message:
        revertedCount > 0
          ? `Successfully rolled back promotion for ${revertedCount} student(s) to previous state!`
          : `No student promotions found within the last ${maxHours} hours to rollback.`,
      logs: revertLogs,
    });
  } catch (error) {
    return sendError(res, error.message || 'Rollback operation failed', 500, error);
  }
};

/**
 * Check if recent promotions are eligible for rollback.
 *
 * @route GET /api/students/promotion-status
 */
export const getPromotionStatus = async (req, res) => {
  try {
    const maxHours = 24;
    const cutoffMs = Date.now() - maxHours * 60 * 60 * 1000;
    const cutoffTime = new Date(cutoffMs);
    let activePromotionsCount = 0;

    if (checkFallback()) {
      const allStudents = FallbackDb.find('students') || [];
      allStudents.forEach((s) => {
        const history = s.promotionHistory || [];
        history.forEach((entry) => {
          const rawDate = entry.promotedAt || entry.createdAt;
          const entryMs = rawDate ? new Date(rawDate).getTime() : 0;
          if (
            !isNaN(entryMs) &&
            entryMs >= cutoffMs &&
            entry.action !== 'rolled_back' &&
            entry.action !== 'demote'
          ) {
            activePromotionsCount++;
          }
        });
      });

      return res.json({
        success: true,
        canRollback: activePromotionsCount > 0,
        activePromotionsCount,
      });
    }

    const activePromotionsCountMongo = await Student.countDocuments({
      promotionHistory: {
        $elemMatch: {
          promotedAt: { $gte: cutoffTime },
          action: { $nin: ['rolled_back', 'demote'] },
        },
      },
    });

    return res.json({
      success: true,
      canRollback: activePromotionsCountMongo > 0,
      activePromotionsCount: activePromotionsCountMongo,
    });
  } catch (error) {
    return sendError(res, 'Failed to get promotion status', 500, error);
  }
};

/**
 * Upload student photo or Aadhaar document to AWS S3.
 *
 * @route POST /api/students/upload-file
 */
export const uploadStudentFile = async (req, res) => {
  try {
    if (!req.file) {
      return sendBadRequest(res, 'No file uploaded');
    }

    if (req.file.size > 1024 * 1024) {
      return sendBadRequest(res, 'File size must not exceed 1MB');
    }

    const isPdf =
      req.file.mimetype === 'application/pdf' ||
      (req.file.originalname && req.file.originalname.toLowerCase().endsWith('.pdf'));

    const uploadType = req.body.type || (isPdf ? 'aadhaar' : 'photo');
    const folder =
      uploadType === 'photo' ? 'school-erp/students/photos' : uploadType === 'document' ? 'school-erp/students/documents' : 'school-erp/students/aadhaar';

    if (!['photo', 'aadhaar', 'document'].includes(uploadType) || (uploadType !== 'document' && (uploadType === 'photo') === isPdf)) {
      return sendBadRequest(res, 'Choose the correct file type.');
    }
    const file = await uploadManagedFile(req, folder, req.file, isPdf ? 'application/pdf' : req.file.mimetype);
    const ref = { id: file.id, originalName: file.originalName };
    return res.json({
      success: true,
      message: 'File uploaded successfully',
      ...file,
      type: uploadType,
      imagesRef: uploadType === 'photo' ? ref : undefined,
      AdharRef: uploadType === 'aadhaar' ? ref : undefined,
      ref,
    });
  } catch (error) {
    return sendError(res, error.message || 'Failed to upload student file', error.statusCode || 500);
  }
};

/**
 * Retrieve uploaded student document or photo by ID.
 *
 * @route GET /api/students/files/:fileId
 */
export const getStudentFileById = async (req, res) => {
  try {
    const { fileId } = req.params;
    if (!fileId) {
      return sendBadRequest(res, 'File ID is required');
    }

    let fileUrl = null;
    let fileType = 'image';

    if (checkFallback()) {
      const allStudents = (FallbackDb.find('students') || []).filter((student) => !student.schoolId || student.schoolId === req.schoolId);
      const studentWithPhoto = allStudents.find(
        (s) => s.imagesRef?.id === fileId || s.photoId === fileId
      );
      if (studentWithPhoto) {
        fileUrl = studentWithPhoto.imagesRef?.img || studentWithPhoto.photo;
        fileType = 'image';
      } else {
        const studentWithDoc = allStudents.find(
          (s) => s.AdharRef?.id === fileId || s.aadhaarRef?.id === fileId
        );
        if (studentWithDoc) {
          fileUrl = studentWithDoc.AdharRef?.pdf || studentWithDoc.aadhaarDocument;
          fileType = 'pdf';
        }
      }
    } else {
      const studentWithPhoto = await Student.findOne({
        $or: [{ 'imagesRef.id': fileId }, { photo: fileId }],
      });
      if (studentWithPhoto) {
        fileUrl = studentWithPhoto.imagesRef?.img || studentWithPhoto.photo;
        fileType = 'image';
      } else {
        const studentWithDoc = await Student.findOne({
          $or: [{ 'AdharRef.id': fileId }, { aadhaarDocument: fileId }],
        });
        if (studentWithDoc) {
          fileUrl = studentWithDoc.AdharRef?.pdf || studentWithDoc.aadhaarDocument;
          fileType = 'pdf';
        }
      }
    }

    if (fileUrl && (getStoredFileId(fileId) || getStoredFileId(fileUrl))) {
      try {
        fileUrl = await getPresignedUrl(getStoredFileId(fileId) || getStoredFileId(fileUrl), 3600);
      } catch (err) {
        // Presigned fallback
      }
    }

    if (!fileUrl) {
      return sendNotFound(res, `File not found for ID: ${fileId}`);
    }

    if (req.query.redirect === 'true' || req.headers.accept?.includes('image/')) {
      return res.redirect(fileUrl);
    }

    return res.json({
      success: true,
      id: fileId,
      url: fileUrl,
      type: fileType,
      imagesRef: fileType === 'image' ? { id: fileId, img: fileUrl } : undefined,
      AdharRef: fileType === 'pdf' ? { id: fileId, pdf: fileUrl } : undefined,
    });
  } catch (error) {
    return sendError(res, error.message || 'Server error', error.statusCode || 500, error);
  }
};

// Background one-time purge of legacy student and parent records from User collection
setTimeout(async () => {
  try {
    if (!checkFallback() && mongoose.connection.readyState === 1) {
      await User.deleteMany({ role: { $in: ['student', 'parent'] } });
    }
  } catch (_e) {
    // Non-blocking cleanup
  }
}, 3000);
