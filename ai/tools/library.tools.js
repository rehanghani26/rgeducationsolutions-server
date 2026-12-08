/**
 * @file library.tools.js
 * @description AI Tool definitions and executors for the Library module (live MongoDB + FallbackDb).
 */

import Book from '../../models/Book.js';
import Library from '../../models/Library.js';
import Student from '../../models/Student.js';
import User from '../../models/User.js';
import { checkFallback } from '../../config/db.js';
import { FallbackDb } from '../../services/dbFallback.js';
import { getSchool } from '../../services/procurementStore.js';
import { normalizeRole } from '../../services/roleAccessService.js';
import { computeLoanMetrics, formatBookRecord, readLibrarySettings, toIstDayString } from '../../services/libraryService.js';

export const libraryToolDefinitions = [
  {
    name: 'getLibraryBooks',
    description: 'Search the school library catalog by title, author, ISBN, category, or rack location.',
    parameters: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Search by book title, author, ISBN, category, or rack.' },
        availableOnly: { type: 'boolean', description: 'If true, only include books with copies currently available.' },
        limit: { type: 'number', description: 'Max records (default 15, max 50).' },
      },
    },
  },
  {
    name: 'getLibraryIssues',
    description: 'List currently issued or overdue library books with borrower details and fine status.',
    parameters: {
      type: 'object',
      properties: {
        overdueOnly: { type: 'boolean', description: 'If true, show only overdue loans.' },
        limit: { type: 'number', description: 'Max records (default 15, max 50).' },
      },
    },
  },
];

export const libraryToolExecutors = {
  async getLibraryBooks(args, context) {
    const limit = Math.min(Math.max(1, Number(args.limit) || 15), 50);
    const schoolId = getSchool(context || {});
    const term = String(args.search || '').trim().toLowerCase();

    if (checkFallback()) {
      let list = (FallbackDb.find('books') || [])
        .filter((b) => String(b.schoolId || 'IQRA_P01001').toUpperCase() === schoolId)
        .filter((b) => b.status !== 'archived')
        .map(formatBookRecord);

      if (args.availableOnly) {
        list = list.filter((b) => b.availableQty > 0);
      }
      if (term) {
        list = list.filter((b) =>
          [b.title, b.author, b.isbn, b.category, b.rackLocation]
            .some((val) => String(val || '').toLowerCase().includes(term))
        );
      }
      list.sort((a, b) => a.title.localeCompare(b.title));
      return {
        success: true,
        count: Math.min(list.length, limit),
        total: list.length,
        books: list.slice(0, limit).map(formatBook),
      };
    }

    const filter = { schoolId, status: { $ne: 'archived' } };
    if (args.availableOnly) {
      filter.$expr = { $lt: ['$issuedQty', '$totalQty'] };
    }
    if (term) {
      const regex = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [
        { title: regex },
        { author: regex },
        { isbn: regex },
        { category: regex },
        { rackLocation: regex },
      ];
    }

    const [books, total] = await Promise.all([
      Book.find(filter).limit(limit).sort({ title: 1 }).lean(),
      Book.countDocuments(filter),
    ]);

    return {
      success: true,
      count: books.length,
      total,
      books: books.map((b) => formatBook(formatBookRecord(b))),
    };
  },

  async getLibraryIssues(args, context) {
    const limit = Math.min(Math.max(1, Number(args.limit) || 15), 50);
    const schoolId = getSchool(context || {});
    const settings = await readLibrarySettings(context || {});
    const todayDay = toIstDayString(new Date());
    const role = normalizeRole(context?.user?.role);

    if (checkFallback()) {
      let list = (FallbackDb.find('library') || [])
        .filter((l) => String(l.schoolId || 'IQRA_P01001').toUpperCase() === schoolId)
        .filter((l) => !l.returnDate && l.status !== 'returned' && l.status !== 'lost');

      if (role === 'student') {
        const ids = new Set([context.user?.profileId, context.user?._id, context.user?.id].filter(Boolean).map(String));
        list = list.filter((l) => ids.has(String(l.studentId)));
      }

      const books = new Map((FallbackDb.find('books') || []).map((b) => [String(b._id || b.id), b]));
      const students = new Map((FallbackDb.find('students') || []).map((s) => [String(s._id || s.id), s]));
      const users = new Map((FallbackDb.find('users') || []).map((u) => [String(u._id || u.id), u]));

      let formatted = list.map((l) => {
        const book = books.get(String(l.bookId));
        const stud = students.get(String(l.studentId));
        const staff = users.get(String(l.staffId));
        return formatIssue(l, book, stud, staff, settings, todayDay);
      });

      if (args.overdueOnly) {
        formatted = formatted.filter((item) => item.isOverdue);
      }
      formatted.sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate)));

      return {
        success: true,
        count: Math.min(formatted.length, limit),
        total: formatted.length,
        issues: formatted.slice(0, limit),
      };
    }

    const filter = { schoolId, returnDate: null, status: { $nin: ['returned', 'lost'] } };
    if (role === 'student') {
      filter.studentId = context.user?.profileId || context.user?._id || context.user?.id;
    }

    const rawIssues = await Library.find(filter).sort({ dueDate: 1 }).lean();
    const bookIds = [...new Set(rawIssues.map((l) => l.bookId).filter(Boolean))];
    const studentIds = [...new Set(rawIssues.map((l) => l.studentId).filter(Boolean))];
    const staffIds = [...new Set(rawIssues.map((l) => l.staffId).filter(Boolean))];

    const [booksList, studentsList, usersList] = await Promise.all([
      bookIds.length ? Book.find({ _id: { $in: bookIds } }).select('title author isbn').lean() : [],
      studentIds.length ? Student.find({ _id: { $in: studentIds } }).select('name admissionNumber className').lean() : [],
      staffIds.length ? User.find({ _id: { $in: staffIds } }).select('name employeeId role').lean() : [],
    ]);

    const booksMap = new Map(booksList.map((b) => [String(b._id), b]));
    const studentsMap = new Map(studentsList.map((s) => [String(s._id), s]));
    const usersMap = new Map(usersList.map((u) => [String(u._id), u]));

    let formatted = rawIssues.map((l) =>
      formatIssue(
        l,
        booksMap.get(String(l.bookId)),
        studentsMap.get(String(l.studentId)),
        usersMap.get(String(l.staffId)),
        settings,
        todayDay
      )
    );

    if (args.overdueOnly) {
      formatted = formatted.filter((item) => item.isOverdue);
    }

    return {
      success: true,
      count: Math.min(formatted.length, limit),
      total: formatted.length,
      issues: formatted.slice(0, limit),
    };
  },
};

function formatBook(b) {
  return {
    id: b._id || b.id,
    title: b.title,
    author: b.author || '-',
    isbn: b.isbn || '-',
    category: b.category || 'General',
    rackLocation: b.rackLocation || '-',
    totalQty: b.totalQty ?? 0,
    issuedQty: b.issuedQty ?? 0,
    availableQty: b.availableQty ?? Math.max(0, (b.totalQty || 0) - (b.issuedQty || 0)),
    status: b.status || 'active',
  };
}

function formatIssue(l, book, student, staff, settings, todayDay) {
  const metrics = computeLoanMetrics(l, settings, todayDay);
  const borrowerType = l.borrowerType === 'staff' || (!l.studentId && l.staffId) ? 'staff' : 'student';
  const borrowerName =
    borrowerType === 'staff'
      ? staff?.name || l.borrowerName || 'Staff'
      : student?.name || l.borrowerName || 'Student';
  const borrowerCode =
    borrowerType === 'staff'
      ? staff?.employeeId || l.borrowerCode || '-'
      : student?.admissionNumber || l.borrowerCode || '-';

  return {
    id: l._id || l.id,
    bookTitle: book?.title || l.bookTitle || '-',
    bookIsbn: book?.isbn || l.bookIsbn || '-',
    borrowerType,
    borrowerName,
    borrowerCode,
    className: l.className || student?.className || '-',
    studentId: l.studentId || null,
    issueDate: toIstDayString(l.issueDate) || '-',
    dueDate: toIstDayString(l.dueDate) || '-',
    isOverdue: metrics.isOverdue,
    overdueDays: metrics.overdueDays,
    fineDue: metrics.fineDue,
    fineStatus: metrics.fineStatus,
  };
}
