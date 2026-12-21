// File: report.tools.js
// Live Database-Backed AI Tools for the Reports & Analytics Module.
//
// Covers:
// - getSchoolExecutiveReport  (Campus-wide KPI snapshot across all modules)
// - getAcademicReport         (Class-wise students, passout, attendance, fees, results)
// - getAttendanceReport       (Date-range / class / register-type attendance summary)
// - getFinanceReport          (Fee invoices, collections, pending dues, expenses, misc income)
// - getStudentRosterReport    (Filtered student distribution by class, section, gender, status)
// - getPayrollReport          (Monthly staff payroll totals & department breakdown)
// - getOperationsReport       (Library, Transport, Hostel, Inventory, Vendors, Homework, Leaves)

import Student from '../../models/Student.js';
import Teacher from '../../models/Teacher.js';
import User from '../../models/User.js';
import ClassRoom from '../../models/ClassRoom.js';
import Attendance from '../../models/Attendance.js';
import Exam from '../../models/Exam.js';
import Result from '../../models/Result.js';
import Fee from '../../models/Fee.js';
import FeeInvoice from '../../models/FeeInvoice.js';
import FeePayment from '../../models/FeePayment.js';
import Expense from '../../models/Expense.js';
import MiscIncome from '../../models/MiscIncome.js';
import Book from '../../models/Book.js';
import Library from '../../models/Library.js';
import Inventory from '../../models/Inventory.js';
import Vendor from '../../models/Vendor.js';
import Notice from '../../models/Notice.js';
import Homework from '../../models/Homework.js';
import OnlineClass from '../../models/OnlineClass.js';
import Leave from '../../models/Leave.js';
import Hostel from '../../models/Hostel.js';
import HostelAllocation from '../../models/HostelAllocation.js';
import Transport from '../../models/Transport.js';
import PayrollDisbursement from '../../models/PayrollDisbursement.js';
import { EXCLUDED_PAYROLL_ROLES, MONTH_NAMES } from '../../constants/index.js';
import { formatClassName, normalizeClassName } from '../../utils/academicClass.js';
import { studentVisibilityFilter } from '../../utils/studentStatus.js';

const toNum = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

const defaultDeptByRole = (role) => {
  const key = String(role || '').trim().toLowerCase().replace(/_/g, '-');
  if (key === 'accountant') return 'Finance';
  if (key === 'librarian') return 'Library';
  if (key === 'peon') return 'Support & Facilities';
  if (['principal', 'director', 'school-admin', 'super-admin', 'admin'].includes(key)) {
    return 'Administration';
  }
  return 'Academics';
};

export const reportToolDefinitions = [
  {
    name: 'getSchoolExecutiveReport',
    description:
      'Generate a comprehensive campus-wide executive summary report covering students, teachers, staff, classrooms, attendance, fees, exams, library, notices, and active modules.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'getAcademicReport',
    description:
      'Generate a class-wise academic report showing student count, passout count, attendance percentage, fees paid, and exam pass/graded results per class.',
    parameters: {
      type: 'object',
      properties: {
        class: { type: 'string', description: 'Optional class filter (e.g. "Class 10", "CLASS_5").' },
      },
    },
  },
  {
    name: 'getAttendanceReport',
    description:
      'Generate an attendance summary report for a date range, class, or register type (student or teacher).',
    parameters: {
      type: 'object',
      properties: {
        type: { type: 'string', description: '"student" or "teacher" (default "student").' },
        startDate: { type: 'string', description: 'Start date YYYY-MM-DD (optional).' },
        endDate: { type: 'string', description: 'End date YYYY-MM-DD (optional).' },
        class: { type: 'string', description: 'Optional class filter for student attendance.' },
      },
    },
  },
  {
    name: 'getFinanceReport',
    description:
      'Generate a live financial report covering total billed, collected fees, pending dues, expenses, miscellaneous income, and net cash position.',
    parameters: {
      type: 'object',
      properties: {
        class: { type: 'string', description: 'Optional class filter for fee invoices.' },
      },
    },
  },
  {
    name: 'getStudentRosterReport',
    description:
      'Generate a student roster analytics report with counts grouped by class, section, gender, and enrollment status.',
    parameters: {
      type: 'object',
      properties: {
        class: { type: 'string', description: 'Optional class filter.' },
        section: { type: 'string', description: 'Optional section filter.' },
        status: { type: 'string', description: 'Optional status filter (active, inactive, Passout).' },
      },
    },
  },
  {
    name: 'getPayrollReport',
    description:
      'Generate a monthly staff payroll report showing eligible staff, paid/pending count, total disbursed, and department-wise breakdown.',
    parameters: {
      type: 'object',
      properties: {
        month: { type: 'string', description: 'Month name e.g. "December" (optional, defaults to current month).' },
        year: { type: 'number', description: 'Year e.g. 2026 (optional, defaults to current year).' },
      },
    },
  },
  {
    name: 'getOperationsReport',
    description:
      'Generate an operations summary report covering Library, Transport, Hostel, Inventory, Vendors, Homework, Online Classes, and Pending Leaves.',
    parameters: { type: 'object', properties: {} },
  },
];

export const reportToolExecutors = {
  async getSchoolExecutiveReport() {
    const [
      totalStudents,
      activeStudents,
      totalTeachers,
      activeStaff,
      activeClassRooms,
      totalExams,
      totalResults,
      totalBooks,
      issuedBooks,
      publishedNotices,
      pendingLeaves,
      invoices,
      payments,
      expenses,
    ] = await Promise.all([
      Student.countDocuments(studentVisibilityFilter),
      Student.countDocuments({
        ...studentVisibilityFilter,
        $or: [{ status: 'active' }, { status: { $exists: false } }, { status: null }],
      }),
      Teacher.countDocuments({}),
      User.countDocuments({ role: { $nin: ['student', 'parent'] }, isActive: { $ne: false } }),
      ClassRoom.countDocuments({ status: { $ne: 'archived' } }),
      Exam.countDocuments({}),
      Result.countDocuments({}),
      Book.countDocuments({}),
      Library.countDocuments({ status: { $in: ['issued', 'overdue', 'Issued', 'Overdue'] } }),
      Notice.countDocuments({}),
      Leave.countDocuments({ status: 'pending' }),
      FeeInvoice.find({}).select('totalAmount netAmount amountPaid status').lean(),
      FeePayment.find({ status: { $nin: ['reversed', 'bounced', 'failed', 'cancelled'] } }).select('amount').lean(),
      Expense.find({}).select('amount').lean(),
    ]);

    const totalBilled = invoices.reduce((s, i) => s + toNum(i.netAmount ?? i.totalAmount), 0);
    const totalCollected = payments.reduce((s, p) => s + toNum(p.amount), 0);
    const totalExpenses = expenses.reduce((s, e) => s + toNum(e.amount), 0);

    return {
      success: true,
      report: 'School Executive Summary',
      generatedAt: new Date().toISOString(),
      overview: {
        students: { total: totalStudents, active: activeStudents },
        teachers: { total: totalTeachers },
        activeStaffAccounts: activeStaff,
        classRooms: activeClassRooms,
        exams: totalExams,
        resultsPublishedOrSaved: totalResults,
        library: { totalTitles: totalBooks, currentlyIssued: issuedBooks },
        notices: publishedNotices,
        pendingLeaves,
      },
      finance: {
        currency: 'INR',
        totalBilled,
        totalCollected,
        pendingDues: Math.max(0, totalBilled - totalCollected),
        totalExpenses,
        collectionRate: totalBilled > 0 ? `${Math.round((totalCollected / totalBilled) * 100)}%` : '0%',
      },
    };
  },

  async getAcademicReport(args = {}) {
    const targetClass = args.class ? normalizeClassName(args.class) : null;
    const studentFilter = { ...studentVisibilityFilter, ...(targetClass ? { class: targetClass } : {}) };
    const [students, attendances, fees, results] = await Promise.all([
      Student.find(studentFilter).select('class status').lean(),
      Attendance.find({ type: 'student', ...(targetClass ? { className: targetClass } : {}) })
        .select('class className present total records')
        .lean(),
      Fee.find(targetClass ? { class: targetClass } : {}).select('class amountPaid paidAmount').lean(),
      Result.find(targetClass ? { class: targetClass } : {}).select('class isPassed status').lean(),
    ]);

    const buckets = new Map();
    const ensure = (cls) => {
      const key = normalizeClassName(cls) || String(cls || 'Unassigned');
      if (!buckets.has(key)) {
        buckets.set(key, {
          classKey: key,
          className: formatClassName(key) || key,
          students: 0,
          passout: 0,
          present: 0,
          attendanceTotal: 0,
          amountPaid: 0,
          passed: 0,
          graded: 0,
        });
      }
      return buckets.get(key);
    };

    for (const s of students) {
      const b = ensure(s.class);
      b.students += 1;
      if (['passout', 'graduated'].includes(String(s.status || '').toLowerCase())) b.passout += 1;
    }

    for (const a of attendances) {
      const b = ensure(a.className || a.class);
      const recs = Array.isArray(a.records) ? a.records : [];
      if (recs.length) {
        b.attendanceTotal += recs.length;
        b.present += recs.filter((r) => ['present', 'late'].includes(String(r.status || '').toLowerCase())).length;
      } else {
        b.attendanceTotal += toNum(a.total);
        b.present += toNum(a.present);
      }
    }

    for (const f of fees) {
      const b = ensure(f.class);
      b.amountPaid += toNum(f.amountPaid ?? f.paidAmount);
    }

    for (const r of results) {
      const b = ensure(r.class);
      if (r.isPassed != null) {
        b.graded += 1;
        if (r.isPassed) b.passed += 1;
      }
    }

    const classes = [...buckets.values()]
      .sort((a, b) => a.className.localeCompare(b.className, undefined, { numeric: true }))
      .map((row) => ({
        ...row,
        attendanceRate: row.attendanceTotal > 0 ? `${Math.round((row.present / row.attendanceTotal) * 100)}%` : '0%',
      }));

    return {
      success: true,
      report: 'Class-wise Academic Report',
      totalClasses: classes.length,
      classes,
    };
  },

  async getAttendanceReport(args = {}) {
    const type = String(args.type || 'student').toLowerCase() === 'teacher' ? 'teacher' : 'student';
    const filter = { type };
    if (args.class) {
      const norm = normalizeClassName(args.class);
      if (norm) filter.$or = [{ className: norm }, { class: norm }];
    }
    if (args.startDate || args.endDate) {
      const range = {};
      if (args.startDate) range.$gte = new Date(`${args.startDate}T00:00:00.000Z`);
      if (args.endDate) range.$lte = new Date(`${args.endDate}T23:59:59.999Z`);
      filter.$and = [{ $or: [{ attendanceDate: range }, { date: range }] }];
    }

    const sheets = await Attendance.find(filter).sort({ attendanceDate: -1, date: -1 }).limit(500).lean();
    let present = 0;
    let absent = 0;
    let late = 0;
    let leave = 0;
    let total = 0;

    for (const sheet of sheets) {
      const recs = Array.isArray(sheet.records) ? sheet.records : [];
      if (recs.length) {
        for (const r of recs) {
          const st = String(r.status || '').toLowerCase();
          total += 1;
          if (st === 'present') present += 1;
          else if (st === 'absent') absent += 1;
          else if (st === 'late') { late += 1; present += 1; }
          else if (st === 'leave') leave += 1;
        }
      } else {
        present += toNum(sheet.present);
        absent += toNum(sheet.absent);
        late += toNum(sheet.late);
        leave += toNum(sheet.leave);
        total += toNum(sheet.total);
      }
    }

    return {
      success: true,
      report: `${type === 'teacher' ? 'Teacher & Staff' : 'Student'} Attendance Report`,
      filters: { type, startDate: args.startDate || null, endDate: args.endDate || null, class: args.class || 'All' },
      summary: {
        sheetsCount: sheets.length,
        totalMarked: total,
        present,
        absent,
        late,
        leave,
        attendanceRate: total > 0 ? `${Math.round((present / total) * 100)}%` : '0%',
      },
    };
  },

  async getFinanceReport(args = {}) {
    const classNorm = args.class ? normalizeClassName(args.class) : null;
    const [invoices, payments, expenses, miscIncomes] = await Promise.all([
      FeeInvoice.find(classNorm ? { className: classNorm } : {}).select('totalAmount netAmount amountPaid status').lean(),
      FeePayment.find({ status: { $nin: ['reversed', 'bounced', 'failed', 'cancelled'] } }).select('amount paymentMode').lean(),
      Expense.find({}).select('amount category').lean(),
      MiscIncome.find({}).select('amount category').lean(),
    ]);

    const totalBilled = invoices.reduce((s, i) => s + toNum(i.netAmount ?? i.totalAmount), 0);
    const totalCollected = payments.reduce((s, p) => s + toNum(p.amount), 0);
    const totalExpenses = expenses.reduce((s, e) => s + toNum(e.amount), 0);
    const totalMiscIncome = miscIncomes.reduce((s, m) => s + toNum(m.amount), 0);

    const statusCounts = {};
    for (const inv of invoices) {
      const key = String(inv.status || 'pending').toLowerCase();
      statusCounts[key] = (statusCounts[key] || 0) + 1;
    }

    return {
      success: true,
      report: 'Finance & Fee Collection Report',
      currency: 'INR',
      summary: {
        invoiceCount: invoices.length,
        paymentCount: payments.length,
        totalBilled,
        totalCollected,
        pendingDues: Math.max(0, totalBilled - totalCollected),
        collectionRate: totalBilled > 0 ? `${Math.round((totalCollected / totalBilled) * 100)}%` : '0%',
        totalMiscIncome,
        totalExpenses,
        netCashPosition: totalCollected + totalMiscIncome - totalExpenses,
        invoiceStatusBreakdown: statusCounts,
      },
    };
  },

  async getStudentRosterReport(args = {}) {
    const filter = { ...studentVisibilityFilter };
    if (args.class) {
      const c = normalizeClassName(args.class);
      if (c) filter.class = c;
    }
    if (args.section) {
      filter.section = new RegExp(`^SECTION_${String(args.section).replace(/^SECTION_/i, '').trim()}$`, 'i');
    }
    if (args.status) filter.status = args.status;

    const students = await Student.find(filter).select('class section gender status aadhaarNumber').lean();
    const byClass = {};
    const byGender = {};
    const byStatus = {};
    let aadhaarVerified = 0;

    for (const s of students) {
      const cls = formatClassName(s.class) || String(s.class || 'Unassigned');
      byClass[cls] = (byClass[cls] || 0) + 1;
      const g = s.gender || 'Unspecified';
      byGender[g] = (byGender[g] || 0) + 1;
      const st = s.status || 'active';
      byStatus[st] = (byStatus[st] || 0) + 1;
      if (s.aadhaarNumber) aadhaarVerified += 1;
    }

    return {
      success: true,
      report: 'Student Roster Analytics Report',
      totalStudents: students.length,
      aadhaarVerified,
      byClass,
      byGender,
      byStatus,
    };
  },

  async getPayrollReport(args = {}) {
    const now = new Date();
    const month = args.month || MONTH_NAMES[now.getMonth()];
    const year = Number(args.year) || now.getFullYear();

    const [staffUsers, disbursements] = await Promise.all([
      User.find({ role: { $nin: EXCLUDED_PAYROLL_ROLES }, isActive: { $ne: false } })
        .select('name role department salary')
        .lean(),
      PayrollDisbursement.find({ month, year }).lean(),
    ]);

    const paidSet = new Set(disbursements.map((d) => String(d.userId)));
    const byDepartment = {};
    let totalDisbursed = 0;

    for (const d of disbursements) totalDisbursed += toNum(d.netPay);
    for (const u of staffUsers) {
      const dept = (u.department && String(u.department).trim()) || defaultDeptByRole(u.role);
      if (!byDepartment[dept]) byDepartment[dept] = { total: 0, paid: 0, pending: 0 };
      byDepartment[dept].total += 1;
      if (paidSet.has(String(u._id))) byDepartment[dept].paid += 1;
      else byDepartment[dept].pending += 1;
    }

    return {
      success: true,
      report: `Payroll Report — ${month} ${year}`,
      currency: 'INR',
      summary: {
        month,
        year,
        eligibleStaff: staffUsers.length,
        paidCount: paidSet.size,
        pendingCount: Math.max(0, staffUsers.length - paidSet.size),
        totalDisbursed,
      },
      byDepartment,
    };
  },

  async getOperationsReport() {
    const [
      books,
      issuedBooks,
      transportRoutes,
      hostels,
      hostelOccupied,
      inventoryItems,
      vendors,
      homeworkCount,
      onlineClassesCount,
      pendingLeaves,
    ] = await Promise.all([
      Book.countDocuments({}),
      Library.countDocuments({ status: { $in: ['issued', 'overdue', 'Issued', 'Overdue'] } }),
      Transport.countDocuments({}),
      Hostel.countDocuments({}),
      HostelAllocation.countDocuments({ active: true }),
      Inventory.countDocuments({}),
      Vendor.countDocuments({}),
      Homework.countDocuments({}),
      OnlineClass.countDocuments({}),
      Leave.countDocuments({ status: 'pending' }),
    ]);

    return {
      success: true,
      report: 'Campus Operations Report',
      modules: {
        library: { totalBooks: books, currentlyIssued: issuedBooks },
        transport: { records: transportRoutes },
        hostel: { hostels, activeAllocations: hostelOccupied },
        inventory: { items: inventoryItems, vendors },
        academicsActivity: { homeworkAssignments: homeworkCount, onlineClasses: onlineClassesCount },
        pendingLeaves,
      },
    };
  },
};
