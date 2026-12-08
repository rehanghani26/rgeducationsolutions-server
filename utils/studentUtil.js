import { exportAddressColumns } from './address.js';
import { dateOnly, realParentEmail, recordsToCsv } from './commonUtil.js';

export const isLegacyStudent = (value) => value === true || value === 'true';

export const isStudentLegacyValue = (value) => [true, false, 'true', 'false'].includes(value);

export function currentAcademicYear(now = new Date()) {
  const start = now.getFullYear() - Number(now.getMonth() < 3);
  return `${start}-${String(start + 1).slice(-2)}`;
}

const rosterColumns = [
  ['Name', 'name'],
  ['Admission Number', 'admissionNumber'],
  ['Roll Number', 'rollNumber'],
  ['Class', 'classId'],
  ['Section', 'sectionId'],
  ['Student Email', 'email'],
  ['Parent', 'parentName'],
  ['Parent Contact', 'parentContact'],
  ['Parent Email', 'parentEmail', (_, student) => realParentEmail(student?.parentEmail) || realParentEmail(student?.parentId?.email)],
  ['Phone', 'contactNumber'],
  ...exportAddressColumns.map(([label, readValue]) => [label, 'addressDetails', (_, student) => readValue(student)]),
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

export const studentRosterFields = [...new Set([
  ...rosterColumns.map(([, key]) => key),
  'address',
  'addressDetails',
  'parentId',
])].join(' ');

export function studentRosterCsv(students) {
  return recordsToCsv(
    rosterColumns.map(([label, key, format]) => [
      label,
      (student) => (format ? format(student[key], student) : student[key]),
    ]),
    students
  );
}
