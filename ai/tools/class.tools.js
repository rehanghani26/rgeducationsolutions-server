import { scopedStudentRoster } from '../../services/studentEnrollmentService.js';
import { getAcademicScope } from '../../utils/academicScope.js';
import { formatClassName, formatSectionName, gradeByValue, normalizeClassName, normalizeSectionName } from '../../utils/academicClass.js';
// File: class.tools.js
// AI Tool definitions and executors for Classes, Sections, and Subjects.

import ClassRoom from '../../models/ClassRoom.js';
import Subject from '../../models/Subject.js';
import Student from '../../models/Student.js';
import { checkFallback } from '../../config/db.js';
import { FallbackDb } from '../../services/dbFallback.js';

export const classToolDefinitions = [
  {
    name: 'getClasses',
    description: 'List all classes/grades configured in the school. Use for "show classes", "list all grades".',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'getSections',
    description: 'List all sections. Optionally filter by class.',
    parameters: {
      type: 'object',
      properties: {
        className: { type: 'string', description: 'Filter sections by class name (e.g. "CLASS_5" or "Class 5").' },
      },
    },
  },
  {
    name: 'getSubjects',
    description: 'List all subjects offered in the school.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'getClassStudents',
    description:
      'Get students in a specific class and/or section. Use for "who are the students in class 5?" or "show class 10-A students".',
    parameters: {
      type: 'object',
      properties: {
        class: { type: 'string', description: 'Class name (required).' },
        section: { type: 'string', description: 'Section name (optional).' },
        countOnly: { type: 'boolean', description: 'Return only count if true.' },
      },
      required: ['class'],
    },
  },
];

export const classToolExecutors = {

  async getClasses(args, context) {
    const scope = getAcademicScope();
    if (scope) return { success: true, count: scope.grades.length, classes: scope.grades.map(({ name, label }) => ({ name, label: label || formatClassName(name) })) };
    let list = [];
    if (checkFallback()) {
      list = (FallbackDb.find('classRooms') || []).filter((room) => room.status !== 'archived');
    } else {
      list = await ClassRoom.find({ status: { $ne: 'archived' } }).sort({ className: 1, sectionName: 1 });
    }

    return {
      success: true,
      count: list.length,
      classes: list.map((c) => ({
        id: c._id || c.id,
        name: c.displayName || `${formatClassName(c.className || c.name)} - ${c.sectionName || ''}`,
        capacity: c.capacity ?? 'No limit',
      })),
    };
  },

  async getSections(args, context) {
    const scope = getAcademicScope();
    const targetClass = args.className ? normalizeClassName(args.className) || args.className : '';
    const filter = {
      ...(scope?.sessionId && scope.sessionId !== 'legacy' ? { sessionId: scope.sessionId } : {}),
      ...(targetClass ? { className: targetClass } : {}),
    };
    const allowedGrades = scope?.grades?.length ? new Set(scope.grades.map((g) => g.name)) : null;
    const rooms = checkFallback()
      ? (FallbackDb.find('classRooms') || []).filter((room) =>
        (!filter.sessionId || String(room.sessionId) === String(filter.sessionId)) &&
        (!targetClass || String(room.className || '').toLowerCase() === targetClass.toLowerCase()))
      : await ClassRoom.find(filter).sort({ className: 1, sectionName: 1 }).lean();
    const list = rooms.filter((room) => room.status !== 'archived' && (!allowedGrades || allowedGrades.has(room.className)));

    return {
      success: true,
      count: list.length,
      sections: list.map((room) => ({
        id: room._id || room.id,
        name: room.sectionName,
        label: formatSectionName(room.sectionName),
        className: room.className || '',
        capacity: room.capacity ?? 'No limit',
        studentCount: room.studentCount ?? room.students?.length ?? 0,
      })),
    };
  },

  async getSubjects(args, context) {
    let list = [];
    if (checkFallback()) {
      list = FallbackDb.find('subjects') || [];
    } else {
      list = await Subject.find().sort({ name: 1 });
    }

    return {
      success: true,
      count: list.length,
      subjects: list.map((s) => ({
        id: s._id || s.id,
        name: s.name,
        code: s.code || '-',
      })),
    };
  },

  async getClassStudents(args, context) {
    if (!args.class) return { success: false, error: 'Class name is required.' };


    const scope = getAcademicScope();
    if (scope) {
      const grade = gradeByValue(scope.grades, args.class);
      const targetSec = args.section ? normalizeSectionName(args.section) : null;
      const students = (await scopedStudentRoster(context)).filter((student) => grade && (student.class || student.className) === grade.name &&
        (!targetSec || (normalizeSectionName(student.section || student.sectionName) || student.section) === targetSec));
      return {
        success: true, class: grade?.name || args.class, section: targetSec || args.section || 'All sections', count: students.length,
        ...(!args.countOnly && { students: students.slice(0, 50).map(({ _id, id, name, rollNumber, admissionNumber, sectionName, section, status }) =>
          ({ id: _id || id, name, rollNumber, admissionNumber, section: sectionName || section, status })) }),
      };
    }

    const classRegex = new RegExp(args.class.replace(/class\s*/i, '').trim(), 'i');
    const filter = { $or: [{ class: classRegex }, { className: classRegex }] };

    if (args.section) {
      filter.section = new RegExp(args.section, 'i');
    }

    if (args.countOnly) {
      const count = checkFallback()
        ? (FallbackDb.find('students') || []).filter((s) => {
            const match = classRegex.test(s.class || s.className || '');
            const secMatch = !args.section || new RegExp(args.section, 'i').test(s.section || '');
            return match && secMatch;
          }).length
        : await Student.countDocuments(filter);

      return { success: true, class: args.class, section: args.section, count };
    }

    let students = [];
    if (checkFallback()) {
      students = (FallbackDb.find('students') || []).filter((s) => {
        const match = classRegex.test(s.class || s.className || '');
        const secMatch = !args.section || new RegExp(args.section, 'i').test(s.section || '');
        return match && secMatch;
      });
    } else {
      students = await Student.find(filter)
        .select('name admissionNumber rollNumber class section status')
        .limit(50)
        .sort({ rollNumber: 1 });
    }

    return {
      success: true,
      class: args.class,
      section: args.section || 'All sections',
      count: students.length,
      students: students.map((s) => ({
        id: s._id || s.id,
        name: s.name,
        rollNumber: s.rollNumber || '-',
        admissionNumber: s.admissionNumber,
        section: s.section || '-',
        status: s.status || 'active',
      })),
    };
  },
};
