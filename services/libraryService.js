import mongoose from 'mongoose';
import { allowsRoleAccess, normalizeRole } from './roleAccessService.js';
import { readProcurement, writeProcurement, getSchool } from './procurementStore.js';
import { FallbackDb } from './dbFallback.js';
import { checkFallback } from '../config/db.js';
import Setting from '../models/Setting.js';
import { getAcademicScope } from '../utils/academicScope.js';
import { procurementError, recordId, recordIds, actor, roundMoney } from '../utils/procurementValues.js';
import { logActivity } from '../utils/activityLogger.js';
import { unavailableStudentIds } from './studentEnrollmentService.js';

export const DEFAULT_LIBRARY_SETTINGS = {
  maxBooksPerStudent: 4,
  maxBooksPerStaff: 6,
  defaultLoanDays: 14,
  finePerDay: 5,
  gracePeriodDays: 0,
  maxRenewals: 2,
  allowDuplicateCopy: false,
  blockTcWithUnreturnedOrFines: true,
};

export const DEFAULT_BOOK_CATEGORIES = [
  'Textbooks',
  'Reference',
  'Science & Mathematics',
  'Literature & Fiction',
  'History & Social Studies',
  'Computer Science',
  'Languages',
  'Competitive Exams',
  'Periodicals & Journals',
];

const IST_OFFSET_MS = 330 * 60 * 1000;

export const toIstDayString = (value) => {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  return new Date(date.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
};

export const diffIstDays = (fromDay, toDay) => {
  if (!fromDay || !toDay) return 0;
  const start = Date.parse(`${fromDay}T00:00:00Z`);
  const end = Date.parse(`${toDay}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
  return Math.max(0, Math.round((end - start) / 86400000));
};

const addDaysIso = (date, days) => {
  const base = new Date(date);
  base.setUTCDate(base.getUTCDate() + days);
  return base;
};

const cleanText = (val) => (typeof val === 'string' ? val.trim() : '');
const normalizeIsbn = (val) => cleanText(val).replace(/\s+/g, '');
const isbnKey = (val) => normalizeIsbn(val).toUpperCase();

const safePositiveInt = (val, label, { min = 0, max = 100000 } = {}) => {
  if (val === undefined || val === null || val === '') return null;
  const num = Number(val);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw procurementError(`${label} must be a whole number between ${min} and ${max}.`, 400);
  }
  return num;
};

const safeMoney = (val, label) => {
  if (val === undefined || val === null || val === '') return 0;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0 || num > 1000000) {
    throw procurementError(`${label} must be a valid non-negative amount.`, 400);
  }
  return roundMoney(num);
};

export const normalizeLibrarySettings = (raw = {}) => ({
  maxBooksPerStudent: Math.min(50, Math.max(1, Number(raw.maxBooksPerStudent) || DEFAULT_LIBRARY_SETTINGS.maxBooksPerStudent)),
  maxBooksPerStaff: Math.min(50, Math.max(1, Number(raw.maxBooksPerStaff) || DEFAULT_LIBRARY_SETTINGS.maxBooksPerStaff)),
  defaultLoanDays: Math.min(365, Math.max(1, Number(raw.defaultLoanDays) || DEFAULT_LIBRARY_SETTINGS.defaultLoanDays)),
  finePerDay: Math.max(0, Number(raw.finePerDay ?? DEFAULT_LIBRARY_SETTINGS.finePerDay) || 0),
  gracePeriodDays: Math.min(60, Math.max(0, Number(raw.gracePeriodDays ?? DEFAULT_LIBRARY_SETTINGS.gracePeriodDays) || 0)),
  maxRenewals: Math.min(20, Math.max(0, Number(raw.maxRenewals ?? DEFAULT_LIBRARY_SETTINGS.maxRenewals) || 0)),
  allowDuplicateCopy: Boolean(raw.allowDuplicateCopy ?? DEFAULT_LIBRARY_SETTINGS.allowDuplicateCopy),
  blockTcWithUnreturnedOrFines: Boolean(
    raw.blockTcWithUnreturnedOrFines ?? DEFAULT_LIBRARY_SETTINGS.blockTcWithUnreturnedOrFines
  ),
});

export async function readLibrarySettings(req) {
  const schoolId = getSchool(req);
  if (checkFallback()) {
    const raw = FallbackDb.getSettings() || {};
    return normalizeLibrarySettings(raw.librarySettings || {});
  }
  const doc = await Setting.findOne({ schoolId }).select('librarySettings').lean();
  return normalizeLibrarySettings(doc?.librarySettings || {});
}

export async function saveLibrarySettings(req) {
  const scope = getAcademicScope();
  if (scope?.readOnly) throw procurementError('Select the active academic session to make changes.', 409);
  const schoolId = getSchool(req);
  const next = normalizeLibrarySettings(req.body || {});
  const who = actor(req);

  if (checkFallback()) {
    FallbackDb.updateSettings({ librarySettings: next });
    await writeProcurement(req, ['libraryEvents'], async (store) => {
      await store.create('libraryEvents', {
        event: 'settingsUpdated',
        details: `Loan limit ${next.maxBooksPerStudent} (student) / ${next.maxBooksPerStaff} (staff), ₹${next.finePerDay}/day fine after ${next.gracePeriodDays}d grace`,
        actorId: who.id,
        actorName: who.name,
      });
    });
  } else {
    await Setting.findOneAndUpdate(
      { schoolId },
      { $set: { librarySettings: next }, $inc: { libraryVersion: 1 }, $setOnInsert: { schoolId } },
      { upsert: true, new: true }
    );
    await writeProcurement(req, ['libraryEvents'], async (store) => {
      await store.create('libraryEvents', {
        event: 'settingsUpdated',
        details: `Loan limit ${next.maxBooksPerStudent} (student) / ${next.maxBooksPerStaff} (staff), fine ${next.finePerDay}/day after ${next.gracePeriodDays}d grace`,
        actorId: who.id,
        actorName: who.name,
      });
    });
  }

  try {
    await logActivity({
      userId: who.id || req.user?.id,
      action: 'UPDATE_LIBRARY_SETTINGS',
      module: 'library',
      details: `Updated library circulation & fine settings`,
    });
  } catch {
    // non-blocking
  }

  return { settings: next };
}

export const formatBookRecord = (book) => {
  const totalQty = Math.max(0, Number(book?.totalQty) || 0);
  const issuedQty = Math.max(0, Number(book?.issuedQty) || 0);
  return {
    ...book,
    _id: String(recordId(book) || ''),
    id: String(recordId(book) || ''),
    title: book?.title || '',
    isbn: book?.isbn || '',
    author: book?.author || '',
    category: book?.category || 'General',
    publisher: book?.publisher || '',
    edition: book?.edition || '',
    publishedYear: book?.publishedYear || null,
    rackLocation: book?.rackLocation || '',
    language: book?.language || 'English',
    accessionPrefix: book?.accessionPrefix || 'BK',
    price: Number(book?.price) || 0,
    description: book?.description || '',
    totalQty,
    issuedQty,
    availableQty: Math.max(0, totalQty - issuedQty),
    status: book?.status === 'archived' ? 'archived' : 'active',
  };
};

export const computeLoanMetrics = (loan, settings, todayDay = toIstDayString(new Date())) => {
  const isReturned = Boolean(loan.returnDate) || loan.status === 'returned' || loan.status === 'lost';
  const status = loan.status === 'lost' ? 'lost' : isReturned ? 'returned' : 'issued';
  const dueDay = toIstDayString(loan.dueDate);
  const returnDay = toIstDayString(loan.returnDate);
  const compareEndDay = isReturned && returnDay ? returnDay : todayDay;
  const overdueDays =
    dueDay && compareEndDay && compareEndDay > dueDay ? diffIstDays(dueDay, compareEndDay) : 0;
  const billableDays = Math.max(0, overdueDays - (settings?.gracePeriodDays || 0));
  const isOverdue = status === 'issued' && overdueDays > 0;
  const storedFine = roundMoney(Number(loan.fine) || 0);
  const estimatedFine = isReturned
    ? storedFine
    : roundMoney(billableDays * (settings?.finePerDay || 0));
  const effectiveFine = isReturned ? storedFine : Math.max(storedFine, estimatedFine);
  const finePaid = roundMoney(Number(loan.finePaid) || 0);
  const fineWaived = roundMoney(Number(loan.fineWaived) || 0);
  const fineDue = Math.max(0, roundMoney(effectiveFine - finePaid - fineWaived));
  let fineStatus = 'none';
  if (effectiveFine > 0) {
    if (fineDue <= 0) {
      fineStatus = fineWaived >= effectiveFine ? 'waived' : 'paid';
    } else if (finePaid > 0 || fineWaived > 0) {
      fineStatus = 'partial';
    } else {
      fineStatus = 'unpaid';
    }
  }
  return {
    status,
    displayStatus: isOverdue ? 'overdue' : status,
    isOverdue,
    overdueDays,
    estimatedFine,
    fine: effectiveFine,
    finePaid,
    fineWaived,
    fineDue,
    fineStatus,
  };
};

async function hydrateLoans(store, rawLoans, settings, scope) {
  const loans = Array.isArray(rawLoans) ? rawLoans : [];
  if (!loans.length) return [];

  const bookIds = [...new Set(loans.map((l) => String(recordId(l.bookId) || l.bookId || '')).filter(Boolean))];
  const studentIds = [...new Set(loans.map((l) => String(recordId(l.studentId) || l.studentId || '')).filter(Boolean))];
  const staffIds = [...new Set(loans.map((l) => String(recordId(l.staffId) || l.staffId || '')).filter(Boolean))];

  const [books, students, users] = await Promise.all([
    bookIds.length ? store.byIds('books', bookIds) : [],
    studentIds.length ? store.byIds('students', studentIds) : [],
    staffIds.length ? store.byIds('users', staffIds) : [],
  ]);

  const bookMap = new Map();
  books.forEach((b) => recordIds(b).forEach((k) => bookMap.set(k, formatBookRecord(b))));

  const studentMap = new Map();
  students.forEach((s) => recordIds(s).forEach((k) => studentMap.set(k, s)));

  const userMap = new Map();
  users.forEach((u) => recordIds(u).forEach((k) => userMap.set(k, u)));

  const todayDay = toIstDayString(new Date());
  const currentSessionId = scope?.sessionId ? String(scope.sessionId) : '';

  return loans
    .map((loan) => {
      const loanId = String(recordId(loan) || '');
      const bId = String(recordId(loan.bookId) || loan.bookId || '');
      const sId = String(recordId(loan.studentId) || loan.studentId || '');
      const uId = String(recordId(loan.staffId) || loan.staffId || '');
      const bookObj = bookMap.get(bId) || (loan.bookTitle ? {
        _id: bId,
        id: bId,
        title: loan.bookTitle,
        isbn: loan.bookIsbn || '',
        author: loan.bookAuthor || '',
        category: '',
        rackLocation: '',
        price: 0,
      } : null);
      const studentObj = studentMap.get(sId) || null;
      const staffObj = userMap.get(uId) || null;
      const borrowerType = loan.borrowerType === 'staff' || (!sId && uId) ? 'staff' : 'student';

      const borrowerName =
        borrowerType === 'staff'
          ? staffObj?.name || loan.borrowerName || 'Staff Member'
          : studentObj?.name || loan.borrowerName || 'Student';
      const borrowerCode =
        borrowerType === 'staff'
          ? staffObj?.employeeId || staffObj?.username || loan.borrowerCode || ''
          : studentObj?.admissionNumber || loan.borrowerCode || '';

      const className = loan.className || studentObj?.className || '';
      const sectionName = loan.sectionName || studentObj?.sectionName || '';
      const metrics = computeLoanMetrics(loan, settings, todayDay);
      const loanSessionId = loan.sessionId ? String(recordId(loan.sessionId) || loan.sessionId) : '';
      const isCarryover =
        Boolean(currentSessionId && loanSessionId && loanSessionId !== currentSessionId && metrics.status === 'issued');

      return {
        ...loan,
        _id: loanId,
        id: loanId,
        bookId: bId,
        bookTitle: bookObj?.title || loan.bookTitle || 'Book',
        bookIsbn: bookObj?.isbn || loan.bookIsbn || '',
        bookAuthor: bookObj?.author || loan.bookAuthor || '',
        book: bookObj,
        borrowerType,
        studentId: sId || null,
        staffId: uId || null,
        student: studentObj
          ? {
              _id: String(recordId(studentObj)),
              id: String(recordId(studentObj)),
              name: studentObj.name,
              admissionNumber: studentObj.admissionNumber,
              className,
              sectionName,
              phone: studentObj.phone || '',
            }
          : borrowerType === 'student'
            ? { name: borrowerName, admissionNumber: borrowerCode, className, sectionName }
            : null,
        staff: staffObj
          ? {
              _id: String(recordId(staffObj)),
              id: String(recordId(staffObj)),
              name: staffObj.name,
              employeeId: staffObj.employeeId || '',
              role: staffObj.role || '',
              email: staffObj.email || '',
            }
          : null,
        borrower: {
          id: borrowerType === 'staff' ? uId : sId,
          type: borrowerType,
          name: borrowerName,
          code: borrowerCode,
          role: borrowerType === 'staff' ? staffObj?.role || loan.borrowerRole || 'staff' : 'student',
          className,
          sectionName,
        },
        borrowerName,
        borrowerCode,
        className,
        sectionName,
        renewCount: Number(loan.renewCount) || 0,
        sessionId: loanSessionId || null,
        isCarryover,
        ...metrics,
      };
    })
    .sort((a, b) => {
      if (a.status === 'issued' && b.status !== 'issued') return -1;
      if (a.status !== 'issued' && b.status === 'issued') return 1;
      if (a.isOverdue && !b.isOverdue) return -1;
      if (!a.isOverdue && b.isOverdue) return 1;
      return new Date(b.issueDate || b.createdAt || 0) - new Date(a.issueDate || a.createdAt || 0);
    });
}

async function resolveVisibleLoans(req, store, loans) {
  const role = normalizeRole(req.user?.role);
  if (role === 'student') {
    const actorIds = new Set([req.user?.profileId, req.user?._id, req.user?.id].filter(Boolean).map(String));
    const allStudents = await store.find('students');
    allStudents
      .filter((s) => actorIds.has(String(s._id || s.id)) || actorIds.has(String(s.userId || s.user || '')))
      .forEach((s) => recordIds(s).forEach((k) => actorIds.add(k)));
    return loans.filter((l) => l.borrowerType === 'student' && actorIds.has(String(l.studentId)));
  }

  if (role === 'parent') {
    const actorIds = new Set([req.user?.profileId, req.user?._id, req.user?.id].filter(Boolean).map(String));
    const parents = await store.find('parents');
    const matchedParent = parents.find((p) => actorIds.has(String(recordId(p))) || actorIds.has(String(p.user || p.userId || '')));
    const childIds = new Set((matchedParent?.students || []).map(String));
    return loans.filter((l) => l.borrowerType === 'student' && childIds.has(String(l.studentId)));
  }

  const viewScope = req.roleAccess?.viewScope;
  if (viewScope === 'assigned_only') {
    const userId = String(req.user?._id || req.user?.id || '');
    const teachers = await store.find('teachers');
    const teacher = teachers.find(
      (t) =>
        String(t.user || t.userId || '') === userId ||
        String(recordId(t)) === String(req.user?.profileId || '')
    );
    const assignedClassNames = new Set(
      [
        ...(Array.isArray(teacher?.classesAssigned) ? teacher.classesAssigned : []),
        teacher?.classTeacherOf ? String(teacher.classTeacherOf).split(/\s*-\s*/)[0].trim() : '',
      ]
        .filter(Boolean)
        .map((c) => c.toLowerCase())
    );
    return loans.filter((l) => {
      if (l.borrowerType === 'staff' && String(l.staffId) === userId) return true;
      return l.borrowerType === 'student' && l.className && assignedClassNames.has(l.className.toLowerCase());
    });
  }

  return loans;
}

function summarizeWorkspace(books, loans) {
  const activeBooks = books.filter((b) => b.status !== 'archived');
  const totalTitles = activeBooks.length;
  const archivedTitles = books.length - totalTitles;
  const totalCopies = activeBooks.reduce((sum, b) => sum + b.totalQty, 0);
  const issuedCopies = activeBooks.reduce((sum, b) => sum + b.issuedQty, 0);
  const availableCopies = activeBooks.reduce((sum, b) => sum + b.availableQty, 0);

  let activeLoans = 0;
  let studentLoans = 0;
  let staffLoans = 0;
  let overdueCount = 0;
  let returnedCount = 0;
  let lostCount = 0;
  let totalFinesAssessed = 0;
  let totalFinesCollected = 0;
  let totalFinesWaived = 0;
  let pendingFines = 0;

  for (const l of loans) {
    if (l.status === 'issued') {
      activeLoans += 1;
      if (l.borrowerType === 'staff') staffLoans += 1;
      else studentLoans += 1;
      if (l.isOverdue) overdueCount += 1;
    } else if (l.status === 'returned') {
      returnedCount += 1;
    } else if (l.status === 'lost') {
      lostCount += 1;
    }
    totalFinesAssessed += Number(l.fine) || 0;
    totalFinesCollected += Number(l.finePaid) || 0;
    totalFinesWaived += Number(l.fineWaived) || 0;
    pendingFines += Number(l.fineDue) || 0;
  }

  return {
    totalTitles,
    archivedTitles,
    totalCopies,
    issuedCopies,
    availableCopies,
    activeLoans,
    studentLoans,
    staffLoans,
    overdueCount,
    returnedCount,
    lostCount,
    totalFinesAssessed: roundMoney(totalFinesAssessed),
    totalFinesCollected: roundMoney(totalFinesCollected),
    totalFinesWaived: roundMoney(totalFinesWaived),
    pendingFines: roundMoney(pendingFines),
  };
}

export async function getLibraryBooks(req) {
  const store = readProcurement(req);
  const search = cleanText(req.query?.search).toLowerCase();
  const category = cleanText(req.query?.category);
  const availability = cleanText(req.query?.availability);
  const statusFilter = cleanText(req.query?.status) || 'active';

  const rawBooks = await store.find('books');
  let list = rawBooks.map(formatBookRecord);

  if (statusFilter !== 'all') {
    list = list.filter((b) => b.status === statusFilter);
  }
  if (category && category !== 'all') {
    list = list.filter((b) => b.category.toLowerCase() === category.toLowerCase());
  }
  if (availability === 'available') {
    list = list.filter((b) => b.availableQty > 0);
  } else if (availability === 'out-of-stock') {
    list = list.filter((b) => b.availableQty <= 0);
  }
  if (search) {
    list = list.filter((b) =>
      [b.title, b.author, b.isbn, b.category, b.publisher, b.rackLocation]
        .some((field) => String(field || '').toLowerCase().includes(search))
    );
  }

  list.sort((a, b) => a.title.localeCompare(b.title));
  return { books: list };
}

export async function getLibraryIssues(req) {
  const store = readProcurement(req);
  const scope = getAcademicScope();
  const settings = await readLibrarySettings(req);
  const rawLoans = await store.find('library');

  const scopedLoans = scope?.sessionId
    ? rawLoans.filter((l) => {
        const sameSession = String(recordId(l.sessionId) || l.sessionId || '') === String(scope.sessionId);
        const stillOpen = !l.returnDate && l.status !== 'returned' && l.status !== 'lost';
        const unpaidFine = Number(l.fine || 0) - Number(l.finePaid || 0) - Number(l.fineWaived || 0) > 0;
        if (scope.readOnly) return sameSession;
        return sameSession || stillOpen || unpaidFine;
      })
    : rawLoans;

  const hydrated = await hydrateLoans(store, scopedLoans, settings, scope);
  let visible = await resolveVisibleLoans(req, store, hydrated);
  if (req.query?.report === 'true') {
    const excluded = new Set(await unavailableStudentIds(req));
    visible = visible.filter((loan) => !excluded.has(String(loan.studentId)));
  }

  const search = cleanText(req.query?.search).toLowerCase();
  const statusFilter = cleanText(req.query?.status);
  const borrowerType = cleanText(req.query?.borrowerType);
  const bookIdFilter = cleanText(req.query?.bookId);

  if (statusFilter && statusFilter !== 'all') {
    if (statusFilter === 'overdue') {
      visible = visible.filter((l) => l.isOverdue);
    } else if (statusFilter === 'carryover') {
      visible = visible.filter((l) => l.isCarryover);
    } else if (statusFilter === 'unpaid-fines') {
      visible = visible.filter((l) => l.fineDue > 0);
    } else {
      visible = visible.filter((l) => l.status === statusFilter);
    }
  }
  if (borrowerType && borrowerType !== 'all') {
    visible = visible.filter((l) => l.borrowerType === borrowerType);
  }
  if (bookIdFilter) {
    visible = visible.filter((l) => String(l.bookId) === bookIdFilter);
  }
  if (search) {
    visible = visible.filter((l) =>
      [l.bookTitle, l.bookIsbn, l.borrowerName, l.borrowerCode, l.className, l.accessionNumber]
        .some((field) => String(field || '').toLowerCase().includes(search))
    );
  }

  return { issues: visible };
}

export async function getLibraryWorkspace(req) {
  const store = readProcurement(req);
  const scope = getAcademicScope();
  const settings = await readLibrarySettings(req);

  const [rawBooks, issuesRes] = await Promise.all([
    store.find('books'),
    getLibraryIssues(req),
  ]);

  const books = rawBooks.map(formatBookRecord).sort((a, b) => a.title.localeCompare(b.title));
  const issues = issuesRes.issues;
  const summary = summarizeWorkspace(books, issues);
  const categorySet = new Set([
    ...DEFAULT_BOOK_CATEGORIES,
    ...books.map((b) => b.category).filter(Boolean),
  ]);

  const access = req.roleAccess;
  const canDo = (btn) => allowsRoleAccess(access, 'library', btn);

  return {
    books,
    issues,
    summary,
    settings,
    categories: [...categorySet].sort((a, b) => a.localeCompare(b)),
    readOnly: Boolean(scope?.readOnly),
    session: scope?.session
      ? {
          id: scope.sessionId,
          sessionName: scope.session.sessionName,
          isCurrent: Boolean(scope.session.isCurrent),
        }
      : null,
    permissions: {
      canAddBook: canDo('ADD_BOOK'),
      canEditBook: canDo('EDIT_BOOK'),
      canDeleteBook: canDo('DELETE_BOOK'),
      canIssueBook: canDo('ISSUE_BOOK'),
      canReturnBook: canDo('RETURN_BOOK'),
      canRenewBook: canDo('RENEW_BOOK'),
      canManageFines: canDo('MANAGE_LIBRARY_FINES'),
      canUpdateSettings: canDo('UPDATE_LIBRARY_SETTINGS'),
    },
  };
}

export async function saveBook(req, id = undefined) {
  const scope = getAcademicScope();
  if (scope?.readOnly) throw procurementError('Select the active academic session to make changes.', 409);

  const title = cleanText(req.body?.title);
  const author = cleanText(req.body?.author);
  const isbn = normalizeIsbn(req.body?.isbn);
  const category = cleanText(req.body?.category);
  const publisher = cleanText(req.body?.publisher);
  const edition = cleanText(req.body?.edition);
  const language = cleanText(req.body?.language) || 'English';
  const rackLocation = cleanText(req.body?.rackLocation);
  const description = cleanText(req.body?.description);
  const accessionPrefix = (cleanText(req.body?.accessionPrefix) || 'BK').toUpperCase().slice(0, 10);
  const publishedYear = req.body?.publishedYear
    ? safePositiveInt(req.body.publishedYear, 'Published year', { min: 1400, max: new Date().getFullYear() + 1 })
    : null;
  const price = safeMoney(req.body?.price, 'Book price');
  const totalQty = safePositiveInt(req.body?.totalQty ?? req.body?.quantity ?? 1, 'Total copies', { min: id ? 0 : 1 });

  if (!title || !author || !isbn || !category) {
    throw procurementError('Title, author, ISBN, and category are required.', 400);
  }
  if (totalQty === null) {
    throw procurementError('Enter a valid whole number for total copies.', 400);
  }

  const who = actor(req);
  const saved = await writeProcurement(req, ['books', 'library', 'libraryEvents'], async (store) => {
    await store.lockLibrary();
    const allBooks = await store.find('books');
    const duplicate = allBooks.find(
      (b) => isbnKey(b.isbn) === isbnKey(isbn) && (!id || String(recordId(b)) !== String(id))
    );
    if (duplicate) {
      throw procurementError(`Another catalog entry already uses ISBN "${isbn}".`, 409);
    }

    if (id) {
      const existing = await store.get('books', id);
      if (!existing) throw procurementError('Book not found.', 404);
      const issuedQty = Math.max(0, Number(existing.issuedQty) || 0);
      if (totalQty < issuedQty) {
        throw procurementError(
          `Cannot reduce total copies to ${totalQty}; ${issuedQty} copies are currently issued.`,
          409
        );
      }

      const updated = await store.update('books', id, {
        title,
        author,
        isbn,
        category,
        publisher,
        edition,
        publishedYear,
        rackLocation,
        language,
        accessionPrefix,
        price,
        description,
        totalQty,
      });

      await store.create('libraryEvents', {
        bookId: recordId(updated),
        bookTitle: updated.title,
        event: 'bookUpdated',
        details: `Updated stock (${totalQty} copies) and catalog metadata`,
        actorId: who.id,
        actorName: who.name,
      });

      return formatBookRecord(updated);
    }

    const created = await store.create('books', {
      title,
      author,
      isbn,
      category,
      publisher,
      edition,
      publishedYear,
      rackLocation,
      language,
      accessionPrefix,
      price,
      description,
      totalQty,
      issuedQty: 0,
      status: 'active',
    });

    await store.create('libraryEvents', {
      bookId: recordId(created),
      bookTitle: created.title,
      event: 'bookCreated',
      details: `Added ${totalQty} copy/copies (ISBN: ${isbn})`,
      actorId: who.id,
      actorName: who.name,
    });

    return formatBookRecord(created);
  });

  try {
    await logActivity({
      userId: who.id || req.user?.id,
      action: id ? 'EDIT_BOOK' : 'ADD_BOOK',
      module: 'library',
      details: `${id ? 'Updated' : 'Cataloged'} book "${saved.title}" (${saved.isbn})`,
    });
  } catch {
    // non-blocking
  }

  return saved;
}

export async function setBookStatus(req, id, targetStatus) {
  const scope = getAcademicScope();
  if (scope?.readOnly) throw procurementError('Select the active academic session to make changes.', 409);

  const status = targetStatus === 'archived' ? 'archived' : 'active';
  const who = actor(req);

  const updated = await writeProcurement(req, ['books', 'library', 'libraryEvents'], async (store) => {
    await store.lockLibrary();
    const existing = await store.get('books', id);
    if (!existing) throw procurementError('Book not found.', 404);
    if (status === 'archived' && Number(existing.issuedQty) > 0) {
      throw procurementError(
        `Cannot archive "${existing.title}" while ${existing.issuedQty} copy/copies remain issued.`,
        409
      );
    }

    const saved = await store.update('books', id, { status });
    await store.create('libraryEvents', {
      bookId: recordId(saved),
      bookTitle: saved.title,
      event: status === 'archived' ? 'bookArchived' : 'bookRestored',
      details: status === 'archived' ? 'Book archived from active circulation' : 'Book restored to active catalog',
      actorId: who.id,
      actorName: who.name,
    });

    return formatBookRecord(saved);
  });

  return updated;
}

export async function deleteBook(req, id) {
  const scope = getAcademicScope();
  if (scope?.readOnly) throw procurementError('Select the active academic session to make changes.', 409);

  const who = actor(req);
  await writeProcurement(req, ['books', 'library', 'syllabus', 'libraryEvents'], async (store) => {
    await store.lockLibrary();
    const existing = await store.get('books', id);
    if (!existing) throw procurementError('Book not found.', 404);
    if (Number(existing.issuedQty) > 0) {
      throw procurementError('Cannot delete a book that still has issued copies.', 409);
    }

    const loans = await store.find('library');
    if (loans.some((l) => String(l.bookId) === String(id))) {
      throw procurementError(
        'This book has past circulation records and cannot be permanently deleted. Archive it instead.',
        409
      );
    }

    const syllabuses = await store.find('syllabus');
    const referencedInSyllabus = syllabuses.some((s) =>
      (s.subjects || []).some((sub) =>
        (sub.books || []).some((bk) => String(bk.catalogBookId || '') === String(id))
      )
    );
    if (referencedInSyllabus) {
      throw procurementError(
        'This book is linked to a class syllabus. Archive it instead of deleting.',
        409
      );
    }

    await store.remove('books', id);
    await store.create('libraryEvents', {
      bookId: recordId(existing),
      bookTitle: existing.title,
      event: 'bookDeleted',
      details: `Removed catalog entry "${existing.title}" (${existing.isbn})`,
      actorId: who.id,
      actorName: who.name,
    });
  });

  try {
    await logActivity({
      userId: who.id || req.user?.id,
      action: 'DELETE_BOOK',
      module: 'library',
      details: `Deleted library book ID ${id}`,
    });
  } catch {
    // non-blocking
  }

  return { deletedId: String(id) };
}

export async function searchBorrowers(req) {
  const store = readProcurement(req);
  const scope = getAcademicScope();
  const type = cleanText(req.query?.type) || 'student';
  const search = cleanText(req.query?.search).toLowerCase();
  const limit = Math.min(50, Math.max(1, Number(req.query?.limit) || 25));

  const settings = await readLibrarySettings(req);
  const rawLoans = await store.find('library');
  const activeCounts = new Map();
  const fineTotals = new Map();

  for (const l of rawLoans) {
    const bId = l.borrowerType === 'staff' ? String(l.staffId || '') : String(l.studentId || '');
    if (!bId) continue;
    const isActive = !l.returnDate && l.status !== 'returned' && l.status !== 'lost';
    if (isActive) activeCounts.set(bId, (activeCounts.get(bId) || 0) + 1);
    const fineDue = Math.max(0, roundMoney((Number(l.fine) || 0) - (Number(l.finePaid) || 0) - (Number(l.fineWaived) || 0)));
    if (fineDue > 0) fineTotals.set(bId, roundMoney((fineTotals.get(bId) || 0) + fineDue));
  }

  const results = [];

  if (type === 'student' || type === 'all') {
    const [students, enrollments, sessions] = await Promise.all([
      store.find('students'),
      store.find('studentSessionHistories'),
      store.find('academicSessions'),
    ]);
    const currentSession = scope?.session || sessions.find((s) => s.isCurrent) || null;
    const currentSessionId = currentSession ? String(recordId(currentSession)) : '';

    const activeEnrollMap = new Map();
    if (currentSessionId) {
      enrollments
        .filter((e) => String(e.sessionId) === currentSessionId && e.status === 'active')
        .forEach((e) => activeEnrollMap.set(String(e.studentId), e));
    }

    for (const s of students) {
      const sId = String(recordId(s));
      if (s.status && s.status !== 'active') continue;
      const enrollment = activeEnrollMap.get(sId);
      if (currentSessionId && activeEnrollMap.size > 0 && !enrollment) continue;

      const className = enrollment?.className || s.className || '';
      const sectionName = enrollment?.sectionName || s.sectionName || '';
      if (
        search &&
        ![s.name, s.admissionNumber, s.rollNumber, className, sectionName, s.phone]
          .some((f) => String(f || '').toLowerCase().includes(search))
      ) {
        continue;
      }

      const activeBorrowed = activeCounts.get(sId) || 0;
      results.push({
        id: sId,
        _id: sId,
        borrowerType: 'student',
        name: s.name || 'Student',
        code: s.admissionNumber || '',
        subtitle: [className, sectionName, s.admissionNumber].filter(Boolean).join(' · '),
        className,
        sectionName,
        activeBorrowed,
        borrowLimit: settings.maxBooksPerStudent,
        canBorrowMore: activeBorrowed < settings.maxBooksPerStudent,
        unpaidFines: fineTotals.get(sId) || 0,
      });
    }
  }

  if (type === 'staff' || type === 'all') {
    const users = await store.find('users');
    for (const u of users) {
      const role = normalizeRole(u.role);
      if (['student', 'parent'].includes(role) || u.isActive === false) continue;
      const uId = String(recordId(u));
      if (
        search &&
        ![u.name, u.employeeId, u.username, u.email, u.designation, role]
          .some((f) => String(f || '').toLowerCase().includes(search))
      ) {
        continue;
      }

      const activeBorrowed = activeCounts.get(uId) || 0;
      results.push({
        id: uId,
        _id: uId,
        borrowerType: 'staff',
        name: u.name || 'Staff Member',
        code: u.employeeId || u.username || '',
        subtitle: [u.designation || role, u.employeeId || u.username].filter(Boolean).join(' · '),
        role,
        activeBorrowed,
        borrowLimit: settings.maxBooksPerStaff,
        canBorrowMore: activeBorrowed < settings.maxBooksPerStaff,
        unpaidFines: fineTotals.get(uId) || 0,
      });
    }
  }

  results.sort((a, b) => a.name.localeCompare(b.name));
  return {
    borrowers: results.slice(0, limit),
    students: results.filter((r) => r.borrowerType === 'student').slice(0, limit),
  };
}

export async function issueBook(req) {
  const scope = getAcademicScope();
  if (scope?.readOnly) throw procurementError('Select the active academic session to make changes.', 409);

  const bookId = cleanText(req.body?.bookId);
  const requestedType = cleanText(req.body?.borrowerType).toLowerCase() === 'staff' ? 'staff' : 'student';
  const studentId = cleanText(req.body?.studentId);
  const staffId = cleanText(req.body?.staffId);
  const borrowerId = requestedType === 'staff' ? staffId || cleanText(req.body?.borrowerId) : studentId || cleanText(req.body?.borrowerId);
  const accessionNumber = cleanText(req.body?.accessionNumber);
  const notes = cleanText(req.body?.notes);

  if (!bookId || !borrowerId) {
    throw procurementError(
      requestedType === 'staff' ? 'Choose a book and staff member.' : 'Choose a book and student.',
      400
    );
  }

  const settings = await readLibrarySettings(req);
  const now = new Date();
  const todayDay = toIstDayString(now);

  let due;
  if (req.body?.dueDate) {
    due = new Date(req.body.dueDate);
    if (!Number.isFinite(due.getTime())) {
      throw procurementError('Enter a valid due date.', 400);
    }
    const dueDay = toIstDayString(due);
    if (dueDay && todayDay && dueDay < todayDay) {
      throw procurementError('Due date cannot be in the past.', 400);
    }
  } else {
    due = addDaysIso(now, settings.defaultLoanDays);
  }

  const who = actor(req);

  const result = await writeProcurement(
    req,
    ['books', 'library', 'academicSessions', 'students', 'studentSessionHistories', 'users', 'libraryEvents'],
    async (store) => {
      await store.lockLibrary();

      const book = await store.get('books', bookId);
      if (!book) throw procurementError('Book not found.', 404);
      if (book.status === 'archived') {
        throw procurementError(`"${book.title}" is archived and cannot be issued.`, 409);
      }
      const totalQty = Number(book.totalQty) || 0;
      const issuedQty = Number(book.issuedQty) || 0;
      if (issuedQty >= totalQty) {
        throw procurementError(`No available copies of "${book.title}".`, 409);
      }

      const sessions = await store.find('academicSessions');
      const activeSession =
        (scope?.sessionId ? await store.get('academicSessions', scope.sessionId) : null) ||
        sessions.find((s) => s.isCurrent) ||
        null;

      if (scope?.sessionId && !activeSession?.isCurrent) {
        throw procurementError('Select the active academic session to issue books.', 409);
      }

      const allLoans = await store.find('library');
      let borrowerSnapshot = {};
      let activeForBorrower = [];

      if (requestedType === 'staff') {
        const staff = await store.get('users', borrowerId);
        if (!staff || staff.isActive === false || ['student', 'parent'].includes(normalizeRole(staff.role))) {
          throw procurementError('Select an active staff member.', 404);
        }
        const sIds = new Set(recordIds(staff));
        activeForBorrower = allLoans.filter(
          (l) => l.borrowerType === 'staff' && sIds.has(String(l.staffId)) && !l.returnDate && l.status !== 'returned' && l.status !== 'lost'
        );
        if (activeForBorrower.length >= settings.maxBooksPerStaff) {
          throw procurementError(
            `${staff.name} already has ${activeForBorrower.length} active loans (limit: ${settings.maxBooksPerStaff}).`,
            409
          );
        }
        if (!settings.allowDuplicateCopy && activeForBorrower.some((l) => String(l.bookId) === String(recordId(book)))) {
          throw procurementError(`${staff.name} already has an active copy of "${book.title}".`, 409);
        }

        borrowerSnapshot = {
          borrowerType: 'staff',
          staffId: recordId(staff),
          borrowerName: staff.name,
          borrowerCode: staff.employeeId || staff.username || '',
          borrowerRole: normalizeRole(staff.role),
        };
      } else {
        const student = await store.get('students', borrowerId);
        if (!student) throw procurementError('Student not found.', 404);
        if (student.status && student.status !== 'active') {
          throw procurementError('Cannot issue books to an inactive or passed-out student.', 409);
        }

        let enrollment = null;
        if (activeSession) {
          enrollment = await store.one('studentSessionHistories', {
            sessionId: recordId(activeSession),
            studentId: recordId(student),
            status: 'active',
          });
          const anyEnrollments = await store.find('studentSessionHistories', {
            sessionId: recordId(activeSession),
          });
          if (anyEnrollments.length > 0 && !enrollment) {
            throw procurementError('Select a student enrolled in the active academic session.', 409);
          }
        }

        const stIds = new Set(recordIds(student));
        activeForBorrower = allLoans.filter(
          (l) => l.borrowerType !== 'staff' && stIds.has(String(l.studentId)) && !l.returnDate && l.status !== 'returned' && l.status !== 'lost'
        );
        if (activeForBorrower.length >= settings.maxBooksPerStudent) {
          throw procurementError(
            `${student.name} already has ${activeForBorrower.length} active loans (limit: ${settings.maxBooksPerStudent}).`,
            409
          );
        }
        if (!settings.allowDuplicateCopy && activeForBorrower.some((l) => String(l.bookId) === String(recordId(book)))) {
          throw procurementError(`${student.name} already has an active copy of "${book.title}".`, 409);
        }

        borrowerSnapshot = {
          borrowerType: 'student',
          studentId: recordId(student),
          borrowerName: student.name,
          borrowerCode: student.admissionNumber || '',
          borrowerRole: 'student',
          classId: enrollment?.classId || student.classId || '',
          className: enrollment?.className || student.className || '',
          sectionId: enrollment?.sectionId || student.sectionId || '',
          sectionName: enrollment?.sectionName || student.sectionName || '',
        };
      }

      const generatedTag =
        accessionNumber ||
        `${book.accessionPrefix || 'BK'}-${String(issuedQty + 1).padStart(3, '0')}`;

      const created = await store.create('library', {
        bookId: recordId(book),
        bookTitle: book.title,
        bookIsbn: book.isbn,
        bookAuthor: book.author,
        accessionNumber: generatedTag,
        ...borrowerSnapshot,
        ...(activeSession && {
          sessionId: recordId(activeSession),
          sessionName: activeSession.sessionName || '',
        }),
        status: 'issued',
        issueDate: now,
        dueDate: due,
        returnDate: null,
        renewCount: 0,
        fine: 0,
        finePaid: 0,
        fineWaived: 0,
        fineStatus: 'none',
        notes,
        issuedBy: who.id,
        issuedByName: who.name,
      });

      await store.update('books', recordId(book), { issuedQty: issuedQty + 1 });

      await store.create('libraryEvents', {
        bookId: recordId(book),
        bookTitle: book.title,
        loanId: recordId(created),
        borrowerName: borrowerSnapshot.borrowerName,
        borrowerType: borrowerSnapshot.borrowerType,
        event: 'bookIssued',
        details: `Issued copy ${generatedTag} due ${toIstDayString(due)}`,
        actorId: who.id,
        actorName: who.name,
      });

      const [hydrated] = await hydrateLoans(store, [created], settings, scope);
      return hydrated;
    }
  );

  try {
    await logActivity({
      userId: who.id || req.user?.id,
      action: 'ISSUE_BOOK',
      module: 'library',
      details: `Issued "${result.bookTitle}" to ${result.borrowerName}`,
    });
  } catch {
    // non-blocking
  }

  return result;
}

export async function returnBook(req, loanId) {
  const scope = getAcademicScope();
  if (scope?.readOnly) throw procurementError('Select the active academic session to make changes.', 409);

  const conditionRaw = cleanText(req.body?.condition).toLowerCase();
  const condition = ['good', 'damaged', 'lost'].includes(conditionRaw) ? conditionRaw : 'good';
  const writeOffLostCopy = Boolean(req.body?.writeOffLostCopy);
  const collectFineNow = Boolean(req.body?.collectFineNow);
  const waiveFine = Boolean(req.body?.waiveFine);
  const fineReference = cleanText(req.body?.fineReference);
  const notes = cleanText(req.body?.notes);
  const customReturnDate = req.body?.returnDate ? new Date(req.body.returnDate) : new Date();
  if (!Number.isFinite(customReturnDate.getTime())) {
    throw procurementError('Enter a valid return date.', 400);
  }

  const settings = await readLibrarySettings(req);
  const who = actor(req);

  const returned = await writeProcurement(req, ['books', 'library', 'libraryEvents'], async (store) => {
    await store.lockLibrary();
    const loan = await store.get('library', loanId);
    if (!loan) throw procurementError('Loan record not found.', 404);
    if (loan.returnDate || loan.status === 'returned' || loan.status === 'lost') {
      throw procurementError('This book has already been checked back in.', 409);
    }

    const issueDay = toIstDayString(loan.issueDate);
    const returnDay = toIstDayString(customReturnDate);
    if (issueDay && returnDay && returnDay < issueDay) {
      throw procurementError('Return date cannot be earlier than the issue date.', 400);
    }

    const book = await store.get('books', loan.bookId);
    const metrics = computeLoanMetrics(loan, settings, returnDay);
    const defaultFine =
      condition === 'lost' && Number(book?.price) > 0
        ? roundMoney(metrics.estimatedFine + Number(book.price))
        : metrics.estimatedFine;

    const assessedFine =
      req.body?.fine !== undefined && req.body?.fine !== '' && req.body?.fine !== null
        ? safeMoney(req.body.fine, 'Fine amount')
        : defaultFine;

    let finePaid = Number(loan.finePaid) || 0;
    let fineWaived = Number(loan.fineWaived) || 0;
    let fineStatus = assessedFine > 0 ? 'unpaid' : 'none';
    let finePaidAt = loan.finePaidAt || null;

    if (assessedFine > 0) {
      if (waiveFine) {
        fineWaived = assessedFine;
        finePaid = 0;
        fineStatus = 'waived';
      } else if (collectFineNow) {
        finePaid = assessedFine;
        fineWaived = 0;
        fineStatus = 'paid';
        finePaidAt = customReturnDate;
      }
    }

    const nextStatus = condition === 'lost' ? 'lost' : 'returned';
    const updatedLoan = await store.update('library', loanId, {
      status: nextStatus,
      returnDate: customReturnDate,
      conditionOnReturn: condition,
      fine: assessedFine,
      finePaid,
      fineWaived,
      fineStatus,
      finePaidAt,
      fineReference,
      notes: notes || loan.notes || '',
      returnedBy: who.id,
      returnedByName: who.name,
    });

    if (book) {
      const nextIssuedQty = Math.max(0, (Number(book.issuedQty) || 0) - 1);
      const nextTotalQty =
        condition === 'lost' && writeOffLostCopy
          ? Math.max(nextIssuedQty, (Number(book.totalQty) || 0) - 1)
          : Number(book.totalQty) || 0;

      await store.update('books', recordId(book), {
        issuedQty: nextIssuedQty,
        totalQty: nextTotalQty,
      });
    }

    await store.create('libraryEvents', {
      bookId: loan.bookId,
      bookTitle: book?.title || loan.bookTitle || 'Book',
      loanId: recordId(updatedLoan),
      borrowerName: loan.borrowerName || '',
      borrowerType: loan.borrowerType || 'student',
      event: condition === 'lost' ? 'bookMarkedLost' : 'bookReturned',
      details:
        assessedFine > 0
          ? `Condition: ${condition}. Fine ${assessedFine} (${fineStatus})`
          : `Returned in ${condition} condition`,
      amount: assessedFine,
      actorId: who.id,
      actorName: who.name,
    });

    const [hydrated] = await hydrateLoans(store, [updatedLoan], settings, scope);
    return hydrated;
  });

  try {
    await logActivity({
      userId: who.id || req.user?.id,
      action: 'RETURN_BOOK',
      module: 'library',
      details: `${condition === 'lost' ? 'Marked lost' : 'Returned'} "${returned.bookTitle}" from ${returned.borrowerName}`,
    });
  } catch {
    // non-blocking
  }

  return returned;
}

export async function renewBook(req, loanId) {
  const scope = getAcademicScope();
  if (scope?.readOnly) throw procurementError('Select the active academic session to make changes.', 409);

  const settings = await readLibrarySettings(req);
  const who = actor(req);

  const renewed = await writeProcurement(req, ['library', 'libraryEvents'], async (store) => {
    await store.lockLibrary();
    const loan = await store.get('library', loanId);
    if (!loan) throw procurementError('Loan record not found.', 404);
    if (loan.returnDate || loan.status === 'returned' || loan.status === 'lost') {
      throw procurementError('Only active loans can be renewed.', 409);
    }

    const currentRenewCount = Number(loan.renewCount) || 0;
    if (currentRenewCount >= settings.maxRenewals) {
      throw procurementError(
        `Maximum renewal limit (${settings.maxRenewals}) reached for this loan.`,
        409
      );
    }

    let nextDue;
    if (req.body?.dueDate) {
      nextDue = new Date(req.body.dueDate);
      if (!Number.isFinite(nextDue.getTime())) {
        throw procurementError('Enter a valid renewal due date.', 400);
      }
    } else {
      const baseDate =
        loan.dueDate && new Date(loan.dueDate) > new Date() ? new Date(loan.dueDate) : new Date();
      nextDue = addDaysIso(baseDate, settings.defaultLoanDays);
    }

    const todayDay = toIstDayString(new Date());
    const nextDueDay = toIstDayString(nextDue);
    if (nextDueDay < todayDay) {
      throw procurementError('Renewal due date cannot be in the past.', 400);
    }

    const updated = await store.update('library', loanId, {
      dueDate: nextDue,
      renewCount: currentRenewCount + 1,
      lastRenewedAt: new Date(),
      notes: cleanText(req.body?.notes) || loan.notes || '',
    });

    await store.create('libraryEvents', {
      bookId: loan.bookId,
      bookTitle: loan.bookTitle || 'Book',
      loanId: recordId(updated),
      borrowerName: loan.borrowerName || '',
      borrowerType: loan.borrowerType || 'student',
      event: 'bookRenewed',
      details: `Renewed (#${currentRenewCount + 1}) until ${nextDueDay}`,
      actorId: who.id,
      actorName: who.name,
    });

    const [hydrated] = await hydrateLoans(store, [updated], settings, scope);
    return hydrated;
  });

  return renewed;
}

export async function settleLibraryFine(req, loanId) {
  const scope = getAcademicScope();
  if (scope?.readOnly) throw procurementError('Select the active academic session to make changes.', 409);

  const action = cleanText(req.body?.action).toLowerCase() === 'waive' ? 'waive' : 'pay';
  const reference = cleanText(req.body?.reference);
  const notes = cleanText(req.body?.notes);
  const settings = await readLibrarySettings(req);
  const who = actor(req);

  const updated = await writeProcurement(req, ['library', 'libraryEvents'], async (store) => {
    await store.lockLibrary();
    const loan = await store.get('library', loanId);
    if (!loan) throw procurementError('Loan record not found.', 404);

    const metrics = computeLoanMetrics(loan, settings);
    const totalFine = metrics.fine;
    const remaining = metrics.fineDue;
    if (totalFine <= 0 || remaining <= 0) {
      throw procurementError('This loan has no pending fine balance.', 409);
    }

    const requestedAmount =
      req.body?.amount !== undefined && req.body?.amount !== ''
        ? safeMoney(req.body.amount, 'Settlement amount')
        : remaining;
    if (requestedAmount <= 0 || requestedAmount > remaining) {
      throw procurementError(`Amount must be between 0.01 and ${remaining}.`, 400);
    }

    let finePaid = Number(loan.finePaid) || 0;
    let fineWaived = Number(loan.fineWaived) || 0;
    if (action === 'waive') {
      fineWaived = roundMoney(fineWaived + requestedAmount);
    } else {
      finePaid = roundMoney(finePaid + requestedAmount);
    }

    const afterRemaining = Math.max(0, roundMoney(totalFine - finePaid - fineWaived));
    const fineStatus =
      afterRemaining <= 0
        ? fineWaived >= totalFine
          ? 'waived'
          : 'paid'
        : 'partial';

    const saved = await store.update('library', loanId, {
      fine: totalFine,
      finePaid,
      fineWaived,
      fineStatus,
      ...(action === 'pay' && { finePaidAt: new Date() }),
      ...(reference && { fineReference: reference }),
      ...(notes && { notes }),
    });

    await store.create('libraryEvents', {
      bookId: loan.bookId,
      bookTitle: loan.bookTitle || 'Book',
      loanId: recordId(saved),
      borrowerName: loan.borrowerName || '',
      borrowerType: loan.borrowerType || 'student',
      event: action === 'waive' ? 'fineWaived' : 'fineCollected',
      details:
        action === 'waive'
          ? `Waived library fine ${requestedAmount}${notes ? ` (${notes})` : ''}`
          : `Collected library fine ${requestedAmount}${reference ? ` (Ref: ${reference})` : ''}`,
      amount: requestedAmount,
      actorId: who.id,
      actorName: who.name,
    });

    const [hydrated] = await hydrateLoans(store, [saved], settings, scope);
    return hydrated;
  });

  return updated;
}

export async function getLibraryHistory(req) {
  const store = readProcurement(req);
  const page = Math.max(1, Number(req.query?.page) || 1);
  const limit = Math.min(50, Math.max(1, Number(req.query?.limit) || 20));
  const bookIdFilter = cleanText(req.query?.bookId);
  const eventFilter = cleanText(req.query?.event);

  let events = await store.find('libraryEvents');
  if (bookIdFilter) {
    events = events.filter((e) => String(e.bookId || '') === bookIdFilter);
  }
  if (eventFilter && eventFilter !== 'all') {
    events = events.filter((e) => e.event === eventFilter);
  }

  events.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  const total = events.length;
  const start = (page - 1) * limit;
  return {
    events: events.slice(start, start + limit),
    total,
    page,
    limit,
    pages: Math.max(1, Math.ceil(total / limit)),
  };
}

export async function getStudentLibrarySummary(req, requestedStudentId = 'me') {
  const store = readProcurement(req);
  const scope = getAcademicScope();
  const settings = await readLibrarySettings(req);
  const role = normalizeRole(req.user?.role);

  let targetStudent = null;
  if (requestedStudentId === 'me' || role === 'student') {
    const actorIds = new Set([req.user?.profileId, req.user?._id, req.user?.id].filter(Boolean).map(String));
    const students = await store.find('students');
    targetStudent = students.find(
      (s) => actorIds.has(String(recordId(s))) || actorIds.has(String(s.user || s.userId || ''))
    );
    if (!targetStudent) {
      throw procurementError('Linked student profile was not found.', 404);
    }
  } else {
    targetStudent = await store.get('students', requestedStudentId);
    if (!targetStudent) {
      const students = await store.find('students');
      const term = cleanText(requestedStudentId).toLowerCase();
      targetStudent = students.find(
        (s) =>
          String(s.admissionNumber || '').toLowerCase() === term ||
          String(s.name || '').toLowerCase() === term
      );
    }
    if (!targetStudent) throw procurementError('Student not found.', 404);
  }

  if (role === 'parent') {
    const actorIds = new Set([req.user?.profileId, req.user?._id, req.user?.id].filter(Boolean).map(String));
    const parents = await store.find('parents');
    const parent = parents.find((p) => actorIds.has(String(recordId(p))) || actorIds.has(String(p.user || p.userId || '')));
    const childIds = new Set((parent?.students || []).map(String));
    if (!childIds.has(String(recordId(targetStudent)))) {
      throw procurementError('You may only view library records for linked students.', 403);
    }
  }

  const stIds = new Set(recordIds(targetStudent));
  const rawLoans = (await store.find('library')).filter(
    (l) => l.borrowerType !== 'staff' && stIds.has(String(l.studentId))
  );
  const loans = await hydrateLoans(store, rawLoans, settings, scope);
  const activeLoans = loans.filter((l) => l.status === 'issued');
  const historyLoans = loans.filter((l) => l.status !== 'issued');
  const unpaidFines = roundMoney(loans.reduce((sum, l) => sum + (Number(l.fineDue) || 0), 0));
  const overdueCount = activeLoans.filter((l) => l.isOverdue).length;

  return {
    student: {
      id: String(recordId(targetStudent)),
      name: targetStudent.name,
      admissionNumber: targetStudent.admissionNumber || '',
      className: targetStudent.className || '',
      sectionName: targetStudent.sectionName || '',
    },
    library: {
      cardNumber: `LIB-${targetStudent.admissionNumber || String(recordId(targetStudent)).slice(-6).toUpperCase()}`,
      borrowLimit: settings.maxBooksPerStudent,
      currentlyBorrowed: activeLoans.length,
      overdueCount,
      totalFines: unpaidFines,
      unpaidFines,
      books: activeLoans.map((l) => ({
        id: l.id,
        bookId: l.bookId,
        accessionNo: l.accessionNumber || '-',
        title: l.bookTitle,
        author: l.bookAuthor,
        isbn: l.bookIsbn,
        issueDate: toIstDayString(l.issueDate),
        dueDate: toIstDayString(l.dueDate),
        status: l.isOverdue ? 'Overdue' : 'Active / Borrowed',
        displayStatus: l.displayStatus,
        overdueDays: l.overdueDays,
        overdueFine: l.fineDue,
        renewCount: l.renewCount,
      })),
      activeLoans,
      history: historyLoans,
    },
  };
}

export async function checkLibraryClearanceForStudent(req, studentId) {
  const settings = await readLibrarySettings(req);
  if (!settings.blockTcWithUnreturnedOrFines) {
    return { cleared: true, activeCount: 0, unpaidFines: 0 };
  }

  const store = readProcurement(req);
  const student = await store.get('students', studentId);
  const ids = new Set([String(studentId), ...(student ? recordIds(student) : [])]);
  const rawLoans = (await store.find('library')).filter(
    (l) => l.borrowerType !== 'staff' && ids.has(String(l.studentId))
  );

  let activeCount = 0;
  let unpaidFines = 0;
  const activeTitles = [];

  for (const loan of rawLoans) {
    const metrics = computeLoanMetrics(loan, settings);
    if (metrics.status === 'issued') {
      activeCount += 1;
      if (loan.bookTitle) activeTitles.push(loan.bookTitle);
    }
    unpaidFines = roundMoney(unpaidFines + metrics.fineDue);
  }

  return {
    cleared: activeCount === 0 && unpaidFines <= 0,
    activeCount,
    unpaidFines,
    activeTitles,
  };
}
