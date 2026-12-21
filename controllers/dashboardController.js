// 2. External packages
import mongoose from "mongoose";

// 3. Configuration
import { checkFallback } from "../config/db.js";

// 4. Models
import Attendance from "../models/Attendance.js";
import Class from "../models/Class.js";
import Exam from "../models/Exam.js";
import Expense from "../models/Expense.js";
import Fee from "../models/Fee.js";
import Inventory from "../models/Inventory.js";
import Library from "../models/Library.js";
import Notification from "../models/Notification.js";
import Result from "../models/Result.js";
import Student from "../models/Student.js";
import Subject from "../models/Subject.js";
import Teacher from "../models/Teacher.js";

// 6. Services
import { FallbackDb } from "../services/dbFallback.js";
import { getSchoolBirthdays } from "../services/birthdayService.js";
import { processSchoolBirthdays } from "../services/birthdaySchedulerService.js";
import { loadCampusOverview, loadStudentOverview } from "../services/dashboardOverviewService.js";
import { isEmailConfigured } from "../services/emailService.js";
import { getTenantNotificationSettings } from "../services/notificationService.js";
import { getEmailConfiguration } from "../services/notifications/emailConfiguration.js";
import { allowsRoleAccess } from "../services/roleAccessService.js";
import { logActivity } from "../utils/activityLogger.js";
import { isStudentVisible, studentVisibilityFilter } from '../utils/studentStatus.js';

// 7. Utilities
import {
  sendBadRequest,
  sendError,
  sendForbidden,
  sendNotFound,
  sendSuccess,
} from "../utils/responseUtil.js";

export async function getStudentOverview(req, res) {
  const schoolId = String(req.schoolId || req.user?.schoolId || '').trim().toUpperCase();
  if (!schoolId) return sendForbidden(res, 'A school account is required.');
  try {
    const overview = await loadStudentOverview(req.user, schoolId);
    if (!overview) return sendNotFound(res, 'Student profile not found.');
    return sendSuccess(res, undefined, overview);
  } catch (error) {
    return sendError(res, 'Unable to load the student overview.', 500, error);
  }
}

export async function getCampusOverview(req, res) {
  const schoolId = String(req.schoolId || req.user?.schoolId || '').trim().toUpperCase();
  if (!schoolId) return sendForbidden(res, 'A school account is required.');
  try {
    const role = String(req.user.role).toLowerCase().replace(/_/g, '-').replace(/^superadmin$/, 'super-admin');
    return sendSuccess(res, undefined, await loadCampusOverview(schoolId, role, {
      studentDetails: req.query?.view === 'students',
    }));
  } catch (error) {
    return sendError(res, 'Unable to load the campus overview.', 500, error);
  }
}

// File: dashboardController.js
// Role-aware metrics, analytical KPIs, and charts for executive, faculty, and student dashboards.

// Retrieves role-based statistics (Admin, Faculty, Student).
export const getStats = async (req, res) => {
  try {
    let stats = {};
    const { role, id, profileId } = req.user;

    if (checkFallback()) {
      if (role === "student") {
        const student =
          FallbackDb.findOne("students", { user: id }) ||
          FallbackDb.findById("students", profileId);
        if (!student) {
          return sendNotFound(res, "Student profile not found");
        }
        const className = student.className || student.class || "";
        const sectionName = student.sectionName || student.section || "";
        let classTeacherName = "—";
        const room = (FallbackDb.find("classRooms") || []).find(
          (r) => r.className === className && r.sectionName === sectionName
        );
        if (room?.classTeacherName) {
          classTeacherName = room.classTeacherName;
        } else if (room?.classTeacherId) {
          const ct = FallbackDb.findById("teachers", room.classTeacherId);
          if (ct) classTeacherName = ct.name;
        }

        // Attendance rate
        const allAttendance = FallbackDb.find("attendance") || [];
        const classAttendance = allAttendance.filter(
          (a) => a.className === className
        );
        let presentCount = 0;
        let absentCount = 0;
        classAttendance.forEach((att) => {
          const record = (att.records || []).find((r) => r.memberId === student.id);
          if (record) {
            if (record.status === "present") presentCount++;
            else if (record.status === "absent") absentCount++;
          }
        });
        const totalDays = presentCount + absentCount;
        const attendanceRate =
          totalDays > 0 ? `${Math.round((presentCount / totalDays) * 100)}%` : "N/A";

        const fee = FallbackDb.findOne("fees", { studentId: student.id }) || {
          amountPaid: 0,
          amountPending: 0,
          status: "N/A",
        };
        const upcomingExams = (FallbackDb.find("exams") || []).filter(
          (e) => e.status === "upcoming"
        );
        const libraryIssues = FallbackDb.find("library") || [];
        const booksIssued = libraryIssues.filter(
          (l) =>
            (String(l.studentId) === String(student._id || student.id) ||
              String(l.studentId) === String(student.id)) &&
            !l.returnDate &&
            l.status !== "returned" &&
            l.status !== "lost"
        ).length;

        stats = {
          role: "student",
          studentName: student.name,
          rollNumber: student.rollNumber,
          admissionNumber: student.admissionNumber,
          className: className || "—",
          sectionName: sectionName || "—",
          classTeacher: classTeacherName,
          attendanceRate,
          daysPresent: presentCount,
          daysAbsent: absentCount,
          totalFees: fee.amountPaid + fee.amountPending,
          paidFees: fee.amountPaid,
          pendingFees: fee.amountPending,
          feeStatus: fee.status,
          upcomingExamsCount: upcomingExams.length,
          booksIssued,
          activeCourses: (FallbackDb.find("subjects") || []).length,
        };
      } else if (
        ["teacher", "head-teacher", "hod", "coordinator"].includes(role)
      ) {
        const teacher =
          FallbackDb.findOne("teachers", { user: id }) ||
          FallbackDb.findById("teachers", profileId);
        if (!teacher) {
          return sendNotFound(res, "Teacher profile not found");
        }
        const classesCount = (teacher.classesAssigned || []).length;
        const subjectsCount = (teacher.subjectsAssigned || []).length;

        const leaves = teacher.leaves || [];
        const pendingLeaves = leaves.filter((l) => l.status === "pending").length;
        const approvedLeaves = leaves.filter((l) => l.status === "approved").length;

        const section = FallbackDb.findOne("sections", {
          classTeacher: teacher.id,
        });
        const classTeacherOf = section
          ? `${section.className || ""} - ${section.name}`
          : "No";

        stats = {
          role: "teacher",
          teacherName: teacher.name,
          employeeId: teacher.employeeId,
          designation: teacher.designation,
          department: teacher.department,
          salary: teacher.salary,
          attendanceRate: teacher.attendanceRate ? `${teacher.attendanceRate}%` : "N/A",
          classesCount,
          subjectsCount,
          pendingLeaves,
          approvedLeaves,
          classTeacherOf,
          upcomingExams: (FallbackDb.find("exams") || []).filter(
            (e) => e.status === "upcoming"
          ).length,
          notificationsCount: FallbackDb.find("notifications").length,
        };
      } else {
        const students = FallbackDb.find("students").filter(isStudentVisible);
        const teachers = FallbackDb.find("teachers");
        const classes = FallbackDb.find("classes");
        const fees = FallbackDb.find("fees");
        const expenses = FallbackDb.find("expenses");
        const inventory = FallbackDb.find("inventory");
        const subjects = FallbackDb.find("subjects");
        const exams = FallbackDb.find("exams");
        const attendance = FallbackDb.find("attendance");

        const totalStudents = students.length;
        const totalTeachers = teachers.length;
        const totalClasses = classes.length;
        const totalStaff = totalTeachers;

        const today = new Date().toISOString().split("T")[0];
        const todayLog =
          attendance.find((a) => a.date === today) || attendance[0];
        let todayAttendanceRate = "N/A";
        if (todayLog && todayLog.records && todayLog.records.length > 0) {
          const presentCount = todayLog.records.filter(
            (r) => r.status === "present"
          ).length;
          todayAttendanceRate = `${Math.round(
            (presentCount / todayLog.records.length) * 100
          )}%`;
        }

        const feeCollectionToday = fees.reduce(
          (acc, f) => acc + (f.amountPaid > 0 ? f.amountPaid * 0.05 : 0),
          0
        );
        const pendingFees = fees.reduce((acc, f) => acc + f.amountPending, 0);
        const schoolExpenses = expenses.reduce((acc, e) => acc + e.amount, 0);
        const inventoryValue = inventory.reduce(
          (acc, item) => acc + item.quantity * item.price,
          0
        );
        const activeCourses = subjects.length;
        const upcomingExams = exams.filter((e) => e.status === "upcoming").length;

        stats = {
          role: "admin",
          totalStudents,
          totalTeachers,
          totalClasses,
          totalStaff,
          todayAttendance: todayAttendanceRate,
          feeCollectionToday: Math.round(feeCollectionToday),
          pendingFees,
          schoolExpenses,
          inventoryValue,
          activeCourses,
          upcomingExams,
          notificationsCount: FallbackDb.find("notifications").length,
        };
      }
    } else {
      // MongoDB mode
      if (role === "student") {
        let student = await Student.findOne({ user: id })
          .populate("currentClassRoomId", "classTeacherName classTeacherId className sectionName");
        if (!student && profileId) {
          student = await Student.findById(profileId)
            .populate("currentClassRoomId", "classTeacherName classTeacherId className sectionName");
        }
        if (!student) {
          return sendNotFound(res, "Student profile not found");
        }

        let classTeacherName = student.currentClassRoomId?.classTeacherName || "—";
        if (classTeacherName === "—" && student.currentClassRoomId?.classTeacherId) {
          const ct = await Teacher.findById(student.currentClassRoomId.classTeacherId);
          if (ct) classTeacherName = ct.name;
        }

        const attendanceLogs = await Attendance.find({
          className: student.class || student.className,
        });
        let presentCount = 0;
        let absentCount = 0;
        attendanceLogs.forEach((log) => {
          const record = (log.records || []).find(
            (r) => r.memberId.toString() === student._id.toString()
          );
          if (record) {
            if (record.status === "present") presentCount++;
            else if (record.status === "absent") absentCount++;
          }
        });
        const totalDays = presentCount + absentCount;
        const attendanceRate =
          totalDays > 0 ? `${Math.round((presentCount / totalDays) * 100)}%` : "N/A";

        const fee = (await Fee.findOne({ studentId: student._id })) || {
          amountPaid: 0,
          amountPending: 0,
          status: "N/A",
        };
        const upcomingExamsCount = await Exam.countDocuments({
          status: "upcoming",
        });

        let booksIssued = 0;
        try {
          booksIssued = await Library.countDocuments({
            studentId: student._id,
            returnDate: null,
            status: { $nin: ['returned', 'lost'] },
          });
        } catch (e) {
          console.warn("Library count documents failed", e);
        }

        const activeCourses = await Subject.countDocuments();

        stats = {
          role: "student",
          studentName: student.name,
          rollNumber: student.rollNumber,
          admissionNumber: student.admissionNumber,
          className: student.className || student.class || "—",
          sectionName: student.sectionName || student.section || "—",
          classTeacher: classTeacherName,
          attendanceRate,
          daysPresent: presentCount,
          daysAbsent: absentCount,
          totalFees: fee.amountPaid + fee.amountPending,
          paidFees: fee.amountPaid,
          pendingFees: fee.amountPending,
          feeStatus: fee.status,
          upcomingExamsCount,
          booksIssued,
          activeCourses,
        };
      } else if (
        ["teacher", "head-teacher", "hod", "coordinator"].includes(role)
      ) {
        let teacher = await Teacher.findOne({ user: id });
        if (!teacher && profileId) {
          teacher = await Teacher.findById(profileId);
        }
        if (!teacher) {
          return sendNotFound(res, "Teacher profile not found");
        }

        const classesCount = (teacher.classesAssigned || []).length;
        const subjectsCount = (teacher.subjectsAssigned || []).length;

        const leaves = teacher.leaves || [];
        const pendingLeaves = leaves.filter((l) => l.status === "pending").length;
        const approvedLeaves = leaves.filter((l) => l.status === "approved").length;

        let classTeacherOf = "No";
        try {
          const SectionModel = mongoose.model("Section");
          const section = await SectionModel.findOne({
            classTeacher: teacher._id,
          });
          if (section) {
            classTeacherOf = `${section.className || ""} - ${section.name}`;
          }
        } catch (e) {
          console.warn("Section model check failed", e);
        }

        const upcomingExams = await Exam.countDocuments({
          status: "upcoming",
        });
        const notificationsCount = await Notification.countDocuments();

        stats = {
          role: "teacher",
          teacherName: teacher.name,
          employeeId: teacher.employeeId,
          designation: teacher.designation,
          department: teacher.department,
          salary: teacher.salary,
          attendanceRate: teacher.attendanceRate ? `${teacher.attendanceRate}%` : "N/A",
          classesCount,
          subjectsCount,
          pendingLeaves,
          approvedLeaves,
          classTeacherOf,
          upcomingExams,
          notificationsCount,
        };
      } else {
        const totalStudents = await Student.countDocuments(studentVisibilityFilter);
        const totalTeachers = await Teacher.countDocuments();
        const totalClasses = await Class.countDocuments().catch(() => 0);
        const totalStaff = totalTeachers;

        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const todayLog = await Attendance.findOne({ date: { $gte: today } });
        let todayAttendance = "N/A";
        if (todayLog && todayLog.records && todayLog.records.length > 0) {
          const presentCount = todayLog.records.filter(
            (r) => r.status === "present"
          ).length;
          todayAttendance = `${Math.round((presentCount / todayLog.records.length) * 100)}%`;
        }

        const allFees = await Fee.find();
        const pendingFees = allFees.reduce(
          (acc, f) => acc + (f.amountPending || 0),
          0
        );
        const todayFeeCollection = allFees
          .filter((f) => f.updatedAt && new Date(f.updatedAt) >= today)
          .reduce((acc, f) => acc + (f.amountPaid || 0), 0);
        const allExpenses = await Expense.find();
        const schoolExpenses = allExpenses.reduce(
          (acc, e) => acc + (e.amount || 0),
          0
        );

        const allInventory = await Inventory.find();
        const inventoryValue = allInventory.reduce(
          (acc, item) => acc + (item.quantity || 0) * (item.price || 0),
          0
        );

        const activeCourses = await Subject.countDocuments();
        const upcomingExams = await Exam.countDocuments({
          status: "upcoming",
        });
        const notificationsCount = await Notification.countDocuments();

        stats = {
          role: "admin",
          totalStudents,
          totalTeachers,
          totalClasses,
          totalStaff,
          todayAttendance,
          feeCollectionToday: Math.round(todayFeeCollection),
          pendingFees,
          schoolExpenses,
          inventoryValue,
          activeCourses,
          upcomingExams,
          notificationsCount,
        };
      }
    }

    return sendSuccess(res, undefined, null, 200, { stats });
  } catch (error) {
    console.error("Error fetching dashboard stats:", error);
    return sendError(res, "Server error", 500);
  }
};

// Retrieves dynamic charts and trend data.
export const getCharts = async (req, res) => {
  try {
    const { role, id, profileId } = req.user;

    if (role === "student") {
      let recentGrades = [];
      let timetable = [];
      let upcomingExamsList = [];

      if (checkFallback()) {
        const student =
          FallbackDb.findOne("students", { user: id }) ||
          FallbackDb.findById("students", profileId);
        if (student) {
          const results = FallbackDb.find("results") || [];
          const studentResults = results.filter(
            (r) => r.studentId === student.id
          );
          studentResults.forEach((r) => {
            (r.marks || []).forEach((m) => {
              const sub = FallbackDb.findById("subjects", m.subjectId);
              recentGrades.push({
                name: sub ? sub.name : "Subject",
                obtained: m.obtained,
                total: m.total,
              });
            });
          });
          upcomingExamsList = FallbackDb.find("exams") || [];
        }
      } else {
        let student = await Student.findOne({ user: id });
        if (!student && profileId) student = await Student.findById(profileId);
        if (student) {
          try {
            const results = await Result.find({ studentId: student._id }).populate(
              "marks.subjectId"
            );
            results.forEach((r) => {
              (r.marks || []).forEach((m) => {
                recentGrades.push({
                  name: m.subjectId?.name || "Subject",
                  obtained: m.obtained,
                  total: m.total,
                });
              });
            });
          } catch (e) {
            console.error("Grades mongo load failed", e);
          }
          upcomingExamsList = await Exam.find().limit(5);
        }
      }

      return sendSuccess(res, undefined, null, 200, {
        data: {
          recentGrades,
          timetable,
          upcomingExams: upcomingExamsList,
          attendanceWeekly: [],
          monthlyAttendance: [],
          termComparison: [],
          libraryReading: [],
        },
      });
    }

    if (["teacher", "head-teacher", "hod", "coordinator"].includes(role)) {
      let approvedCount = 0;
      let pendingCount = 0;
      let rejectedCount = 0;
      let leavesList = [];
      let timetable = [];

      if (checkFallback()) {
        const teacher =
          FallbackDb.findOne("teachers", { user: id }) ||
          FallbackDb.findById("teachers", profileId);
        if (teacher) {
          leavesList = teacher.leaves || [];
          pendingCount = leavesList.filter((l) => l.status === "pending").length;
          approvedCount = leavesList.filter(
            (l) => l.status === "approved"
          ).length;
          rejectedCount = leavesList.filter(
            (l) => l.status === "rejected"
          ).length;
        }
      } else {
        let teacher = await Teacher.findOne({ user: id });
        if (!teacher && profileId) teacher = await Teacher.findById(profileId);
        if (teacher) {
          leavesList = teacher.leaves || [];
          pendingCount = leavesList.filter((l) => l.status === "pending").length;
          approvedCount = leavesList.filter(
            (l) => l.status === "approved"
          ).length;
          rejectedCount = leavesList.filter(
            (l) => l.status === "rejected"
          ).length;
        }
      }

      const leaveStatus = [
        { name: "Approved", value: approvedCount },
        { name: "Pending", value: pendingCount },
        { name: "Rejected", value: rejectedCount },
      ].filter((x) => x.value > 0);

      return sendSuccess(res, undefined, null, 200, {
        data: {
          leaveStatus,
          timetable,
          classAttendance: [],
          leavesList,
        },
      });
    }

    // Admin Charts
    let expenseCategory = [];
    try {
      const expenses = await Expense.find();
      const catMap = {};
      expenses.forEach((e) => {
        const c = e.category || "Other";
        catMap[c] = (catMap[c] || 0) + (e.amount || 0);
      });
      expenseCategory = Object.entries(catMap).map(([name, value]) => ({
        name,
        value,
      }));
    } catch {
      expenseCategory = [];
    }

    let inventoryCategory = [];
    try {
      const inventory = await Inventory.find();
      const invMap = {};
      inventory.forEach((i) => {
        const c = i.category || "General";
        invMap[c] = (invMap[c] || 0) + (i.quantity || 0) * (i.price || 0);
      });
      inventoryCategory = Object.entries(invMap).map(([name, value]) => ({
        name,
        value,
      }));
    } catch {
      inventoryCategory = [];
    }

    return sendSuccess(res, undefined, null, 200, {
      data: {
        studentGrowth: [],
        feeCollection: [],
        attendanceRate: [],
        expenseCategory,
        inventoryCategory,
      },
    });
  } catch (error) {
    console.error("Error fetching dashboard charts:", error);
    return sendError(res, "Server error", 500);
  }
};

// Retrieves aggregate analytical telemetry on student enrollments, attendance averages, and gender stats.
export const getStudentsAnalytics = async (req, res) => {
  try {
    let totalStudents = 0;
    let activeStudents = 0;
    let inactiveStudents = 0;
    let newAdmissionsCount = 0;
    let genderStats = { Male: 0, Female: 0, Other: 0 };
    let classDistribution = [];
    let recentlyAdmittedStudents = [];
    let enrollmentGrowth = [];
    let attendanceByClass = [];
    let dailyAttendanceAvg = "N/A";
    let activeLeavesCount = 0;

    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    if (checkFallback()) {
      const students = FallbackDb.find("students").filter(isStudentVisible);
      totalStudents = students.length;
      activeStudents = students.filter(
        (s) => s.status === "active" || s.status === "Active" || !s.status
      ).length;
      inactiveStudents = totalStudents - activeStudents;

      students.forEach((s) => {
        const g = (s.gender || "Male").toLowerCase();
        if (g.startsWith("f")) genderStats.Female++;
        else if (g.startsWith("m")) genderStats.Male++;
        else genderStats.Other++;
      });

      const classMap = {};
      students.forEach((s) => {
        const clsName = s.class || s.className || "Unassigned";
        if (clsName && clsName !== "null" && clsName !== "undefined") {
          classMap[clsName] = (classMap[clsName] || 0) + 1;
        }
      });
      classDistribution = Object.entries(classMap).map(([name, count]) => ({
        name,
        count,
      }));

      recentlyAdmittedStudents = students
        .slice(-6)
        .reverse()
        .map((s) => ({
          id: s.id || s._id,
          name:
            s.name || `${s.firstName || "Student"} ${s.lastName || ""}`.trim(),
          admissionNumber: s.admissionNumber || "N/A",
          class: s.class || s.className || "N/A",
          section: s.section || s.sectionName || "N/A",
          createdAt: s.createdAt || new Date().toISOString(),
          gender: s.gender || "Male",
        }));

      const now = new Date();
      for (let i = 5; i >= 0; i--) {
        const d = new Date(
          now.getFullYear(),
          now.getMonth() - i + 1,
          0,
          23,
          59,
          59
        );
        const monthName = d.toLocaleString("en-US", { month: "short" });
        const enrolled = students.filter(
          (s) => new Date(s.createdAt || Date.now()) <= d
        ).length;
        enrollmentGrowth.push({ month: monthName, enrolled });
      }

      newAdmissionsCount = students.filter(
        (s) => new Date(s.createdAt || Date.now()) >= thirtyDaysAgo
      ).length;
    } else {
      totalStudents = await Student.countDocuments(studentVisibilityFilter);
      activeStudents = await Student.countDocuments({ status: "active" });
      inactiveStudents = totalStudents - activeStudents;

      const maleCount = await Student.countDocuments({ gender: /^male$/i, ...studentVisibilityFilter });
      const femaleCount = await Student.countDocuments({ gender: /^female$/i, ...studentVisibilityFilter });
      const otherCount = Math.max(0, totalStudents - (maleCount + femaleCount));
      genderStats = { Male: maleCount, Female: femaleCount, Other: otherCount };

      const recentDocs = await Student.find(studentVisibilityFilter)
        .sort({ createdAt: -1 })
        .limit(6);

      recentlyAdmittedStudents = recentDocs.map((s) => {
        const rawCls = s.className || s.class;
        const rawSec = s.sectionName || s.section;
        return {
          id: s._id,
          name:
            s.name ||
            `${s.firstName || ""} ${s.lastName || ""}`.trim() ||
            "Student",
          admissionNumber: s.admissionNumber || "N/A",
          class:
            rawCls && rawCls !== "null" && rawCls !== "undefined"
              ? rawCls
              : "N/A",
          section:
            rawSec && rawSec !== "null" && rawSec !== "undefined"
              ? rawSec
              : "N/A",
          createdAt: s.createdAt,
          gender: s.gender || "Male",
        };
      });

      const allStudents = await Student.find(studentVisibilityFilter)
        .select("class className");
      const classMap = {};
      allStudents.forEach((s) => {
        const clsName = s.className || s.class || "Unassigned";
        if (clsName && clsName !== "null" && clsName !== "undefined") {
          classMap[clsName] = (classMap[clsName] || 0) + 1;
        }
      });
      classDistribution = Object.entries(classMap).map(([name, count]) => ({
        name,
        count,
      }));

      newAdmissionsCount = await Student.countDocuments({
        ...studentVisibilityFilter,
        createdAt: { $gte: thirtyDaysAgo },
      });

      const now = new Date();
      for (let i = 5; i >= 0; i--) {
        const endOfMonth = new Date(
          now.getFullYear(),
          now.getMonth() - i + 1,
          0,
          23,
          59,
          59
        );
        const monthName = endOfMonth.toLocaleString("en-US", {
          month: "short",
        });
        const enrolled = await Student.countDocuments({
          ...studentVisibilityFilter,
          createdAt: { $lte: endOfMonth },
        });
        enrollmentGrowth.push({ month: monthName, enrolled });
      }

      const attendanceLogs = await Attendance.find({
        type: "student",
      }).limit(100);
      if (attendanceLogs.length > 0) {
        let totalRecords = 0;
        let presentRecords = 0;
        const classAttMap = {};

        attendanceLogs.forEach((att) => {
          const clsName = att.className || "General";
          if (!classAttMap[clsName]) {
            classAttMap[clsName] = { present: 0, total: 0 };
          }

          (att.records || []).forEach((r) => {
            totalRecords++;
            classAttMap[clsName].total++;
            if (r.status === "present") {
              presentRecords++;
              classAttMap[clsName].present++;
            }
          });
        });

        if (totalRecords > 0) {
          const avg = ((presentRecords / totalRecords) * 100).toFixed(1);
          dailyAttendanceAvg = `${avg}%`;
        }

        attendanceByClass = Object.entries(classAttMap).map(
          ([cls, data]) => ({
            class: cls,
            rate:
              data.total > 0
                ? Math.round((data.present / data.total) * 100)
                : 0,
          })
        );
      }
    }

    return sendSuccess(res, undefined, null, 200, {
      data: {
        totalStudents,
        activeStudents,
        inactiveStudents,
        newAdmissionsCount,
        genderStats,
        classDistribution,
        recentlyAdmittedStudents,
        enrollmentGrowth,
        attendanceByClass,
        dailyAttendanceAvg,
        activeLeavesCount,
      },
    });
  } catch (error) {
    console.error("getStudentsAnalytics error:", error);
    return sendError(res, "Server error", 500);
  }
};

export async function getBirthdays(req, res) {
  const schoolId = String(req.schoolId || req.user?.schoolId || '').trim().toUpperCase();
  if (!schoolId) return sendForbidden(res, 'A school account is required.');
  try {
    const rawDays = req.query?.days;
    const parsedDays = rawDays === undefined ? 30 : Number(rawDays);
    const daysAhead = Number.isFinite(parsedDays) ? Math.max(0, Math.min(60, Math.floor(parsedDays))) : 30;
    const includeManageDetails =
      !req.roleAccess?.platformDisabledModules?.includes('settings') &&
      allowsRoleAccess(req.roleAccess, 'settings', 'UPDATE_SETTINGS');

    const data = await getSchoolBirthdays(schoolId, {
      daysAhead,
      currentUser: req.user,
      includeManageDetails,
    });
    return sendSuccess(res, undefined, data);
  } catch (error) {
    return sendError(res, 'Unable to load birthdays.', 500, error);
  }
}

export async function sendBirthdayWishes(req, res) {
  const schoolId = String(req.schoolId || req.user?.schoolId || '').trim().toUpperCase();
  if (!schoolId) return sendForbidden(res, 'A school account is required.');
  try {
    const { personKey = '', force = false } = req.body || {};
    const cleanKey = typeof personKey === 'string' ? personKey.trim() : '';

    const [settings, birthdays] = await Promise.all([
      getTenantNotificationSettings(schoolId),
      getSchoolBirthdays(schoolId, {
        daysAhead: 0,
        currentUser: req.user,
        includeManageDetails: true,
      }),
    ]);

    const emailConfig = getEmailConfiguration(settings.emailConfiguration);
    if (cleanKey) {
      const target = birthdays.today.find((item) => item.personKey === cleanKey);
      if (!target) {
        return sendNotFound(res, 'No birthday record found for today matching this person.');
      }
      if (!target.email) {
        return sendBadRequest(res, 'No email address is registered for this person.');
      }
      if (!target.isEmailVerified) {
        return sendForbidden(
          res,
          'Only verified student, teacher, or user email addresses can receive birthday wishes.'
        );
      }
      if (settings.enableEmailAlerts === false) {
        return sendForbidden(res, 'School email delivery is disabled in Email Studio.');
      }
      if (
        emailConfig.disabledModules.includes('birthday') ||
        emailConfig.disabledEvents.includes('birthday.wished')
      ) {
        return sendForbidden(res, 'Birthday wish emails are currently disabled in Email Studio.');
      }
      if (!isEmailConfigured()) {
        return sendError(res, 'Server email SMTP is not configured.', 503);
      }
      if (target.wishStatus?.emailStatus === 'sent' && !force) {
        return sendSuccess(res, 'Birthday wish email has already been sent today.', {
          alreadySent: true,
          summary: { totalToday: 1, emailsSent: 0, inAppSent: 0, skipped: 1, failed: 0 },
        });
      }
    }

    const summary = await processSchoolBirthdays(schoolId, {
      manual: true,
      actor: req.user,
      personKey: cleanKey,
      force: Boolean(force),
    });

    if (cleanKey && summary.failed > 0 && summary.emailsSent === 0) {
      return sendError(
        res,
        'Unable to send birthday wish email. Check Email Studio quota or SMTP configuration.',
        502
      );
    }

    if (summary.emailsSent > 0 || summary.inAppSent > 0) {
      await logActivity({
        schoolId,
        userId: req.user?._id || req.user?.id,
        action: 'SEND_BIRTHDAY_WISHES',
        module: 'dashboard',
        details: cleanKey
          ? `Sent birthday wish for ${cleanKey}`
          : `Processed today's birthday wishes (${summary.emailsSent} email(s), ${summary.inAppSent} in-app)`,
        ipAddress: req.ip,
        userAgent: req.headers?.['user-agent'],
      });
    }

    const message = cleanKey
      ? 'Birthday wish email sent successfully.'
      : summary.totalToday === 0
        ? 'No birthdays scheduled for today.'
        : summary.emailsSent > 0
          ? `Sent ${summary.emailsSent} birthday wish email(s).`
          : summary.inAppSent > 0
            ? `Sent ${summary.inAppSent} in-app birthday wish(es).`
            : 'All eligible birthday wishes for today have already been processed.';

    return sendSuccess(res, message, { summary });
  } catch (error) {
    return sendError(res, 'Unable to send birthday wishes.', 500, error);
  }
}
