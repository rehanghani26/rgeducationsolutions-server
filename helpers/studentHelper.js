// 1. External packages
import mongoose from 'mongoose';

// 2. Configuration
import { checkFallback } from '../config/db.js';
import {
  getStoredFileId,
  resolveFileUrl,
  storedFileValue,
  validateManagedReference,
} from '../config/s3.js';

// 3. Models
import AcademicSession from '../models/AcademicSession.js';
import Parent from '../models/Parent.js';
import Student from '../models/Student.js';
import User from '../models/User.js';

// 4. Services
import { FallbackDb } from '../services/dbFallback.js';
import { getSchool, readProcurement } from '../services/procurementStore.js';

// 5. Utilities
import {
  formatClassName,
  formatSectionName,
  gradeByValue,
  normalizeClassName,
  normalizeSectionName,
} from '../utils/academicClass.js';
import { getAcademicScope } from '../utils/academicScope.js';
import { logActivity } from '../utils/activityLogger.js';
import { postedAddress } from '../utils/address.js';
import { formatFullName, normalizeEmail, realParentEmail } from '../utils/commonUtil.js';
import { isStudentUnavailable, isStudentVisible } from '../utils/studentStatus.js';
import {
  cleanText,
  currentAcademicYear,
  getStudentRecordId,
  isLegacyStudent,
  normalizeAdmissionNumber,
} from '../utils/studentUtil.js';
import tenantContext from '../utils/tenantContext.js';

export const PHOTO_FOLDER = 'school-erp/students/photos';
export const AADHAAR_FOLDER = 'school-erp/students/aadhaar';
export const DOCUMENT_FOLDER = 'school-erp/students/documents';

export const STUDENT_SEARCH_FIELDS = [
  'name',
  'admissionNumber',
  'rollNumber',
  'email',
  'parentName',
  'contactNumber',
];

const INVALID_CLASS_VALUES = ['N/A', 'null', 'undefined'];

// Note: JavaScript uses `//` for inline comments; `#` is invalid comment syntax in JS.

// Checks whether a student id requires FallbackDb lookup.
export const shouldUseFallbackForId = (id) =>
  checkFallback() || !mongoose.Types.ObjectId.isValid(id);

// Resolves a canonical section descriptor from a string or object.
export const resolveSection = (val) => {
  if (!val) return null;
  const target = typeof val === 'object' ? val.name || '' : val;
  if (!target || INVALID_CLASS_VALUES.includes(target)) return null;
  const canonical = normalizeSectionName(target);
  return canonical ? { name: canonical, label: formatSectionName(canonical) } : null;
};

// Resolves a canonical class descriptor using active academic scope when present.
export const resolveClass = (val) => {
  const scopedGrade = gradeByValue(getAcademicScope()?.grades || [], val);
  if (scopedGrade) return scopedGrade;
  if (!val) return null;
  const target = typeof val === 'object' ? val.name || '' : val;
  if (!target || INVALID_CLASS_VALUES.includes(target)) return null;
  const canonical = normalizeClassName(target);
  return canonical ? { name: canonical, label: formatClassName(canonical) } : null;
};

// Looks up a student by ID (or admission number in fallback mode).
export const findStudentByIdOrAdmission = async (id) => {
  if (shouldUseFallbackForId(id)) {
    return (
      FallbackDb.findById('students', id) || FallbackDb.findOne('students', { admissionNumber: id })
    );
  }
  return Student.findById(id);
};

// Builds default userDetails object when no populated account document exists.
export const buildDefaultUserDetails = (student, checkVisibility = false) => ({
  _id: student._id || student.id,
  username: (student.admissionNumber || '').toLowerCase(),
  email: student.email || '',
  role: 'student',
  isActive: student.status !== 'inactive' && (!checkVisibility || isStudentVisible(student)),
  lastLogin: student.lastLogin,
  loginHistory: student.loginHistory || [],
});

// Logs a student module audit entry using request metadata.
export const recordStudentActivity = (req, action, details, recordId = '', metadata) =>
  logActivity({
    userId: req.user?._id || req.user?.id,
    action,
    module: 'students',
    ...(recordId ? { recordId } : {}),
    details,
    ipAddress: req.ip,
    userAgent: req.headers?.['user-agent'],
    ...(metadata ? { metadata } : {}),
  });

// Normalizes uploaded supporting student documents and validates tenant ownership.
export const normalizeStudentDocuments = (req, documents, previous = []) => {
  const prevRefs = previous.flatMap((item) => [item.id, item.url]);
  return (Array.isArray(documents) ? documents : []).map((document) => {
    const id = getStoredFileId(document.id || document.url);
    validateManagedReference(req, id, DOCUMENT_FOLDER, prevRefs);
    return {
      ...document,
      id,
      originalName: document.originalName || '',
      url: id ? '' : document.url || '',
    };
  });
};

export const resolveManagedFileField = (req, value, ref, folder, urlKey, previous = []) => {
  const storedValue = storedFileValue(value, ref?.id);
  validateManagedReference(req, storedValue, folder, previous);
  const id = getStoredFileId(storedValue) || ref?.id || '';
  return {
    value: storedValue,
    ref: {
      id,
      originalName: ref?.originalName || '',
      [urlKey]: storedValue,
    },
  };
};

// Fetches the active academic session for bulk import operations.
export const getActiveAcademicSession = async (store) => {
  const scopedSession = getAcademicScope()?.session;
  if (scopedSession) return scopedSession;

  if (checkFallback()) {
    const sessions = await store.find('academicSessions');
    return sessions.find((session) => session.isCurrent) || sessions[0] || null;
  }

  return (
    (await AcademicSession.findOne({ isCurrent: true }).lean()) ||
    (await AcademicSession.findOne().sort({ startDate: -1 }).lean())
  );
};

// Generates the next globally unique sequential admission number: STD-YYYY-XXXX.
export const getNextAdmissionNumber = async (req) => {
  const year = new Date().getFullYear();
  const prefix = `STD-${year}-`;
  const pattern = new RegExp(`^STD-${year}-\\d{4}$`);
  let lastNum = 0;

  if (checkFallback()) {
    const nums = (await readProcurement(req).find('students'))
      .map((student) => student.admissionNumber)
      .filter((id) => pattern.test(id || ''))
      .map((id) => Number(id.replace(prefix, '')))
      .filter((num) => !Number.isNaN(num));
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

// Permanently deletes a single student and its linked user account.
export const deleteSingleStudent = async (id, deleteByIdentifiers = false) => {
  if (shouldUseFallbackForId(id)) {
    const student = await findStudentByIdOrAdmission(id);
    if (!student) return { deleted: false, studentName: '' };
    if (student.user) FallbackDb.delete('users', student.user);
    const deleted = FallbackDb.delete('students', student.id || id);
    return { deleted, studentName: student.name || '' };
  }

  const student = await Student.findById(id);
  if (!student) return { deleted: false, studentName: '' };

  if (deleteByIdentifiers) {
    await User.deleteMany({
      $or: [
        ...(student.user && mongoose.Types.ObjectId.isValid(student.user)
          ? [{ _id: student.user }]
          : []),
        ...(student.email ? [{ email: student.email }] : []),
        ...(student.admissionNumber ? [{ admissionNumber: student.admissionNumber }] : []),
        { profileId: id },
      ],
    }).catch(() => null);
  } else if (student.user && mongoose.Types.ObjectId.isValid(student.user)) {
    await User.findByIdAndDelete(student.user);
  }

  await Student.findByIdAndDelete(id);
  return { deleted: true, studentName: student.name || '' };
};

// Gets the next sequential roll number for a class, section, and academic year.
export const getNextRollNumber = async (classEnum, sectionEnum, academicYear) => {
  if (!classEnum || !sectionEnum) {
    return Math.floor(1000 + Math.random() * 9000);
  }

  if (checkFallback()) {
    const existing = FallbackDb.find('students').filter(
      (student) =>
        student.class === classEnum &&
        student.section === sectionEnum &&
        (!student.academicYear || student.academicYear === academicYear) &&
        student.rollNumber != null
    );
    const maxRoll = existing.length
      ? Math.max(...existing.map((student) => Number(student.rollNumber) || 0))
      : 0;
    return maxRoll + 1;
  }
  //  comments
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

// Resolves student photo and Aadhaar file references for API responses.
export const resolveStudentFileUrls = async (student) => {
  if (!student) return student;

  const photoKey = student.imagesRef?.id || '';
  const aadhaarKey = student.AdharRef?.id || '';
  const photoSource = photoKey.startsWith(`${PHOTO_FOLDER}/`) ? photoKey : student.photo || '';
  const aadhaarSource = aadhaarKey.startsWith(`${AADHAAR_FOLDER}/`)
    ? aadhaarKey
    : student.aadhaarDocument || '';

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
      id: getStoredFileId(photoSource) || photoKey,
      img: photoUrl,
    },
    AdharRef: {
      ...student.AdharRef,
      id: getStoredFileId(aadhaarSource) || aadhaarKey,
      pdf: aadhaarUrl,
    },
  };
};

// Enriches a student document with canonical class, section, parent, and user metadata.
export const enrichStudent = (stud) => {
  if (!stud) return null;
  const {
    permissions: _legacyPermissions,
    statusHistory: _statusHistory,
    refreshToken: _refreshToken,
    classId: _classId,
    sectionId: _sectionId,
    className: _className,
    sectionName: _sectionName,
    classDetails: _classDetails,
    sectionDetails: _sectionDetails,
    ...student
  } = stud.toObject ? stud.toObject() : stud;

  const matchedClass = resolveClass(student.class);
  const matchedSection = resolveSection(student.section);

  const canonicalClass = matchedClass
    ? matchedClass.name
    : student.class && !INVALID_CLASS_VALUES.includes(student.class)
      ? student.class
      : '';
  const canonicalSection = matchedSection
    ? matchedSection.name
    : student.section && !INVALID_CLASS_VALUES.includes(student.section)
      ? student.section
      : '';

  const resolvedParent = student.parentId
    ? typeof student.parentId === 'object'
      ? student.parentId
      : FallbackDb.findById('parents', student.parentId)
    : null;

  return {
    ...student,
    isLegacyStudent: isLegacyStudent(student.isLegacyStudent),
    parentEmail: realParentEmail(student.parentEmail) || realParentEmail(resolvedParent?.email),
    class: canonicalClass,
    section: canonicalSection,
    user: student.user || {
      _id: student._id || student.id,
      username: (student.admissionNumber || '').toLowerCase(),
      email: student.email || '',
      role: 'student',
      isActive: student.status !== 'inactive',
    },
    parentDetails: resolvedParent,
  };
};

// Keeps linked parent details synchronized when parent fields change on a student.
export const syncStudentParentOnUpdate = async (studentRecord, updateData) => {
  const parentTouched = ['parentEmail', 'parentContact', 'parentName'].some((field) =>
    Object.hasOwn(updateData, field)
  );
  if (!studentRecord || !parentTouched) return studentRecord;

  const studentId = getStudentRecordId(studentRecord);
  const existingParentId =
    studentRecord.parentId?._id || studentRecord.parentId?.id || studentRecord.parentId;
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

  if (shouldUseFallbackForId(studentId)) {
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

// Sanitizes and normalizes incoming student update payload fields.
export const sanitizeStudentUpdateData = (body) => {
  const updateData = {
    ...body,
    ...postedAddress(body),
    ...postedAddress(body, 'guardianAddress', { name: 'Guardian address' }),
  };

  if (isStudentUnavailable(updateData)) {
    return { updateData, error: 'Use Change Status on the student profile.' };
  }

  for (const key of Object.keys(updateData)) {
    if (
      key.startsWith('$') ||
      ['statusVersion', 'statusHistory', 'refreshToken'].includes(key.split('.')[0])
    ) {
      delete updateData[key];
    }
  }

  delete updateData.password;
  delete updateData.confirmPassword;
  delete updateData.permissions;
  delete updateData.classId;
  delete updateData.sectionId;
  delete updateData.className;
  delete updateData.sectionName;
  delete updateData.classDetails;
  delete updateData.sectionDetails;

  if (updateData.isLegacyStudent !== undefined) {
    updateData.isLegacyStudent = isLegacyStudent(updateData.isLegacyStudent);
  }
  if (updateData.email) updateData.email = normalizeEmail(updateData.email);
  if (Object.hasOwn(updateData, 'parentName')) {
    updateData.parentName = cleanText(updateData.parentName);
  }
  if (Object.hasOwn(updateData, 'parentContact')) {
    updateData.parentContact = cleanText(updateData.parentContact);
  }
  if (updateData.admissionNumber) {
    updateData.admissionNumber = normalizeAdmissionNumber(updateData.admissionNumber);
  }
  if (updateData.isEmailVerified !== undefined) {
    updateData.isEmailVerified = Boolean(updateData.isEmailVerified);
  }
  if (updateData.transferCertificateNumber) {
    updateData.transferCertificateNumber = cleanText(
      updateData.transferCertificateNumber
    ).toUpperCase();
  }

  const matchedClass = resolveClass(updateData.class);
  const matchedSection = resolveSection(updateData.section);
  if (matchedClass) updateData.class = matchedClass.name;
  if (matchedSection) updateData.section = matchedSection.name;

  if (updateData.firstName || updateData.lastName) {
    updateData.name = `${updateData.firstName || ''} ${updateData.lastName || ''}`.trim();
  }

  if (updateData.admissionDate && updateData.joiningDate === undefined) {
    updateData.joiningDate = updateData.admissionDate;
  } else if (updateData.joiningDate && updateData.admissionDate === undefined) {
    updateData.admissionDate = updateData.joiningDate;
  }

  return { updateData, error: '' };
};

// Links an existing parent or creates a new parent record during student onboarding.
export const createOrLinkParent = async (payload, studentId) => {
  const explicitEmail = normalizeEmail(payload.parentEmail);
  const cleanPhone = String(payload.parentContact || '').trim();
  const cleanName = cleanText(payload.parentName) || `Guardian of ${payload.name || 'Student'}`;
  const parentEmail =
    explicitEmail || (cleanPhone ? normalizeEmail(`${cleanPhone}@parent.school.local`) : '');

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
      parent = FallbackDb.update('parents', getStudentRecordId(parent), patch) || parent;
    }
    const parentRefId = getStudentRecordId(parent);
    FallbackDb.update('students', studentId, { parentId: parentRefId });
    return { parentId: parentRefId, parentAccount: null };
  }

  const orClauses = [];
  if (cleanPhone) orClauses.push({ phone: cleanPhone });
  if (explicitEmail) orClauses.push({ email: explicitEmail });
  let parent = await Parent.findOne({ $or: orClauses });

  if (!parent) {
    if (!cleanPhone) return { parentId: null, parentAccount: null };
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

// Constructs and normalizes a new student payload with generated identifiers.
export const buildStudentPayload = async (data, req) => {
  const photoFile = resolveManagedFileField(req, data.photo, data.imagesRef, PHOTO_FOLDER, 'img');
  const aadhaarFile = resolveManagedFileField(
    req,
    data.aadhaarDocument,
    data.AdharRef,
    AADHAAR_FOLDER,
    'pdf'
  );

  const admissionNumber = await getNextAdmissionNumber(req);
  const matchedClass = resolveClass(data.class);
  const matchedSection = resolveSection(data.section || 'SECTION_A');
  const resolvedClass = matchedClass ? matchedClass.name : null;
  const resolvedSection = matchedSection ? matchedSection.name : null;
  const academicYear = data.academicYear || currentAcademicYear();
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
    dob: data.dob || undefined,
    bloodGroup: data.bloodGroup || undefined,
    class: resolvedClass,
    section: resolvedSection,
    contactNumber: cleanText(data.contactNumber),
    alternatePhone: cleanText(data.alternatePhone),
    ...postedAddress(data),
    parentName: data.parentName || `Guardian of ${name}`,
    parentContact: cleanText(data.parentContact),
    parentEmail: normalizeEmail(data.parentEmail),
    aadhaarNumber: data.aadhaarNumber ? String(data.aadhaarNumber).trim() : '',
    photo: photoFile.value,
    aadhaarDocument: aadhaarFile.value,
    imagesRef: photoFile.ref,
    AdharRef: aadhaarFile.ref,
    joiningDate: data.joiningDate || new Date(),
    admissionDate: data.admissionDate || new Date(),
    isLegacyStudent: isLegacyStudent(data.isLegacyStudent),
    admissionType: data.admissionType || 'New Admission',
    previousSchoolName: cleanText(data.previousSchoolName),
    previousClass: cleanText(data.previousClass),
    previousBoard: cleanText(data.previousBoard),
    transferCertificateNumber: cleanText(data.transferCertificateNumber).toUpperCase(),
    transferCertificateDate: data.transferCertificateDate || null,
    enrollmentStatus: data.enrollmentStatus || 'Enrolled',
    houseName: cleanText(data.houseName),
    studentCategory: cleanText(data.studentCategory) || 'General',
    nationality: cleanText(data.nationality) || 'Indian',
    motherTongue: cleanText(data.motherTongue) || 'Hindi',
    mediumOfInstruction: cleanText(data.mediumOfInstruction) || 'English',
    studentType: cleanText(data.studentType) || 'Day Scholar',
    specialEducationNeeds: cleanText(data.specialEducationNeeds) || 'None',
    careerInterest: cleanText(data.careerInterest),
    fatherName: cleanText(data.fatherName),
    fatherOccupation: cleanText(data.fatherOccupation),
    fatherOrganization: cleanText(data.fatherOrganization),
    motherName: cleanText(data.motherName),
    motherContact: cleanText(data.motherContact),
    motherOccupation: cleanText(data.motherOccupation),
    guardianRelation: cleanText(data.guardianRelation),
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
