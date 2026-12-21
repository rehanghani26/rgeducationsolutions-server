export const NOTIFICATION_MODULES = [
  {
    key: 'attendance',
    label: 'Attendance',
    type: 'attendance',
    description: 'Student and staff absence, late arrival, and daily sheet alerts.',
    active: true,
    defaultRoute: '/attendance',
    events: {
      STUDENT_ABSENT: 'attendance.student.absent',
      STUDENT_LATE: 'attendance.student.late',
      STAFF_ABSENT: 'attendance.staff.absent',
      STAFF_LATE: 'attendance.staff.late',
      STAFF_SUMMARY: 'attendance.staff.summary',
    },
  },
  {
    key: 'leave',
    label: 'Leave Management',
    type: 'leave',
    description: 'Leave submission, approval/rejection, cancellation, and attendance sync alerts.',
    active: true,
    defaultRoute: '/leave',
    events: {
      APPLIED: 'leave.applied',
      APPROVED: 'leave.approved',
      REJECTED: 'leave.rejected',
      CANCELLED: 'leave.cancelled',
      ATTENDANCE_SYNCED: 'leave.attendance_synced',
    },
  },
  {
    key: 'fees',
    label: 'Fees & Finance',
    type: 'finance',
    description: 'Fee due reminders, manual payment receipts, cheque alerts, and refunds.',
    active: true,
    defaultRoute: '/fees',
    events: {
      RECEIPT_ISSUED: 'fees.receipt_issued',
      DUE_REMINDER: 'fees.due_reminder',
      OVERDUE_ALERT: 'fees.overdue_alert',
      CHEQUE_BOUNCED: 'fees.cheque_bounced',
      CUSTOM_CHARGE_ADDED: 'fees.custom_charge_added',
      REFUND_PROCESSED: 'fees.refund_processed',
    },
  },
  {
    key: 'exams',
    label: 'Exams & Results',
    type: 'academic',
    description: 'Exam timetable announcements and published result notifications.',
    active: true,
    defaultRoute: '/exams',
    events: {
      SCHEDULED: 'exams.scheduled',
      RESULTS_PUBLISHED: 'exams.results_published',
    },
  },
  {
    key: 'homework',
    label: 'Homework & Assignments',
    type: 'academic',
    description: 'New assignments, submission reminders, and grading updates.',
    active: false,
    defaultRoute: '/homework',
    events: {
      ASSIGNED: 'homework.assigned',
      GRADED: 'homework.graded',
    },
  },
  {
    key: 'notices',
    label: 'Notice Board',
    type: 'notice',
    description: 'Role-targeted circulars, scheduled bulletins, and urgent announcements.',
    active: true,
    defaultRoute: '/notices',
    events: {
      PUBLISHED: 'notices.published',
      SCHEDULED_PUBLISHED: 'notices.scheduled_published',
      UPDATED: 'notices.updated',
    },
  },
  {
    key: 'payroll',
    label: 'Payroll',
    type: 'hr',
    description: 'Salary disbursement and payslip notifications.',
    active: false,
    defaultRoute: '/payroll',
    events: {
      DISBURSED: 'payroll.disbursed',
    },
  },
  {
    key: 'library',
    label: 'Central Library',
    type: 'library',
    description: 'Book issue confirmations, return receipts, and due date reminders.',
    active: true,
    defaultRoute: '/library',
    events: {
      BOOK_ISSUED: 'library.book_issued',
      BOOK_RETURNED: 'library.book_returned',
      BOOK_DUE: 'library.book_due',
    },
  },
  {
    key: 'inventory',
    label: 'Inventory & Store',
    type: 'inventory',
    description: 'Low-stock alerts and procurement updates.',
    active: false,
    defaultRoute: '/inventory',
    events: {
      LOW_STOCK: 'inventory.low_stock',
    },
  },
  {
    key: 'security',
    label: 'Password & Security',
    type: 'security',
    description:
      'Password change requests, review decisions, cancellations, and direct security resets.',
    active: true,
    defaultRoute: '/settings/password-security',
    events: {
      REQUEST_SUBMITTED: 'security.password_request.submitted',
      REQUEST_APPROVED: 'security.password_request.approved',
      REQUEST_REJECTED: 'security.password_request.rejected',
      REQUEST_CANCELLED: 'security.password_request.cancelled',
      DIRECT_RESET: 'security.password_direct_reset',
      OWN_CHANGED: 'security.password_changed',
    },
  },
  {
    key: 'birthday',
    label: 'Birthday Wishes',
    type: 'general',
    description:
      'Automated birthday greeting emails and in-app wishes for students, teachers, and staff.',
    active: true,
    defaultRoute: '/',
    events: {
      WISHED: 'birthday.wished',
    },
  },
];

const MODULE_MAP = new Map(NOTIFICATION_MODULES.map((m) => [m.key, m]));

export const getRegisteredModules = () => NOTIFICATION_MODULES;

export const getModuleMeta = (moduleKey) =>
  MODULE_MAP.get(
    String(moduleKey || '')
      .trim()
      .toLowerCase()
  ) || {
    key: String(moduleKey || 'general').toLowerCase(),
    label: 'General',
    type: 'general',
    defaultRoute: '/notifications',
  };
