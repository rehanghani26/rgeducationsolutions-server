import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// Isolate fallback persistence in memory so existing data and MongoDB are untouched.
const basename = fileURLToPath(new URL('../uploads/fallback_db.json', import.meta.url));
const original = {
  existsSync: fs.existsSync,
  readFileSync: fs.readFileSync,
  writeFileSync: fs.writeFileSync,
  renameSync: fs.renameSync,
};
const matches = (value) => typeof value === 'string' && value.startsWith(basename);
const files = new Map();
fs.existsSync = (file) => (matches(file) ? files.has(file) : original.existsSync(file));
fs.readFileSync = (file, ...args) => (matches(file) ? files.get(file) : original.readFileSync(file, ...args));
fs.writeFileSync = (file, value, ...args) => (matches(file) ? files.set(file, value) : original.writeFileSync(file, value, ...args));
fs.renameSync = (file, target) => {
  if (!matches(target)) return original.renameSync(file, target);
  files.set(target, files.get(file));
  files.delete(file);
};

try {
  const libraryService = await import('../services/libraryService.js');
  const { libraryToolExecutors } = await import('../ai/tools/library.tools.js');
  const { studentToolExecutors } = await import('../ai/tools/student.tools.js');
  const { FallbackDb } = await import('../services/dbFallback.js');
  const { default: tenantContext } = await import('../utils/tenantContext.js');
  const { resolveRoleConfig } = await import('../services/roleAccessService.js');

  const schoolA = 'LIB_SCHOOL_A';
  const schoolB = 'LIB_SCHOOL_B';

  const adminA = { _id: 'adm-a', id: 'adm-a', role: 'librarian', schoolId: schoolA, name: 'Librarian A' };
  const adminB = { _id: 'adm-b', id: 'adm-b', role: 'school-admin', schoolId: schoolB, name: 'Admin B' };
  const policyA = resolveRoleConfig('librarian');

  const session1 = FallbackDb.create('academicSessions', {
    schoolId: schoolA,
    sessionName: '2025-2026',
    isCurrent: true,
    status: 'active',
  });
  const session1Id = String(session1._id || session1.id);

  FallbackDb.create('students', {
    _id: 'stu-1',
    id: 'stu-1',
    schoolId: schoolA,
    name: 'Aarav Verma',
    admissionNumber: 'ADM-101',
    className: 'Class 10',
    sectionName: 'A',
    status: 'active',
  });
  FallbackDb.create('studentSessionHistories', {
    schoolId: schoolA,
    sessionId: session1Id,
    studentId: 'stu-1',
    studentName: 'Aarav Verma',
    classId: 'cls-10',
    className: 'Class 10',
    sectionName: 'A',
    status: 'active',
  });
  FallbackDb.create('users', {
    _id: 'staff-1',
    id: 'staff-1',
    schoolId: schoolA,
    name: 'Prof. Neha',
    username: 'neha.prof',
    employeeId: 'EMP-201',
    role: 'teacher',
    isActive: true,
  });

  const reqA = { schoolId: schoolA, user: adminA, roleAccess: policyA, body: {}, query: {} };
  const reqB = { schoolId: schoolB, user: adminB, roleAccess: resolveRoleConfig('school-admin'), body: {}, query: {} };

  const scope1 = {
    schoolId: schoolA,
    sessionId: session1Id,
    grades: [],
    readOnly: false,
    session: session1,
  };

  let createdBookA;
  let staffLoan;
  let studentLoan;

  await tenantContext.run({ schoolId: schoolA, user: adminA, academicScope: scope1 }, async () => {
    // 1. Custom policy settings & duplicate ISBN check
    await libraryService.saveLibrarySettings({
      ...reqA,
      body: {
        maxBooksPerStudent: 2,
        maxBooksPerStaff: 3,
        defaultLoanDays: 10,
        finePerDay: 10,
        gracePeriodDays: 1,
        maxRenewals: 1,
        allowDuplicateCopy: false,
        blockTcWithUnreturnedOrFines: true,
      },
    });

    createdBookA = await libraryService.saveBook({
      ...reqA,
      body: {
        title: 'Concepts of Physics Vol 1',
        author: 'H.C. Verma',
        isbn: '978-8177091878',
        category: 'Science & Mathematics',
        rackLocation: 'A-12',
        price: 450,
        totalQty: 2,
      },
    });
    assert.equal(createdBookA.availableQty, 2);

    // Reject duplicate ISBN in same school
    await assert.rejects(
      libraryService.saveBook({
        ...reqA,
        body: {
          title: 'Physics Duplicate',
          author: 'Author X',
          isbn: '978-8177091878',
          category: 'Science & Mathematics',
          totalQty: 1,
        },
      }),
      { statusCode: 409 }
    );

    // Borrower lookup finds both enrolled student and active staff
    const borrowerSearch = await libraryService.searchBorrowers({ ...reqA, query: { type: 'all', search: 'Aarav' } });
    assert.equal(borrowerSearch.borrowers.length, 1);
    assert.equal(borrowerSearch.borrowers[0].code, 'ADM-101');

    // Past due date rejected
    await assert.rejects(
      libraryService.issueBook({
        ...reqA,
        body: { bookId: createdBookA.id, studentId: 'stu-1', dueDate: '2020-01-01' },
      }),
      { statusCode: 400 }
    );

    // Issue book to student
    studentLoan = await libraryService.issueBook({
      ...reqA,
      body: { bookId: createdBookA.id, studentId: 'stu-1' },
    });
    assert.equal(studentLoan.borrowerName, 'Aarav Verma');
    assert.equal(studentLoan.status, 'issued');

    // Reject issuing duplicate copy of same book to same student
    await assert.rejects(
      libraryService.issueBook({
        ...reqA,
        body: { bookId: createdBookA.id, studentId: 'stu-1' },
      }),
      { statusCode: 409 }
    );

    // Reject reducing stock below issued count
    await assert.rejects(
      libraryService.saveBook({
        ...reqA,
        body: {
          title: createdBookA.title,
          author: createdBookA.author,
          isbn: createdBookA.isbn,
          category: createdBookA.category,
          totalQty: 0,
        },
      }, createdBookA.id),
      { statusCode: 409 }
    );

    // Issue second copy to Staff
    staffLoan = await libraryService.issueBook({
      ...reqA,
      body: { bookId: createdBookA.id, borrowerType: 'staff', staffId: 'staff-1' },
    });
    assert.equal(staffLoan.borrowerType, 'staff');
    assert.equal(staffLoan.borrowerName, 'Prof. Neha');

    // Third issue fails due to out of stock
    await assert.rejects(
      libraryService.issueBook({
        ...reqA,
        body: { bookId: createdBookA.id, studentId: 'stu-1' },
      }),
      { statusCode: 409 }
    );

    // TC clearance check blocks with unreturned book
    const clearanceBefore = await libraryService.checkLibraryClearanceForStudent(reqA, 'stu-1');
    assert.equal(clearanceBefore.cleared, false);
    assert.equal(clearanceBefore.activeCount, 1);

    // Renew student loan once, reject second renewal (maxRenewals = 1)
    const renewed = await libraryService.renewBook({ ...reqA, body: {} }, studentLoan.id);
    assert.equal(renewed.renewCount, 1);
    await assert.rejects(
      libraryService.renewBook({ ...reqA, body: {} }, studentLoan.id),
      { statusCode: 409 }
    );

    // AI tools return live catalog (with ISBN search) and live student loan (no mock!)
    const aiBooks = await libraryToolExecutors.getLibraryBooks(
      { search: '978-8177091878' },
      { schoolId: schoolA, user: adminA }
    );
    assert.equal(aiBooks.books.length, 1);
    assert.equal(aiBooks.books[0].availableQty, 0);

    const aiStudent = await studentToolExecutors.getStudentLibrary(
      { studentId: 'stu-1' },
      { schoolId: schoolA, user: adminA }
    );
    assert.equal(aiStudent.library.books.length, 1);
    assert.equal(aiStudent.library.books[0].title, 'Concepts of Physics Vol 1');
  });

  // 2. Multi-tenant isolation: School B CAN add the exact same ISBN
  await tenantContext.run({ schoolId: schoolB, user: adminB, academicScope: null }, async () => {
    const bookB = await libraryService.saveBook({
      ...reqB,
      body: {
        title: 'Concepts of Physics Vol 1',
        author: 'H.C. Verma',
        isbn: '978-8177091878',
        category: 'Physics',
        totalQty: 5,
      },
    });
    assert.equal(bookB.schoolId, schoolB);

    const schoolBAiBooks = await libraryToolExecutors.getLibraryBooks(
      { search: 'Verma' },
      { schoolId: schoolB, user: adminB }
    );
    assert.equal(schoolBAiBooks.books.length, 1);
    assert.equal(schoolBAiBooks.books[0].totalQty, 5);
  });

  // 3. Cross-session rollover: Session 2 activates, prior-session loans stay visible & returnable!
  const session2 = FallbackDb.create('academicSessions', {
    schoolId: schoolA,
    sessionName: '2026-2027',
    isCurrent: true,
    status: 'active',
  });
  FallbackDb.update('academicSessions', session1Id, { isCurrent: false, status: 'completed' });
  const scope2 = {
    schoolId: schoolA,
    sessionId: String(session2._id || session2.id),
    grades: [],
    readOnly: false,
    session: session2,
  };

  await tenantContext.run({ schoolId: schoolA, user: adminA, academicScope: scope2 }, async () => {
    const ws2 = await libraryService.getLibraryWorkspace(reqA);
    assert.equal(ws2.issues.length, 2);
    assert.equal(ws2.issues.filter((i) => i.isCarryover).length, 2);

    // Cannot delete book with loan history (must archive)
    await assert.rejects(libraryService.deleteBook(reqA, createdBookA.id), { statusCode: 409 });

    // Return student book with a ₹50 assessed fine left unpaid -> TC still blocked by unpaid fine
    const retStu = await libraryService.returnBook(
      { ...reqA, body: { condition: 'damaged', fine: 50, collectFineNow: false } },
      studentLoan.id
    );
    assert.equal(retStu.status, 'returned');
    assert.equal(retStu.fineDue, 50);

    // Double return rejected
    await assert.rejects(libraryService.returnBook({ ...reqA, body: {} }, studentLoan.id), { statusCode: 409 });

    const clearanceWithFine = await libraryService.checkLibraryClearanceForStudent(reqA, 'stu-1');
    assert.equal(clearanceWithFine.cleared, false);
    assert.equal(clearanceWithFine.unpaidFines, 50);

    // Collect ₹50 fine -> TC clears!
    const paid = await libraryService.settleLibraryFine(
      { ...reqA, body: { action: 'pay', amount: 50, reference: 'RCPT-01' } },
      studentLoan.id
    );
    assert.equal(paid.fineStatus, 'paid');
    assert.equal(paid.fineDue, 0);

    const clearanceAfter = await libraryService.checkLibraryClearanceForStudent(reqA, 'stu-1');
    assert.equal(clearanceAfter.cleared, true);

    // Mark staff loan as lost & write off 1 copy -> Book availableQty adjusts cleanly
    const lostStaff = await libraryService.returnBook(
      { ...reqA, body: { condition: 'lost', writeOffLostCopy: true, waiveFine: true } },
      staffLoan.id
    );
    assert.equal(lostStaff.status, 'lost');

    const wsAfter = await libraryService.getLibraryWorkspace(reqA);
    const updatedBook = wsAfter.books.find((b) => b.id === createdBookA.id);
    assert.equal(updatedBook.totalQty, 1);
    assert.equal(updatedBook.issuedQty, 0);
    assert.equal(updatedBook.availableQty, 1);

    // Audit history contains all events
    const hist = await libraryService.getLibraryHistory({ ...reqA, query: {} });
    assert.ok(hist.total >= 6);
  });

  console.log('ALL LIBRARY TESTS PASSED');
} finally {
  fs.existsSync = original.existsSync;
  fs.readFileSync = original.readFileSync;
  fs.writeFileSync = original.writeFileSync;
  fs.renameSync = original.renameSync;
}
