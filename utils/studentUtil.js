// 1. Utilities
import { CLASS_ENUM } from '../constants/index.js';
import { formatClassName, normalizeClassName } from './academicClass.js';
import { exportAddressColumns } from './address.js';
import { dateOnly, realParentEmail, recordsToCsv } from './commonUtil.js';

const INVALID_TEXT_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/u;
const CLASS_ORDER = CLASS_ENUM;

// Note: JavaScript uses `//` for inline comments; `#` is reserved syntax and invalid here.

// Returns trimmed string value or empty string.
export const cleanText = (value) => (typeof value === 'string' ? value.trim() : '');

// Returns true when value represents a legacy student flag.
export const isLegacyStudent = (value) => value === true || value === 'true';

// Returns true when value is a valid boolean or boolean string for legacy flag.
export const isStudentLegacyValue = (value) => [true, false, 'true', 'false'].includes(value);

// Extracts record identifier from Mongo or fallback documents.
export const getStudentRecordId = (record) => String(record?._id || record?.id || '');

// Standardizes admission number to trimmed uppercase format.
export const normalizeAdmissionNumber = (admissionNumber = '') =>
  cleanText(admissionNumber).toUpperCase();

// Returns true when value contains control or replacement characters.
export const isCorruptedString = (value) =>
  typeof value === 'string' && INVALID_TEXT_PATTERN.test(value);

// Returns current academic year string in YYYY-YY format.
export function currentAcademicYear(now = new Date()) {
  const start = now.getFullYear() - Number(now.getMonth() < 3);
  return `${start}-${String(start + 1).slice(-2)}`;
}

// Builds canonical Mongo class filter regex for a resolved class enum.
export const buildClassRegex = (className) => {
  const label = formatClassName(className);
  return new RegExp(`^(?:${className}|${label})$`, 'i');
};

// Checks whether a student record contains corrupted binary import data.
export const isCorruptedStudent = (student) =>
  isCorruptedString(student?.firstName) ||
  isCorruptedString(student?.name) ||
  isCorruptedString(student?.parentName) ||
  (student?.class === 'N/A' && student?.rollNumber > 1000);

// Determines the next class in progression order, or Passout after the final class.
export const getNextClass = (currentClass) => {
  if (!currentClass) return 'CLASS_1';
  const normalized = normalizeClassName(String(currentClass).split(' - ')[0].trim());
  const idx = normalized ? CLASS_ORDER.indexOf(normalized) : -1;
  if (idx === -1) return 'CLASS_1';
  if (idx === CLASS_ORDER.length - 1) return 'Passout';
  return CLASS_ORDER[idx + 1];
};

// Determines the previous class in progression order.
export const getPrevClass = (currentClass, status) => {
  if (status === 'Passout' || currentClass === 'Passout') return 'CLASS_12';
  if (!currentClass) return 'NURSERY';
  const normalized = normalizeClassName(String(currentClass).split(' - ')[0].trim());
  const idx = normalized ? CLASS_ORDER.indexOf(normalized) : -1;
  if (idx <= 0) return CLASS_ORDER[0];
  return CLASS_ORDER[idx - 1];
};

const rosterColumns = [
  ['Name', 'name'],
  ['Admission Number', 'admissionNumber'],
  ['Roll Number', 'rollNumber'],
  ['Class', 'class'],
  ['Section', 'section'],
  ['Student Email', 'email'],
  ['Parent', 'parentName'],
  ['Parent Contact', 'parentContact'],
  [
    'Parent Email',
    'parentEmail',
    (_, student) => realParentEmail(student?.parentEmail) || realParentEmail(student?.parentId?.email),
  ],
  ['Phone', 'contactNumber'],
  ...exportAddressColumns.map(([label, readValue]) => [
    label,
    'addressDetails',
    (_, student) => readValue(student),
  ]),
  ['Status', 'status'],
  ['Admission Date', 'admissionDate', dateOnly],
  ['Admission Type', 'admissionType'],
  ['Enrollment Status', 'enrollmentStatus'],
  ['House', 'houseName'],
  ['Category', 'studentCategory'],
  ['Student Type', 'studentType'],
  ['Mother Name', 'motherName'],
  ['Mother Phone', 'motherContact'],
  ['Created', 'createdAt'],
  ['Legacy Student', 'isLegacyStudent', isLegacyStudent],
  ['Joining Date', 'joiningDate', dateOnly],
  ['Father Name', 'fatherName'],
];

export const studentRosterFields = [
  ...new Set([...rosterColumns.map(([, key]) => key), 'address', 'addressDetails', 'parentId']),
].join(' ');

// Serializes student records into CSV format.
export function studentRosterCsv(students) {
  return recordsToCsv(
    rosterColumns.map(([label, key, format]) => [
      label,
      (student) => (format ? format(student[key], student) : student[key]),
    ]),
    students
  );
}

// Compares two student records on a sort field in the given direction.
export const compareStudentField = (a, b, sortField, sortDir) => {
  const av = a[sortField];
  const bv = b[sortField];
  if (av == null && bv == null) return 0;
  if (av == null) return 1;
  if (bv == null) return -1;
  if (
    av instanceof Date ||
    bv instanceof Date ||
    sortField === 'createdAt' ||
    sortField === 'updatedAt'
  ) {
    return (new Date(av).getTime() - new Date(bv).getTime()) * sortDir;
  }
  if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * sortDir;
  return String(av).localeCompare(String(bv)) * sortDir;
};

// Parses combined class/section query strings (e.g. "Class 5 - A").
export const parseClassSectionQuery = (rawClass, rawSection, resolveClassFn) => {
  let classStr = rawClass ? String(rawClass).trim() : '';
  let sectionStr = rawSection ? String(rawSection).trim() : '';

  if (classStr.includes('-')) {
    const parts = classStr.split(/\s*[-–—|]\s*/);
    if (parts.length >= 2 && resolveClassFn(parts[0].trim())) {
      classStr = parts[0].trim();
      const potentialSec = parts[1].trim();
      const shouldUseParsedSection = !sectionStr || sectionStr.toLowerCase() === 'all';
      if (
        shouldUseParsedSection &&
        (/^section[\s_]*/i.test(potentialSec) || /^[a-z]$/i.test(potentialSec))
      ) {
        sectionStr = potentialSec;
      }
    }
  }

  return { classStr, sectionStr };
};
