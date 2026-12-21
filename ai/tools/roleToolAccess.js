import { allowsRoleAccess, normalizeRole } from '../../services/roleAccessService.js';

const readTools = {
  academics: 'getClasses getSections getSubjects getClassStudents getClassTimetable getTodayTimetable getStudentTimetableSchedule',
  syllabus: 'getAcademicWorkspace getMyAcademicPlan getClassSyllabus',
  students: 'getStudents getStudentById getStudentComprehensiveReport getStudentEnrollmentForm getStudentFamily getStudentDisciplinary getStudentAnalytics getStudentRosterReport',
  attendance: 'getAttendanceStatus getAttendanceByDate getAttendanceStats getStudentAttendance getMyAttendanceSummary getLowAttendanceStudents getStudentAttendanceRecord getAttendanceReport',
  teachers: 'getTeachers getTeacherById getTeacherTimetable',
  fees: 'getFeeSummary getStudentFee getPendingFees getStudentFeeLedger getFinanceReport',
  exams: 'getExams getExamDetails getExamAnalytics',
  results: 'getStudentMarksheet getStudentAcademicReport',
  reports: 'getSchoolExecutiveReport getAcademicReport getAttendanceReport getFinanceReport getStudentRosterReport getPayrollReport getOperationsReport',
  payroll: 'getPayrollReport',
  settings: 'getSchoolSettings getSchoolSetupOverview getAcademicSetupProgress getSetupWizardStatus getSetupStepGuide',
  sessions: 'getActiveAcademicSession listAcademicSessions',
  homework: 'getHomework getStudentHomework',
  notifications: 'getNotices',
  inventory: 'getInventory',
  library: 'getLibraryBooks getLibraryIssues getStudentLibrary',
  transport: 'getTransport getStudentTransport',
  hostel: 'getStudentHostel',
  certificates: 'getStudentIdCard',
  leave: 'getStudentLeaves',
  budget: 'getCurrentBudgetAllocation',
  'online-classes': 'getOnlineClasses',
  'ai-mode': 'getRoleAccess validateQueryRelevance',
};
const actionTools = {
  students: {
    ADD_STUDENT: 'createStudent', EDIT_STUDENT: 'updateStudent updateStudentIdCardData reallocateRollNumbers',
    DELETE_STUDENT: 'deleteStudent', VIEW_STUDENT_FILES: 'getStudentDocuments getStudentMedicalProfile',
    VIEW_STUDENT_CREDENTIALS: 'getStudentCredentials', RESET_STUDENT_PASSWORD: 'resetStudentPassword',
    VIEW_PROMOTION_STATUS: 'getStudentPromotion', PROMOTE_STUDENTS: 'promoteStudentAction',
    DEACTIVATE_STUDENT: 'deactivateStudentStatus',
  },
  academics: {
    ADD_PERIOD_SLOT: 'runSetupStep3_MasterPeriods',
  },
  attendance: { MARK_ATTENDANCE: 'markAttendance', EDIT_ATTENDANCE: 'updateAttendanceRecord' },
  'audit-logs': { VIEW_RECORD_ACTIVITY: 'getStudentActivityLog getTeacherActivityLog' },
  certificates: { CREATE_CERTIFICATE: 'generateStudentCertificate' },
  teachers: {
    ADD_TEACHER: 'createTeacher',
    EDIT_TEACHER: 'updateTeacher toggleTeacherStatus resetTeacherPassword',
    DELETE_TEACHER: 'deleteTeacher',
  },
  fees: { COLLECT_FEE: 'collectFee' },
  exams: { CREATE_EXAM: 'createExam', EDIT_EXAM: 'scheduleExamSubject updateExamStatus' },
  results: {
    VIEW_CLASS_RESULTS: 'getClassResults', ENTER_MARKS: 'enterStudentMarks bulkAssignExamMarks',
    PUBLISH_RESULTS: 'publishExamResults',
  },
  settings: {
    UPDATE_SETTINGS: 'updateSchoolSettings runSetupStep1_SchoolProfile runSetupStep4_AcademicRules runSetupStep5_FinancePolicies',
  },
  sessions: {
    CREATE_ACADEMIC_SESSION: 'createAcademicSession runSetupStep2_AcademicSession',
    ACTIVATE_ACADEMIC_SESSION: 'activateAcademicSession',
    UPDATE_ACADEMIC_SESSION: 'updateAcademicSession',
    DELETE_ACADEMIC_SESSION: 'deleteAcademicSession',
  },
  leave: { APPLY_LEAVE: 'applyStudentLeave', APPROVE_LEAVE: 'reviewStudentLeave' },
  homework: { ASSIGN_HOMEWORK: 'createHomework' },
  notifications: { CREATE_NOTIFICATION: 'createNotice' },
  inventory: { ADD_INVENTORY_ITEM: 'createInventoryItem' },
  dashboard: { VIEW_CAMPUS_DASHBOARD: 'getDashboardStats' },
  'online-classes': { SCHEDULE_ONLINE_CLASS: 'createOnlineClass' },
};
const permissions = new Map();
for (const [module, tools] of Object.entries(readTools)) {
  for (const tool of tools.split(' ')) permissions.set(tool, [module]);
}
for (const [module, actions] of Object.entries(actionTools)) {
  for (const [action, tools] of Object.entries(actions)) {
    for (const tool of tools.split(' ')) permissions.set(tool, [module, action]);
  }
}

// Personal tools must resolve the signed-in student themselves before reading records.
const personalTools = new Set([
  'getMyAcademicPlan',
  'getMyAttendanceSummary',
  'getStudentLibrary',
  'getLibraryBooks',
  'getRoleAccess',
  'validateQueryRelevance',
]);

export function permitsTool(name, user, policy) {
  const permission = permissions.get(name);
  if (!permission || !allowsRoleAccess(policy, 'ai-mode')) return false;
  if (['student', 'parent'].includes(normalizeRole(user?.role)) && !personalTools.has(name)) return false;
  // The legacy AI leave handlers have a different approval model than the Leave Hub.
  if (['applyStudentLeave', 'reviewStudentLeave', 'getStudentLeaves'].includes(name)) return false;
  return allowsRoleAccess(policy, ...permission);
}
