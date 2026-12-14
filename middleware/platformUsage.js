import { performance } from 'node:perf_hooks';
import { recordUsage } from '../services/platformUsageService.js';

const methods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);

function normalizePath(path) {
  return String(path || '/')
    .replace(/\/[0-9a-f]{24}(?=\/|$)/gi, '/:id')
    .replace(/\/\d+(?=\/|$)/g, '/:id')
    .slice(0, 140);
}

function inferModule(path) {
  const clean = String(path || '').replace(/^\/api(?:\/v\d+)?/, '');
  const segments = clean.split('/').filter(Boolean);
  const first = segments[0] || '';
  const second = segments[1] || '';

  if (first === 'erp') {
    const erpMap = {
      library: 'library',
      transport: 'transport',
      hostel: 'hostel',
      reports: 'reports',
      leaves: 'leave',
      my: 'leave',
      all: 'leave',
      applicant: 'leave',
      notices: 'notifications',
      notifications: 'notifications',
      settings: 'settings',
      school: 'settings',
      uploads: 'settings',
      classes: 'academics',
      'class-master': 'academics',
      'school-class-range': 'academics',
      sections: 'academics',
      subjects: 'academics',
    };
    return erpMap[second] || 'academics';
  }

  const rootMap = {
    ai: 'ai-mode',
    auth: 'auth',
    dashboard: 'dashboard',
    students: 'students',
    teachers: 'teachers',
    finance: 'fees',
    budget: 'budget',
    payroll: 'payroll',
    inventory: 'inventory',
    vendors: 'vendors',
    exams: 'exams',
    results: 'results',
    attendance: 'attendance',
    classes: 'academics',
    periods: 'academics',
    sessions: 'sessions',
    syllabus: 'syllabus',
    homework: 'homework',
    'online-classes': 'online-classes',
    leaves: 'leave',
    notices: 'notifications',
    notifications: 'notifications',
    portal: 'portal',
    documents: 'certificates',
    users: 'user-management',
    'audit-logs': 'audit-logs',
    profile: 'profile',
    setup: 'settings',
    company: 'settings',
    'role-access': 'role-access',
  };
  return rootMap[first] || (first || 'other');
}

export function collectApiUsage(req, res, next) {
  const path = req.originalUrl.split('?')[0];
  if (
    /^\/api\/v1\/(?:admin|telemetry)(?:\/|$)/.test(path) ||
    /^\/api\/(?:health|reconnect-db)\/?$/.test(path) ||
    !methods.has(req.method)
  ) {
    return next();
  }

  const start = performance.now();
  res.once('close', () => {
    const base = req.baseUrl || '';
    const route = req.route?.path;
    const endpoint = typeof route === 'string' ? route : route?.join?.(' | ');
    const resolvedPath = endpoint && /^[/a-z0-9-]*$/i.test(base)
      ? `${base}${endpoint === '/' && base ? '' : endpoint}`
      : normalizePath(path);
    const schoolId = req.usageSchoolId || req.schoolId || req.user?.schoolId || null;

    recordUsage({
      kind: 'api',
      schoolId: schoolId ? String(schoolId) : null,
      method: req.method,
      module: inferModule(path),
      userRole: req.user?.role || null,
      operation: `${req.method} ${resolvedPath}`,
      status: res.writableFinished ? res.statusCode : 499,
      durationMs: Math.round(performance.now() - start),
      blocked: Boolean(req.usageBlockedReason),
      blockedReason: req.usageBlockedReason || undefined,
    });
  });
  return next();
}
