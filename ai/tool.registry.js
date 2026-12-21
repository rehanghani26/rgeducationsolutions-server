// File: tool.registry.js
// Central AI Tool Registry.
//
// This file is the single place to register all AI tools.
// Adding a new tool requires:
//   1. Create server/ai/tools/yourmodule.tools.js
//   2. Import its definitions and executors here
//   3. Spread them into the registry
//
// The rest of the system (tool.executor.js, ai.service.js) never
// needs to change when new tools are added.

import { studentToolDefinitions, studentToolExecutors } from './tools/student.tools.js';
import { attendanceToolDefinitions, attendanceToolExecutors } from './tools/attendance.tools.js';
import { teacherToolDefinitions, teacherToolExecutors } from './tools/teacher.tools.js';
import { feeToolDefinitions, feeToolExecutors } from './tools/fee.tools.js';
import { examToolDefinitions, examToolExecutors } from './tools/exam.tools.js';
import { resultToolDefinitions, resultToolExecutors } from './tools/result.tools.js';
import { settingsToolDefinitions, settingsToolExecutors } from './tools/settings.tools.js';
import { homeworkToolDefinitions, homeworkToolExecutors } from './tools/homework.tools.js';
import { noticeToolDefinitions, noticeToolExecutors } from './tools/notice.tools.js';
import { classToolDefinitions, classToolExecutors } from './tools/class.tools.js';
import { inventoryToolDefinitions, inventoryToolExecutors } from './tools/inventory.tools.js';
import { libraryToolDefinitions, libraryToolExecutors } from './tools/library.tools.js';
import { transportToolDefinitions, transportToolExecutors } from './tools/transport.tools.js';
import { timetableToolDefinitions, timetableToolExecutors } from './tools/timetable.tools.js';
import { dashboardToolDefinitions, dashboardToolExecutors } from './tools/dashboard.tools.js';
import { onlineClassToolDefinitions, onlineClassToolExecutors } from './tools/online-class.tools.js';
import { sessionToolDefinitions, sessionToolExecutors } from './tools/session.tools.js';
import { setupToolDefinitions, setupToolExecutors } from './tools/setup.tools.js';
import { validationToolDefinitions, validationToolExecutors } from './tools/validate.tool.js';
import { workspaceDefinitions, workspaceExecutors } from './tools/workspace.tools.js';
import { reportToolDefinitions, reportToolExecutors } from './tools/report.tools.js';
import { permitsTool } from './tools/roleToolAccess.js';

// ─── Combined Definitions (schema for the AI model) ──────────────────────────

// All tool definitions — passed to the AI provider on each request.
// The AI selects tools from this list based on user intent.
export const ALL_TOOL_DEFINITIONS = [
  ...workspaceDefinitions,
  ...studentToolDefinitions,
  ...attendanceToolDefinitions,
  ...teacherToolDefinitions,
  ...feeToolDefinitions,
  ...examToolDefinitions,
  ...resultToolDefinitions,
  ...settingsToolDefinitions,
  ...sessionToolDefinitions,
  ...homeworkToolDefinitions,
  ...noticeToolDefinitions,
  ...classToolDefinitions,
  ...inventoryToolDefinitions,
  ...libraryToolDefinitions,
  ...transportToolDefinitions,
  ...timetableToolDefinitions,
  ...dashboardToolDefinitions,
  ...onlineClassToolDefinitions,
  ...setupToolDefinitions,
  ...reportToolDefinitions,
  ...validationToolDefinitions,
];

// ─── Combined Executors (implementation functions) ────────────────────────────

// All tool executor functions — keyed by tool name.
const ALL_EXECUTORS = {
  ...workspaceExecutors,
  ...studentToolExecutors,
  ...attendanceToolExecutors,
  ...teacherToolExecutors,
  ...feeToolExecutors,
  ...examToolExecutors,
  ...resultToolExecutors,
  ...settingsToolExecutors,
  ...sessionToolExecutors,
  ...homeworkToolExecutors,
  ...noticeToolExecutors,
  ...classToolExecutors,
  ...inventoryToolExecutors,
  ...libraryToolExecutors,
  ...transportToolExecutors,
  ...timetableToolExecutors,
  ...dashboardToolExecutors,
  ...onlineClassToolExecutors,
  ...setupToolExecutors,
  ...reportToolExecutors,
  ...validationToolExecutors,
};

// ─── Tool Aliases & Name Resolver ─────────────────────────────────────────────
export const TOOL_ALIASES = {
  getDailyAttendanceSummary: "getAttendanceByDate",
  getDailyAttendance: "getAttendanceByDate",
  getTodayAttendance: "getAttendanceByDate",
  getTeacherAttendance: "getAttendanceByDate",
  getPendingAttendance: "getAttendanceStatus",
  getAttendanceStatusOverview: "getAttendanceStatus",
  takeAttendance: "markAttendance",
  submitAttendance: "markAttendance",
  editAttendance: "updateAttendanceRecord",
  updateAttendance: "updateAttendanceRecord",
  getMyAttendance: "getMyAttendanceSummary",
  getAllStudents: "getStudents",
  listStudents: "getStudents",
  getAllTeachers: "getTeachers",
  listTeachers: "getTeachers",
  addTeacher: "createTeacher",
  registerTeacher: "createTeacher",
  editTeacher: "updateTeacher",
  removeTeacher: "deleteTeacher",
  deactivateTeacher: "toggleTeacherStatus",
  activateTeacher: "toggleTeacherStatus",
  teacherTimetable: "getTeacherTimetable",
  getTeacherSchedule: "getTeacherTimetable",
  getFeeDetails: "getFeeSummary",
  getFeeReport: "getFinanceReport",
  getFinancialReport: "getFinanceReport",
  getReports: "getSchoolExecutiveReport",
  getReport: "getSchoolExecutiveReport",
  getCampusReport: "getSchoolExecutiveReport",
  getExecutiveReport: "getSchoolExecutiveReport",
  getClassAcademicReport: "getAcademicReport",
  getAttendanceReportSummary: "getAttendanceReport",
  getStudentReport: "getStudentRosterReport",
  getStaffPayrollReport: "getPayrollReport",
};

export function resolveToolName(toolName) {
  if (!toolName) return "";
  const trimmed = String(toolName).trim();
  return TOOL_ALIASES[trimmed] || trimmed;
}

// Build a Set of approved tool names for O(1) lookup
const APPROVED_TOOLS = new Set(Object.keys(ALL_EXECUTORS));

// ─── Registry API ─────────────────────────────────────────────────────────────

// Check if a tool name is registered and safe to execute (supports aliases).
export function isToolRegistered(toolName) {
  if (!toolName) return false;
  const resolved = resolveToolName(toolName);
  return APPROVED_TOOLS.has(resolved);
}

// Get the executor function for a registered tool (supports aliases).
// Returns null if the tool is not registered.
export function getToolExecutor(toolName) {
  if (!toolName) return null;
  const resolved = resolveToolName(toolName);
  return ALL_EXECUTORS[resolved] || null;
}

// Get all registered tool names (for logging/debugging).
export function getRegisteredToolNames() {
  return [...APPROVED_TOOLS];
}

// Get all tool definitions for the AI provider.
export function getAllToolDefinitions(user, policy) {
  return ALL_TOOL_DEFINITIONS.filter(({ name }) => permitsTool(name, user, policy));
}
