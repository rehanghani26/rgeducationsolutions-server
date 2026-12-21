// File: teacher.tools.js
// Complete AI Tool definitions and executors for the Teachers module.
//
// Reuses the official teacherProfileService (registerTeacher, saveTeacherProfile,
// findTeacherProfile, teacherProfileResponse) and teacherTimetableService so AI Mode
// matches the /teachers UI 100% — including Employee ID generation, linked User login
// account creation, validation, multi-tenant isolation, and full field coverage.

import mongoose from 'mongoose';
import Teacher from '../../models/Teacher.js';
import User from '../../models/User.js';
import { checkFallback } from '../../config/db.js';
import { FallbackDb } from '../../services/dbFallback.js';
import { getSchool } from '../../services/procurementStore.js';
import {
  canViewPrivateTeacherDetails,
  findTeacherProfile,
  registerTeacher,
  saveTeacherProfile,
  teacherProfileResponse,
} from '../../services/teacherProfileService.js';
import {
  readTeacherPeriods,
  summarizeTeacherPeriods,
} from '../../services/teacherTimetableService.js';
import { getRecordActivity, logActivity } from '../../utils/activityLogger.js';
import { generateSecurePassword } from '../../utils/commonUtil.js';

const buildContextReq = (context = {}) => ({
  schoolId: context.schoolId || context.user?.schoolId,
  user: context.user || { schoolId: context.schoolId },
  roleAccess: context.roleAccess,
  academicSessionId: context.academicSessionId,
  ip: context.ip || 'AI',
});

const stringList = (val) => {
  if (val === undefined) return undefined;
  if (Array.isArray(val)) return val.map((v) => String(v || '').trim()).filter(Boolean);
  if (typeof val === 'string') return val.split(',').map((v) => v.trim()).filter(Boolean);
  return undefined;
};

async function resolveTeacher(req, identifier) {
  const raw = String(identifier || '').trim();
  if (!raw) return null;

  // 1. Direct ID or Employee ID lookup via official service
  const direct = await findTeacherProfile(req, raw);
  if (direct) return direct;

  // 2. Fallback: lookup by email or name
  const escaped = raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`^${escaped}$`, 'i');
  const partial = new RegExp(escaped, 'i');

  if (checkFallback()) {
    const all = FallbackDb.find('teachers') || [];
    const school = getSchool(req);
    const scoped = all.filter((t) => String(t.schoolId || '').toUpperCase() === school);
    return (
      scoped.find((t) => String(t.email || '').toLowerCase() === raw.toLowerCase()) ||
      scoped.find((t) => regex.test(String(t.name || ''))) ||
      scoped.find((t) => partial.test(String(t.name || ''))) ||
      null
    );
  }

  return (
    (await Teacher.findOne({ schoolId: getSchool(req), email: raw.toLowerCase() }).lean()) ||
    (await Teacher.findOne({ schoolId: getSchool(req), name: regex }).lean()) ||
    (await Teacher.findOne({ schoolId: getSchool(req), name: partial }).lean()) ||
    null
  );
}

async function persistAssignments(req, teacherId, args) {
  const patch = {};
  const subjects = stringList(args.subjectsAssigned ?? args.subjects);
  const classes = stringList(args.classesAssigned ?? args.classes);
  const sections = stringList(args.sectionsAssigned ?? args.sections);
  if (subjects !== undefined) patch.subjectsAssigned = subjects;
  if (classes !== undefined) patch.classesAssigned = classes;
  if (sections !== undefined) patch.sectionsAssigned = sections;
  if (typeof args.isClassTeacher === 'boolean') patch.isClassTeacher = args.isClassTeacher;
  if (Object.keys(patch).length === 0) return null;

  if (checkFallback()) {
    return FallbackDb.update('teachers', teacherId, patch);
  }
  return Teacher.findByIdAndUpdate(teacherId, patch, { new: true }).lean();
}

const commonTeacherFieldProps = {
  firstName: { type: 'string', description: 'First name.' },
  lastName: { type: 'string', description: 'Last name.' },
  name: { type: 'string', description: 'Full name (automatically split into firstName & lastName if needed).' },
  employeeId: { type: 'string', description: 'Custom employee ID (e.g. "TCH-0012"). Leave blank to auto-generate.' },
  email: { type: 'string', description: 'Login email address.' },
  phone: { type: 'string', description: 'Primary phone number (10-15 digits).' },
  alternatePhone: { type: 'string', description: 'Alternate phone number.' },
  gender: { type: 'string', description: '"Male", "Female", or "Other".' },
  dob: { type: 'string', description: 'Date of birth in YYYY-MM-DD format.' },
  bloodGroup: { type: 'string', description: 'Blood group e.g. "A+", "B+", "O+", "AB-".' },
  address: { type: 'string', description: 'Residential address.' },
  emergencyContactName: { type: 'string', description: 'Emergency contact person name.' },
  emergencyContactPhone: { type: 'string', description: 'Emergency contact phone number.' },
  emergencyContactRelation: { type: 'string', description: 'Relationship with emergency contact.' },
  aadhaarNumber: { type: 'string', description: '12-digit Aadhaar number (optional).' },
  joiningDate: { type: 'string', description: 'Joining date in YYYY-MM-DD format.' },
  designation: { type: 'string', description: 'Designation e.g. "Teacher", "Senior Teacher", "PGT", "TGT", "PRT", "HOD", "Coordinator".' },
  department: { type: 'string', description: 'Department e.g. "Mathematics", "Science", "English", "Academics".' },
  qualification: { type: 'string', description: 'Educational qualification e.g. "M.Sc., B.Ed.".' },
  specialization: { type: 'string', description: 'Subject specialization.' },
  experience: { type: 'string', description: 'Years of experience e.g. "5 years" or "5".' },
  employmentType: { type: 'string', description: '"Full-time", "Part-time", "Contract", or "Visiting".' },
  salary: { type: 'number', description: 'Monthly salary in INR (e.g. 45000).' },
  subjectsAssigned: {
    type: 'array',
    items: { type: 'string' },
    description: 'List of subjects taught (e.g. ["Mathematics", "Physics"]).',
  },
  classesAssigned: {
    type: 'array',
    items: { type: 'string' },
    description: 'List of assigned classes (e.g. ["CLASS_9", "CLASS_10"]).',
  },
  sectionsAssigned: {
    type: 'array',
    items: { type: 'string' },
    description: 'List of assigned sections (e.g. ["SECTION_A", "SECTION_B"]).',
  },
  isClassTeacher: { type: 'boolean', description: 'Whether the teacher is a class teacher.' },
  role: { type: 'string', description: 'Faculty portal role: "teacher", "head-teacher", "hod", or "coordinator".' },
  status: { type: 'string', description: 'Account status: "active" or "inactive".' },
  loginRestriction: { type: 'string', description: '"none", "school-network", or "office-hours".' },
  accountExpiryDate: { type: 'string', description: 'Optional account expiry date in YYYY-MM-DD format.' },
  twoFactorEnabled: { type: 'boolean', description: 'Enable two-factor authentication.' },
  forcePasswordChange: { type: 'boolean', description: 'Require password change on next login.' },
};

export const teacherToolDefinitions = [
  {
    name: 'getTeachers',
    description:
      'List, search, filter, or count teachers. Supports search by name, employee ID, email, phone, subject, department, designation, status, role, and class-teacher flag.',
    parameters: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Search by name, employee ID, email, phone, department, designation, or subject.' },
        department: { type: 'string', description: 'Filter by department.' },
        designation: { type: 'string', description: 'Filter by designation.' },
        status: { type: 'string', description: '"active" or "inactive".' },
        role: { type: 'string', description: '"teacher", "head-teacher", "hod", or "coordinator".' },
        isClassTeacher: { type: 'boolean', description: 'Filter class teachers only.' },
        countOnly: { type: 'boolean', description: 'If true, return only total count.' },
        limit: { type: 'number', description: 'Max records (default 20, max 100).' },
      },
    },
  },
  {
    name: 'getTeacherById',
    description:
      'Get full profile details (including timetable summary) of a teacher by MongoDB ID, Employee ID (e.g. TCH-0001), email, or full name.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Teacher MongoDB ID or Employee ID.' },
        employeeId: { type: 'string', description: 'Teacher Employee ID e.g. TCH-0001.' },
        email: { type: 'string', description: 'Teacher email.' },
        name: { type: 'string', description: 'Teacher name.' },
      },
    },
  },
  {
    name: 'createTeacher',
    description:
      'Register a new teacher with full profile fields AND automatically create their linked portal login account & Employee ID. Required: name (or firstName+lastName), email, phone, designation. Auto-generates a secure password if omitted.',
    parameters: {
      type: 'object',
      properties: {
        ...commonTeacherFieldProps,
        password: { type: 'string', description: 'Optional portal password (min 6 chars). Leave blank to auto-generate.' },
        confirmPassword: { type: 'string', description: 'Optional password confirmation.' },
        generateRandomPassword: { type: 'boolean', description: 'Set true to auto-generate a secure password.' },
      },
      required: ['email', 'phone', 'designation'],
    },
  },
  {
    name: 'updateTeacher',
    description:
      'Update any field of an existing teacher profile (personal, contact, address, emergency contact, Aadhaar, qualification, department, designation, experience, employment type, salary, subjects/classes/sections, role, status, security) and sync the linked portal login account.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Teacher MongoDB ID, Employee ID (e.g. TCH-0001), email, or name.' },
        identifier: { type: 'string', description: 'Alias for id (Employee ID, email, or name).' },
        ...commonTeacherFieldProps,
      },
    },
  },
  {
    name: 'toggleTeacherStatus',
    description: 'Activate or deactivate a teacher profile and their linked portal login account.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Teacher MongoDB ID, Employee ID, email, or name.' },
        status: { type: 'string', description: '"active" or "inactive".' },
      },
      required: ['id', 'status'],
    },
  },
  {
    name: 'deleteTeacher',
    description: 'Permanently delete a teacher profile and linked portal login account. Always confirm with the user before calling.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Teacher MongoDB ID, Employee ID, email, or name.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'resetTeacherPassword',
    description: 'Reset a teacher portal login password (auto-generates a secure password if none provided) and return the updated login credentials.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Teacher MongoDB ID, Employee ID, email, or name.' },
        newPassword: { type: 'string', description: 'Optional new password (min 6 chars).' },
      },
      required: ['id'],
    },
  },
  {
    name: 'getTeacherTimetable',
    description: 'Get the live weekly teaching timetable and period count assigned to a teacher.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Teacher MongoDB ID, Employee ID, email, or name.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'getTeacherActivityLog',
    description: 'Get the chronological audit/activity history for a teacher profile.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Teacher MongoDB ID, Employee ID, email, or name.' },
      },
      required: ['id'],
    },
  },
];

export const teacherToolExecutors = {
  async getTeachers(args = {}, context = {}) {
    const req = buildContextReq(context);
    const limit = Math.min(Math.max(1, Number(args.limit) || 20), 100);

    if (checkFallback()) {
      let list = (FallbackDb.find('teachers') || []).filter(
        (t) => String(t.schoolId || '').toUpperCase() === getSchool(req)
      );
      if (args.search) {
        const term = args.search.toLowerCase();
        list = list.filter((t) =>
          ['name', 'employeeId', 'email', 'phone', 'department', 'designation'].some((f) =>
            String(t[f] || '').toLowerCase().includes(term)
          ) || (t.subjectsAssigned || []).some((s) => String(s).toLowerCase().includes(term))
        );
      }
      if (args.department) list = list.filter((t) => String(t.department || '').toLowerCase().includes(args.department.toLowerCase()));
      if (args.designation) list = list.filter((t) => String(t.designation || '').toLowerCase().includes(args.designation.toLowerCase()));
      if (args.status) list = list.filter((t) => String(t.status || 'active').toLowerCase() === args.status.toLowerCase());
      if (args.role) list = list.filter((t) => String(t.role || 'teacher').toLowerCase() === args.role.toLowerCase());
      if (typeof args.isClassTeacher === 'boolean') list = list.filter((t) => Boolean(t.isClassTeacher) === args.isClassTeacher);
      if (args.countOnly) return { success: true, count: list.length };
      return {
        success: true,
        count: Math.min(list.length, limit),
        total: list.length,
        hasMore: list.length > limit,
        teachers: list.slice(0, limit).map(formatTeacher),
      };
    }

    const filter = { schoolId: getSchool(req) };
    if (args.search) {
      const regex = new RegExp(args.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [
        { name: regex },
        { employeeId: regex },
        { email: regex },
        { phone: regex },
        { department: regex },
        { designation: regex },
        { subjectsAssigned: regex },
      ];
    }
    if (args.department) filter.department = new RegExp(args.department, 'i');
    if (args.designation) filter.designation = new RegExp(args.designation, 'i');
    if (args.status) filter.status = args.status.toLowerCase();
    if (args.role) filter.role = args.role.toLowerCase();
    if (typeof args.isClassTeacher === 'boolean') filter.isClassTeacher = args.isClassTeacher;

    if (args.countOnly) {
      const count = await Teacher.countDocuments(filter);
      return { success: true, count };
    }

    const [teachers, total] = await Promise.all([
      Teacher.find(filter).sort({ createdAt: -1 }).limit(limit).lean(),
      Teacher.countDocuments(filter),
    ]);

    return {
      success: true,
      count: teachers.length,
      total,
      hasMore: total > limit,
      teachers: teachers.map(formatTeacher),
    };
  },

  async getTeacherById(args = {}, context = {}) {
    const req = buildContextReq(context);
    const identifier = args.id || args.employeeId || args.email || args.name;
    if (!identifier) return { success: false, error: 'Provide a teacher ID, Employee ID, email, or name.' };

    const teacher = await resolveTeacher(req, identifier);
    if (!teacher) return { success: false, error: 'Teacher not found.' };

    let timetableSummary = {};
    try {
      const schedules = await readTeacherPeriods(req, [teacher]);
      timetableSummary = summarizeTeacherPeriods(schedules.get(String(teacher._id || teacher.id)));
    } catch {
      timetableSummary = {};
    }

    const showPrivate = canViewPrivateTeacherDetails(req, teacher);
    return {
      success: true,
      teacher: {
        ...formatTeacherDetail(teacherProfileResponse(teacher, showPrivate)),
        ...timetableSummary,
      },
    };
  },

  async createTeacher(args = {}, context = {}) {
    const req = buildContextReq(context);
    if (!args.name && !(args.firstName && args.lastName)) {
      return { success: false, error: 'Provide teacher name (or firstName and lastName).' };
    }
    if (!args.email) return { success: false, error: 'Teacher email is required.' };
    if (!args.phone) return { success: false, error: 'Teacher phone number is required.' };
    if (!args.designation) return { success: false, error: 'Teacher designation is required.' };

    const phoneDigits = String(args.phone).replace(/\D/g, '');
    if (phoneDigits.length < 10 || phoneDigits.length > 15) {
      return { success: false, error: 'Enter a valid phone number (10–15 digits).' };
    }

    try {
      const { teacher, password } = await registerTeacher(
        req,
        { ...args, generateRandomPassword: args.generateRandomPassword ?? !args.password },
        { allowGeneratedPassword: true }
      );
      const teacherId = String(teacher._id || teacher.id);
      const updated = (await persistAssignments(req, teacherId, args)) || teacher;

      await logActivity({
        userId: context.user?._id || context.user?.id,
        action: 'CREATE',
        module: 'teachers',
        recordId: teacherId,
        details: `RGES AI registered teacher: ${updated.name} (${updated.employeeId})`,
        ipAddress: context.ip || 'AI',
      });

      return {
        success: true,
        message: `Teacher "${updated.name}" registered successfully with Employee ID ${updated.employeeId}.`,
        teacher: formatTeacherDetail(teacherProfileResponse(updated, true)),
        accountCreated: {
          name: updated.name,
          employeeId: updated.employeeId,
          username: updated.employeeId.toLowerCase(),
          email: updated.email,
          temporaryPassword: password,
          role: updated.role,
        },
      };
    } catch (err) {
      return { success: false, error: err.message || 'Could not register teacher.' };
    }
  },

  async updateTeacher(args = {}, context = {}) {
    const req = buildContextReq(context);
    const identifier = args.id || args.identifier || args.employeeId || args.email || args.name;
    if (!identifier) return { success: false, error: 'Provide a teacher ID, Employee ID, email, or name to update.' };

    const existing = await resolveTeacher(req, identifier);
    if (!existing) return { success: false, error: 'Teacher not found.' };

    if (args.phone !== undefined) {
      const digits = String(args.phone).replace(/\D/g, '');
      if (digits.length < 10 || digits.length > 15) {
        return { success: false, error: 'Enter a valid phone number (10–15 digits).' };
      }
    }

    const teacherId = String(existing._id || existing.id);
    const patch = { ...args };
    delete patch.id;
    delete patch.identifier;
    delete patch.subjectsAssigned;
    delete patch.subjects;
    delete patch.classesAssigned;
    delete patch.classes;
    delete patch.sectionsAssigned;
    delete patch.sections;
    delete patch.isClassTeacher;

    if (patch.name && !patch.firstName && !patch.lastName) {
      const [firstName, ...rest] = String(patch.name).trim().split(/\s+/);
      patch.firstName = firstName;
      patch.lastName = rest.join(' ') || existing.lastName || '-';
    }
    delete patch.name;

    try {
      let updated = existing;
      if (Object.keys(patch).length > 0) {
        updated = await saveTeacherProfile(req, teacherId, patch);
      }
      const assigned = await persistAssignments(req, teacherId, args);
      if (assigned) updated = assigned;

      await logActivity({
        userId: context.user?._id || context.user?.id,
        action: 'UPDATE',
        module: 'teachers',
        recordId: teacherId,
        details: `RGES AI updated teacher ${updated.name} (${Object.keys(args).filter((k) => !['id', 'identifier'].includes(k)).join(', ')})`,
        ipAddress: context.ip || 'AI',
      });

      return {
        success: true,
        message: `Teacher "${updated.name}" updated successfully.`,
        teacher: formatTeacherDetail(teacherProfileResponse(updated, true)),
      };
    } catch (err) {
      return { success: false, error: err.message || 'Could not update teacher.' };
    }
  },

  async toggleTeacherStatus(args = {}, context = {}) {
    const status = String(args.status || '').toLowerCase();
    if (!['active', 'inactive'].includes(status)) {
      return { success: false, error: 'Status must be "active" or "inactive".' };
    }
    return teacherToolExecutors.updateTeacher({ id: args.id, status }, context);
  },

  async deleteTeacher(args = {}, context = {}) {
    const req = buildContextReq(context);
    const existing = await resolveTeacher(req, args.id);
    if (!existing) return { success: false, error: 'Teacher not found.' };

    const teacherId = String(existing._id || existing.id);
    if (checkFallback()) {
      FallbackDb.delete('teachers', teacherId);
      if (existing.user) FallbackDb.delete('users', String(existing.user));
    } else {
      await Teacher.findByIdAndDelete(teacherId);
      if (existing.user && mongoose.isValidObjectId(existing.user)) {
        await User.findByIdAndDelete(existing.user);
      }
    }

    await logActivity({
      userId: context.user?._id || context.user?.id,
      action: 'DELETE',
      module: 'teachers',
      recordId: teacherId,
      details: `RGES AI deleted teacher: ${existing.name} (${existing.employeeId})`,
      ipAddress: context.ip || 'AI',
    });

    return {
      success: true,
      message: `Teacher "${existing.name}" (${existing.employeeId}) and linked portal account deleted.`,
    };
  },

  async resetTeacherPassword(args = {}, context = {}) {
    const req = buildContextReq(context);
    const existing = await resolveTeacher(req, args.id);
    if (!existing) return { success: false, error: 'Teacher not found.' };
    if (!existing.user) return { success: false, error: 'This teacher does not have a linked portal login account.' };

    const newPassword = args.newPassword && String(args.newPassword).trim().length >= 6
      ? String(args.newPassword).trim()
      : generateSecurePassword('Tch@');

    if (checkFallback()) {
      FallbackDb.update('users', String(existing.user), {
        password: newPassword,
        tempPassword: newPassword,
        forcePasswordChange: true,
      });
    } else {
      const userDoc = await User.findById(existing.user);
      if (!userDoc) return { success: false, error: 'Linked user account not found.' };
      userDoc.password = newPassword;
      userDoc.tempPassword = newPassword;
      userDoc.forcePasswordChange = true;
      await userDoc.save();
    }

    await logActivity({
      userId: context.user?._id || context.user?.id,
      action: 'RESET_PASSWORD',
      module: 'teachers',
      recordId: existing._id || existing.id,
      details: `RGES AI reset password for teacher: ${existing.name} (${existing.employeeId})`,
      ipAddress: context.ip || 'AI',
    });

    return {
      success: true,
      message: `Password reset successfully for ${existing.name}.`,
      credentials: {
        name: existing.name,
        employeeId: existing.employeeId,
        username: String(existing.employeeId || '').toLowerCase(),
        email: existing.email,
        temporaryPassword: newPassword,
      },
    };
  },

  async getTeacherTimetable(args = {}, context = {}) {
    const req = buildContextReq(context);
    const existing = await resolveTeacher(req, args.id);
    if (!existing) return { success: false, error: 'Teacher not found.' };

    const schedules = await readTeacherPeriods(req, [existing]);
    const periods = schedules.get(String(existing._id || existing.id)) || [];
    return {
      success: true,
      teacher: formatTeacher(existing),
      summary: summarizeTeacherPeriods(periods),
      periods,
      message: periods.length ? undefined : `No timetable periods assigned yet for ${existing.name}.`,
    };
  },

  async getTeacherActivityLog(args = {}, context = {}) {
    const req = buildContextReq(context);
    const existing = await resolveTeacher(req, args.id);
    if (!existing) return { success: false, error: 'Teacher not found.' };

    const logs = await getRecordActivity(String(existing._id || existing.id), 'teachers');
    return {
      success: true,
      teacher: formatTeacher(existing),
      totalLogs: Array.isArray(logs) ? logs.length : 0,
      logs: Array.isArray(logs) ? logs : [],
    };
  },
};

function formatTeacher(t) {
  return {
    id: String(t._id || t.id),
    employeeId: t.employeeId || '-',
    name: t.name || [t.firstName, t.lastName].filter(Boolean).join(' ') || '-',
    email: t.email || '-',
    phone: t.phone || '-',
    department: t.department || '-',
    designation: t.designation || 'Teacher',
    role: t.role || 'teacher',
    status: t.status || 'active',
  };
}

function formatTeacherDetail(t) {
  return {
    id: String(t._id || t.id),
    employeeId: t.employeeId || '-',
    firstName: t.firstName || '-',
    lastName: t.lastName || '-',
    name: t.name || [t.firstName, t.lastName].filter(Boolean).join(' ') || '-',
    email: t.email || '-',
    phone: t.phone || '-',
    alternatePhone: t.alternatePhone || '-',
    gender: t.gender || '-',
    dob: t.dob ? String(t.dob).slice(0, 10) : '-',
    bloodGroup: t.bloodGroup || '-',
    address: t.address || '-',
    emergencyContactName: t.emergencyContactName || '-',
    emergencyContactPhone: t.emergencyContactPhone || '-',
    emergencyContactRelation: t.emergencyContactRelation || '-',
    aadhaarNumber: t.aadhaarNumber || '-',
    joiningDate: t.joiningDate ? String(t.joiningDate).slice(0, 10) : '-',
    department: t.department || '-',
    designation: t.designation || 'Teacher',
    qualification: t.qualification || '-',
    specialization: t.specialization || '-',
    experience: t.experience || '-',
    employmentType: t.employmentType || '-',
    salary: Number(t.salary || 0),
    subjectsAssigned: t.subjectsAssigned || [],
    classesAssigned: t.classesAssigned || [],
    sectionsAssigned: t.sectionsAssigned || [],
    isClassTeacher: Boolean(t.isClassTeacher),
    currentClassRoomName: t.currentClassRoomName || '-',
    role: t.role || 'teacher',
    status: t.status || 'active',
    loginRestriction: t.loginRestriction || 'none',
    accountExpiryDate: t.accountExpiryDate ? String(t.accountExpiryDate).slice(0, 10) : '-',
    twoFactorEnabled: Boolean(t.twoFactorEnabled),
    forcePasswordChange: Boolean(t.forcePasswordChange),
  };
}
