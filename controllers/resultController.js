import { sendForbidden as denyUnlinkedResult } from '../utils/responseUtil.js';
import { academicError, academicGrade, getAcademicScope } from '../utils/academicScope.js';
import { normalizeClassName, normalizeSectionName } from '../utils/academicClass.js';
import { findScopedEnrollment, scopedStudentRoster, unavailableStudentIds } from '../services/studentEnrollmentService.js';
import { isStudentVisible } from '../utils/studentStatus.js';
// 3. Configuration
import { checkFallback } from '../config/db.js';

// 4. Models
import Result from '../models/Result.js';
import Exam from '../models/Exam.js';
import Student from '../models/Student.js';

// 6. Services
import { FallbackDb } from '../services/dbFallback.js';
import { randomUUID } from 'node:crypto';
import { notifyAcademicEmail } from '../services/notifications/academicEmail.js';

// 7. Utilities
import { parsePagination, paginateResult, paginateArray } from '../utils/paginateQuery.js';
import { logActivity } from '../utils/activityLogger.js';
import {
  sendSuccess,
  sendCreated,
  sendBadRequest,
  sendNotFound,
  sendForbidden,
  sendError
} from '../utils/responseUtil.js';

/**
 * Calculates grade and grade points for an individual subject score.
 *
 * @param {number} obtained - Marks obtained.
 * @param {number} maxMarks - Total marks for the subject.
 * @returns {{ grade: string, gradePoint: number }} Calculated grade object.
 */
const subjectGrade = (obtained, maxMarks) => {
  const pct = maxMarks > 0 ? (obtained / maxMarks) * 100 : 0;
  if (pct >= 91) return { grade: 'A+', gradePoint: 10.0 };
  if (pct >= 81) return { grade: 'A', gradePoint: 9.0 };
  if (pct >= 71) return { grade: 'B+', gradePoint: 8.0 };
  if (pct >= 61) return { grade: 'B', gradePoint: 7.0 };
  if (pct >= 51) return { grade: 'C+', gradePoint: 6.0 };
  if (pct >= 41) return { grade: 'C', gradePoint: 5.0 };
  if (pct >= 33) return { grade: 'D', gradePoint: 4.0 };
  return { grade: 'F', gradePoint: 0.0 };
};

/**
 * Computes aggregated scores, GPA, percentage, and passing status across all subject marks.
 *
 * @param {Array<Object>} marks - Subject mark records.
 * @returns {Object} Computed aggregate metrics.
 */
const computeResultTotals = (marks) => {
  let totalObtained = 0;
  let totalMaxMarks = 0;
  const failedSubjects = [];

  const enrichedMarks = marks.map((m) => {
    const { grade, gradePoint } = subjectGrade(m.obtained, m.maxMarks);
    const isPassed = m.obtained >= (m.passMarks ?? Math.floor(m.maxMarks * 0.33));
    if (!isPassed) failedSubjects.push(m.subjectName);
    totalObtained += m.obtained;
    totalMaxMarks += m.maxMarks;
    return { ...m, bookName: m.bookName || '', grade, gradePoint, isPassed };
  });

  const percentage = totalMaxMarks > 0 ? parseFloat(((totalObtained / totalMaxMarks) * 100).toFixed(2)) : 0;
  const { grade, gpa } = Result.calcGrade ? Result.calcGrade(percentage) : { grade: percentage >= 33 ? 'D' : 'F', gpa: 0 };
  const isPassed = failedSubjects.length === 0;

  return { enrichedMarks, totalObtained, totalMaxMarks, percentage, grade, gpa, isPassed, failedSubjects };
};

/**
 * Recomputes student rank order within a classroom for an examination.
 *
 * @param {string} examId - Examination ID.
 * @param {string} className - Class enum name.
 * @returns {Promise<void>}
 */
const recomputeRanks = async (examId, className) => {
  try {
    const results = await Result.find({ examId, className }).sort({ percentage: -1 });
    const updates = results.map((r, i) =>
      Result.updateOne({ _id: r._id }, { $set: { rank: i + 1 } })
    );
    await Promise.all(updates);
  } catch (err) {
    console.error('recomputeRanks error:', err);
  }
};

/**
 * Retrieves paginated examination results with multi-attribute filtering.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const getResults = async (req, res) => {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const { examId, className: rawClass, studentId, status } = req.query;
    const className = rawClass ? normalizeClassName(rawClass) || rawClass : '';
    const excluded = await unavailableStudentIds(req);

    if (checkFallback()) {
      const list = FallbackDb.find('results').filter((row) =>
        !excluded.includes(String(row.studentId)) && (!examId || String(row.examId) === examId) &&
        (!className || row.className === className) && (!studentId || String(row.studentId) === studentId) &&
        (!status || row.status === status));
      const result = paginateArray(list, { page, limit });
      return sendSuccess(res, undefined, { results: result.data, pagination: result.pagination });
    }

    const filter = {};
    if (examId) filter.examId = examId;
    if (className) filter.className = className;
    filter.studentId = { ...(studentId && { $eq: studentId }), $nin: excluded };
    if (status) filter.status = status;

    const [results, total] = await Promise.all([
      Result.find(filter).sort({ rank: 1, percentage: -1 }).skip(skip).limit(limit),
      Result.countDocuments(filter),
    ]);

    return sendSuccess(res, undefined, { results, ...paginateResult(results, total, { page, limit }) });
  } catch (err) {
    return sendError(res, err.statusCode ? err.message : 'Server error', err.statusCode || 500, err);
  }
};

/**
 * Retrieves historical exam results for a specific student.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const getStudentResults = async (req, res) => {
  try {
    const { studentId } = req.params;
    if (req.user?.role === 'student' && String(studentId) !== String(req.user.profileId || req.user.userId)) {
      return denyUnlinkedResult(res, 'This result belongs to a different student');
    }

    const { status } = req.query;

    if (checkFallback()) {
      return sendSuccess(res, undefined, { results: [] });
    }

    const filter = { studentId };
    if (req.user?.role === 'student') filter.status = 'published';
    else if (status) filter.status = status;

    const results = await Result.find(filter)
      .sort({ createdAt: -1 })
      .populate('examId', 'name term session date');

    return sendSuccess(res, undefined, { results });
  } catch (err) {
    return sendError(res, err.statusCode ? err.message : 'Server error', err.statusCode || 500, err);
  }
};

/**
 * Retrieves a student's result for a specific examination.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const getStudentExamResult = async (req, res) => {
  try {
    const { examId, studentId } = req.params;
    if (req.user?.role === 'student' && String(studentId) !== String(req.user.profileId || req.user.userId)) {
      return denyUnlinkedResult(res, 'This result belongs to a different student');
    }


    if (checkFallback()) {
      return sendSuccess(res, undefined, { result: null });
    }

    const result = await Result.findOne({ examId, studentId })
      .populate('examId', 'name term session date subjectSchedule');

    if (!result) return sendNotFound(res, 'Result not found');
    if (req.user?.role === 'student' && result.status !== 'published') {
      return sendForbidden(res, 'Result not published yet');
    }

    return sendSuccess(res, undefined, { result });
  } catch (err) {
    return sendError(res, err.statusCode ? err.message : 'Server error', err.statusCode || 500, err);
  }
};

/**
 * Retrieves class result sheet and student completion status for an examination.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const getClassResults = async (req, res) => {
  try {
    const { examId, className: rawClassParam } = req.params;
    const { status, section, sectionName: rawSectionQuery } = req.query;
    const excluded = await unavailableStudentIds(req);

    let targetClassStr = rawClassParam ? String(rawClassParam).trim() : '';
    const requestedSection = rawSectionQuery || section;
    let targetSecStr =
      requestedSection && !/^all(?:\s+sections?)?$/i.test(String(requestedSection).trim())
        ? normalizeSectionName(requestedSection) || String(requestedSection).trim()
        : null;

    const scope = getAcademicScope();
    const grade = scope && !scope.legacy ? academicGrade(scope, targetClassStr) : null;
    if (grade) targetClassStr = grade.name;
    else if (targetClassStr) {
      const canonical = normalizeClassName(targetClassStr);
      if (canonical) targetClassStr = canonical;
    }

    if (checkFallback()) {
      const allResults = FallbackDb.find('results') || [];
      const exam = FallbackDb.findById('exams', examId) || null;
      let results = allResults.filter((r) => String(r.examId) === String(examId) && !excluded.includes(String(r.studentId)));
      if (targetClassStr) {
        results = results.filter((r) => String(r.className || r.class) === String(targetClassStr));
      }
      if (targetSecStr) {
        results = results.filter((r) => {
          const sec = normalizeSectionName(r.sectionName || r.section) || r.sectionName || r.section || '';
          return String(sec).toLowerCase() === String(targetSecStr).toLowerCase();
        });
      }
      if (status) {
        results = results.filter((r) => r.status === status);
      }

      const allFallbackStudents = (await scopedStudentRoster(req)) || FallbackDb.find('students');
      const filteredStudents = allFallbackStudents.filter((s) => {
        const stuClass = normalizeClassName(s.className || s.class) || s.className || s.class;
        const stuSection = normalizeSectionName(s.sectionName || s.section) || s.sectionName || s.section;
        const matchesClass = !targetClassStr || stuClass === targetClassStr;
        const matchesSection = !targetSecStr || String(stuSection || '').toLowerCase() === String(targetSecStr).toLowerCase();
        return matchesClass && matchesSection && (scope?.readOnly || isStudentVisible(s));
      }).map((s) => ({
        _id: s.id || s._id,
        name: s.name || `${s.firstName || ''} ${s.lastName || ''}`.trim() || 'Student',
        rollNumber: s.rollNumber,
        admissionNumber: s.admissionNumber || s.id,
        email: s.email || '',
        sectionName: s.sectionName || s.section || 'Section A',
        section: s.sectionName || s.section || 'Section A',
      }));

      const existingIds = results.map((r) => String(r.studentId));
      const studentsWithoutResult = filteredStudents.filter((s) => !existingIds.includes(String(s._id)));

      return sendSuccess(res, undefined, {
        results,
        exam,
        allStudents: filteredStudents,
        studentsWithoutResult,
      });
    }

    const filter = { examId };
    if (targetClassStr) {
      filter.className = targetClassStr;
    }
    if (targetSecStr) {
      const secVal = targetSecStr.replace(/^(?:section[\s_]*)/i, '').trim();
      filter.$or = [
        { sectionName: targetSecStr },
        { section: new RegExp(`^${secVal}$|^${targetSecStr}$`, 'i') },
      ];
    }
    if (status) filter.status = status;

    const [results, exam] = await Promise.all([
      Result.find({ ...filter, studentId: { $nin: excluded } }).sort({ rank: 1, percentage: -1 }),
      Exam.findById(examId),
    ]);

    const studentFilter = {
      status: { $in: ['active', 'Active', undefined] },
    };
    if (targetClassStr) {
      studentFilter.$or = [
        { className: targetClassStr },
        { class: targetClassStr },
        { className: new RegExp(`^${targetClassStr}$`, 'i') },
      ];
    }
    if (targetSecStr) {
      const secVal = targetSecStr.replace(/^(?:section[\s_]*)/i, '').trim();
      studentFilter.$and = [
        {
          $or: [
            { sectionName: targetSecStr },
            { section: new RegExp(`^${secVal}$|^${targetSecStr}$`, 'i') },
          ],
        },
      ];
    }

    const roster = await scopedStudentRoster(req);
    const studentFields = ({ _id, id, name, firstName, lastName, admissionNumber, rollNumber, email, section, sectionName, class: stuClass, className, avatar }) =>
      ({ _id: _id || id, name, firstName, lastName, admissionNumber, rollNumber, email, section: section || sectionName, class: stuClass || className, className: stuClass || className, avatar });
    const allStudents = roster
      ? roster
          .filter((student) => (!grade || (student.class || student.className) === grade.name) &&
            (!targetSecStr || (normalizeSectionName(student.section || student.sectionName) || student.section || student.sectionName) === targetSecStr))
          .map(studentFields)
      : await Student.find(studentFilter)
          .select('name firstName lastName admissionNumber rollNumber email section sectionName class className avatar')
          .sort({ rollNumber: 1, name: 1 });

    const existingStudentIds = results.map((r) => r.studentId?.toString());
    const studentsWithoutResult = allStudents.filter(
      (s) => !existingStudentIds.includes(s._id.toString())
    );

    return sendSuccess(res, undefined, { results, exam, allStudents, studentsWithoutResult });
  } catch (err) {
    return sendError(res, err.statusCode ? err.message : 'Server error', err.statusCode || 500, err);
  }
};

/**
 * Retrieves aggregate analytical performance metrics for an exam.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const getExamStats = async (req, res) => {
  try {
    const { examId } = req.params;
    const { className: rawClass } = req.query;
    const className = rawClass ? normalizeClassName(rawClass) || rawClass : '';

    if (checkFallback()) {
      return sendSuccess(res, undefined, { stats: {} });
    }

    const filter = { examId, status: 'published' };
    filter.studentId = { $nin: await unavailableStudentIds(req) };
    if (className) filter.className = className;

    const results = await Result.find(filter);
    if (!results.length) return sendSuccess(res, undefined, { stats: { total: 0 } });

    const total = results.length;
    const passed = results.filter((r) => r.isPassed).length;
    const failed = total - passed;
    const avgPercentage = parseFloat((results.reduce((s, r) => s + r.percentage, 0) / total).toFixed(2));
    const toppers = results.sort((a, b) => b.percentage - a.percentage).slice(0, 5).map((r) => ({
      studentName: r.studentName,
      admissionNumber: r.admissionNumber,
      percentage: r.percentage,
      grade: r.grade,
      rank: r.rank,
    }));

    const gradeDistribution = results.reduce((acc, r) => {
      acc[r.grade] = (acc[r.grade] || 0) + 1;
      return acc;
    }, {});

    return sendSuccess(res, undefined, {
      stats: { total, passed, failed, passPercentage: parseFloat(((passed / total) * 100).toFixed(1)), avgPercentage, toppers, gradeDistribution },
    });
  } catch (err) {
    return sendError(res, err.statusCode ? err.message : 'Server error', err.statusCode || 500, err);
  }
};

/**
 * Bulk upserts student marks and triggers rank recomputation.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const bulkUpsertResults = async (req, res) => {
  try {
    let { className } = req.body;
    const { examId, sectionName, section, resultsData } = req.body;

    if (!examId || !className || !resultsData?.length) {
      return sendBadRequest(res, 'examId, className, and resultsData are required');
    }

    const scope = getAcademicScope();
    const fallback = checkFallback();
    const exam = fallback ? FallbackDb.findById('exams', examId) : await Exam.findById(examId);
    if (!exam) return sendNotFound(res, 'Exam not found');
    const enrollmentByStudent = new Map();
    const excluded = new Set(await unavailableStudentIds(req));
    if (resultsData.some((entry) => excluded.has(String(entry.studentId)))) {
      throw academicError('A result refers to a student outside the current roster.');
    }
    if (scope) {
      const grade = academicGrade(scope, className);
      className = grade.name;
      if (!exam.classNames?.includes(className)) {
        throw academicError('The class is outside this exam’s assigned classes.');
      }
      for (const entry of resultsData) {
        const enrollment = await findScopedEnrollment(req, entry.studentId);
        if (!enrollment || enrollment.className !== className) {
          throw academicError('A result refers to a student outside this session and class.');
        }
        if (exam.classTargets?.length && !exam.classTargets.some((target) =>
          target.className === className && (!target.sectionName || target.sectionName === enrollment.sectionName))) {
          throw academicError('A student is outside the sections assigned to the exam.');
        }
        enrollmentByStudent.set(String(entry.studentId), enrollment);
      }
    } else {
      className = normalizeClassName(className) || className;
    }

    const savedResults = [];

    for (const entry of resultsData) {
      const { enrichedMarks, totalObtained, totalMaxMarks, percentage, grade, gpa, isPassed, failedSubjects } = computeResultTotals(entry.marks || []);
      const resolvedSection = enrollmentByStudent.get(String(entry.studentId))?.sectionName || normalizeSectionName(sectionName || section || entry.sectionName || entry.section) || sectionName || section || entry.section;

      const resultData = {
        examId,
        examName: exam.name,
        examTerm: exam.term,
        examSession: exam.session,
        studentId: entry.studentId,
        studentName: entry.studentName,
        studentEmail: entry.studentEmail || entry.email || '',
        admissionNumber: entry.admissionNumber,
        rollNumber: entry.rollNumber,
        className,
        sectionName: resolvedSection,
        section: resolvedSection,
        marks: enrichedMarks,
        totalObtained,
        totalMaxMarks,
        percentage,
        grade,
        gpa,
        isPassed,
        failedSubjects,
        remarks: entry.remarks || '',
        status: 'draft',
        uploadedBy: req.user?._id || req.user?.id,
      };

      if (fallback) {
        const previous = FallbackDb.findOne('results', { examId, studentId: entry.studentId });
        savedResults.push(previous ? FallbackDb.update('results', previous._id || previous.id, resultData) : FallbackDb.create('results', resultData));
        continue;
      }
      const saved = await Result.findOneAndUpdate(
        { examId, studentId: entry.studentId },
        { $set: resultData },
        { upsert: true, new: true }
      );
      savedResults.push(saved);
    }

    if (!fallback) await recomputeRanks(examId, className);

    await logActivity({
      userId: req.user?._id || req.user?.id,
      action: 'CREATE',
      module: 'results',
      recordId: examId,
      details: `Uploaded results for ${savedResults.length} students — ${exam.name}`,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    return sendCreated(res, `Results saved for ${savedResults.length} students (draft)`, {
      saved: savedResults.length,
    });
  } catch (err) {
    return sendError(res, err.message || 'Server error', 500, err);
  }
};

/**
 * Publishes draft examination results making them visible to students and parents.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const publishResults = async (req, res) => {
  try {
    const { examId, className: rawClass } = req.params;
    const className = normalizeClassName(rawClass) || rawClass;
    const { section, sectionName } = req.query;
    const rawSec = sectionName || section;
    const targetSec = rawSec && !/^all(?:\s+sections?)?$/i.test(String(rawSec).trim())
      ? normalizeSectionName(rawSec) || rawSec
      : null;

    if (checkFallback()) {
      const selected = FallbackDb.find('results').filter(row => String(row.examId) === String(examId) &&
        row.className === className && (!targetSec || (normalizeSectionName(row.sectionName || row.section) || row.section) === targetSec));
      const selectedIds = new Set(selected.map(row => row._id || row.id));
      const publishedIds = await FallbackDb.transaction(['results'], ({ results }) => {
        const drafts = results.filter(row => selectedIds.has(row._id || row.id) && row.status === 'draft');
        for (const row of drafts) {
          row.status = 'published';
          row.publishedAt = new Date().toISOString();
          row.publishedBy = req.user?._id || req.user?.id;
        }
        return drafts.map(row => row.studentId);
      });
      if (publishedIds.length) void notifyAcademicEmail(req, { publishedIds, className });
      return sendSuccess(res, 'Results published successfully', { published: publishedIds.length });
    }

    const filter = {
      examId,
      className,
      status: 'draft',
    };
    if (targetSec) {
      const secVal = targetSec.replace(/section\s*/i, '').trim();
      filter.$or = [
        { sectionName: targetSec },
        { section: new RegExp(`^${secVal}$|^${targetSec}$`, 'i') },
      ];
    }

    const publication = randomUUID();
    const updated = await Result.updateMany(
      filter,
      {
        $set: {
          status: 'published',
          publication,
          publishedAt: new Date(),
          publishedBy: req.user?._id || req.user?.id,
        },
      }
    );

    await logActivity({
      userId: req.user?._id || req.user?.id,
      action: 'UPDATE',
      module: 'results',
      recordId: examId,
      details: `Published results for class ${className} — ${updated.modifiedCount} students`,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    if (updated.modifiedCount) void notifyAcademicEmail(req, { publication, className });
    return sendSuccess(res, `Published ${updated.modifiedCount} results`, { published: updated.modifiedCount });
  } catch (err) {
    return sendError(res, err.message || 'Server error', 500, err);
  }
};

/**
 * Updates an individual student's examination result record.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const updateResult = async (req, res) => {
  try {
    const { id } = req.params;

    if (checkFallback()) {
      return sendSuccess(res, 'Result updated (fallback)');
    }

    const existing = await Result.findById(id);
    if (!existing) return sendNotFound(res, 'Result not found');

    const marks = req.body.marks || existing.marks;
    const { enrichedMarks, totalObtained, totalMaxMarks, percentage, grade, gpa, isPassed, failedSubjects } = computeResultTotals(marks);

    const result = await Result.findByIdAndUpdate(
      id,
      {
        $set: {
          marks: enrichedMarks,
          totalObtained, totalMaxMarks, percentage, grade, gpa, isPassed, failedSubjects,
          remarks: req.body.remarks ?? existing.remarks,
        },
      },
      { new: true }
    );

    await recomputeRanks(existing.examId, existing.className);

    return sendSuccess(res, 'Result updated', { result });
  } catch (err) {
    return sendError(res, err.message || 'Server error', 500, err);
  }
};

/**
 * Deletes an individual student's examination result record.
 *
 * @param {import('express').Request} req - Express request object.
 * @param {import('express').Response} res - Express response object.
 * @returns {Promise<void>}
 */
export const deleteResult = async (req, res) => {
  try {
    const { id } = req.params;

    if (checkFallback()) {
      return sendSuccess(res, 'Result deleted (fallback)');
    }

    const result = await Result.findByIdAndDelete(id);
    if (!result) return sendNotFound(res, 'Result not found');

    return sendSuccess(res, 'Result deleted');
  } catch (err) {
    return sendError(res, err.message || 'Server error', 500, err);
  }
};
