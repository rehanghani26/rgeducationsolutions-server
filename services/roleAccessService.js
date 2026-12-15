import { checkFallback } from '../config/db.js';
import { ALL_ACTION_BUTTONS, ALL_SYSTEM_MODULES, DEFAULT_ROLE_PERMISSIONS, getDefaultRolePermissions } from '../config/defaultRolePermissions.js';
import RolePermission from '../models/RolePermission.js';
import { FallbackDb } from './dbFallback.js';
import { findSchoolAccess } from './schoolAccessService.js';
import tenantContext from '../utils/tenantContext.js';

export function normalizeRole(value) {
  const role = String(value || '').trim().toLowerCase().replaceAll('_', '-');
  if (role === 'superadmin') return 'super-admin';
  if (role === 'admin') return 'school-admin';
  if (['finance', 'finance-admin', 'finance-officer'].includes(role)) return 'accountant';
  return role;
}

export const ROLE_HIERARCHY_RANK = {
  'super-admin': 100,
  director: 85,
  'school-admin': 80,
  principal: 70,
  'head-teacher': 50,
  hod: 45,
  coordinator: 40,
  teacher: 30,
  accountant: 30,
  librarian: 30,
  peon: 20,
  student: 10,
  parent: 5,
};

export function getRoleRank(role) {
  const norm = normalizeRole(role);
  if (Object.hasOwn(ROLE_HIERARCHY_RANK, norm)) return ROLE_HIERARCHY_RANK[norm];
  if (norm.startsWith('custom-')) return 35;
  return 20;
}

export function canManageTargetRole(actorRole, targetRole, { viewScope = 'school_wide' } = {}) {
  const actor = normalizeRole(actorRole);
  const target = normalizeRole(targetRole);
  if (!actor || !target) return false;
  if (target === 'parent') return false;
  if (actor === 'super-admin') return true;
  if (target === 'super-admin') return false;
  if (viewScope === 'assigned_only' && target !== 'student') return false;
  return getRoleRank(actor) > getRoleRank(target);
}

export const governanceRoles = ['super-admin', 'school-admin'];
export const isCustomRole = (role) => /^custom-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(role);
const portalRoles = ['student', 'parent'];
const actions = new Map(ALL_ACTION_BUTTONS.map((action) => [action.id, { ...action, routes: [] }]));
const moduleIds = new Set(ALL_SYSTEM_MODULES.map(({ id }) => id));

export function registerRoleAction(module, id, defaults = []) {
  if (!moduleIds.has(module)) throw new Error(`Unknown role module: ${module}`);
  if (!id) return;
  const existing = actions.get(id);
  if (existing && existing.module !== module) throw new Error(`Action ${id} belongs to ${existing.module}, not ${module}`);
  const action = existing || { id, label: id.toLowerCase().replaceAll('_', ' ').replace(/^./, c => c.toUpperCase()), module, routes: [] };
  action.routes.push(defaults.map(normalizeRole));
  actions.set(id, action);
}

export function actionAppliesToRole(role, id) {
  if (role === 'super-admin') return actions.has(id);
  const action = actions.get(id);
  if (!action) return false;
  if (action.module === 'user-management' || action.module === 'role-access') return governanceRoles.includes(role);
  if (['DIRECT_PASSWORD_RESET', 'REVIEW_PASSWORD_REQUESTS'].includes(id)) return !portalRoles.includes(role);
  if (id === 'RESET_SETUP' || id === 'VIEW_TEACHER_CREDENTIALS') return false;
  if (portalRoles.includes(role)) {
    if (action.module === 'profile') return true;
    if (action.module === 'notifications') return ![
      'CREATE_NOTIFICATION',
      'EDIT_NOTICE',
      'DELETE_NOTICE',
      'SCHEDULE_NOTICE',
      'PIN_NOTICE',
      'VIEW_NOTICE_ANALYTICS',
      'MANAGE_ALL_NOTICES',
      'SEND_TEST_NOTIFICATION',
    ].includes(id);
    return (DEFAULT_ROLE_PERMISSIONS[role]?.buttons || []).includes(id) ||
      action.routes.some((roles) => roles.includes(role));
  }
  return action.routes.length === 0 || action.routes.some((roles) =>
    roles.length === 0 || roles.some((defaultRole) => defaultRole !== 'super-admin' && !portalRoles.includes(defaultRole)));
}

export function moduleAppliesToRole(role, module) {
  if (!moduleIds.has(module)) return false;
  if (governanceRoles.includes(role)) return true;
  if (['role-access', 'user-management'].includes(module)) return false;
  return !portalRoles.includes(role) || factoryModules(role).includes(module);
}

function factoryModules(role) {
  const config = getDefaultRolePermissions(role);
  if (!config) return [];
  const extra = ['ai-mode', 'sessions'];
  if (governanceRoles.includes(role)) extra.push('role-access', 'audit-logs');
  if (role === 'principal') extra.push('audit-logs');
  if (['school-admin', 'principal'].includes(role)) extra.push('portal');
  // Personal record access still depends on enrollment, ownership, and assignment checks.
  if (['teacher', 'student', 'parent', 'school-admin', 'principal', 'director', 'head-teacher', 'hod', 'coordinator', 'librarian'].includes(role)) extra.push('syllabus');
  if (role === 'student') extra.push('transport', 'hostel', 'library');
  if (['school-admin', 'principal', 'director', 'accountant'].includes(role)) extra.push('teachers', 'academics');
  if (role === 'teacher') extra.push('hostel');
  if (['head-teacher', 'hod', 'coordinator', 'librarian', 'peon'].includes(role)) extra.push('hostel');
  if (['librarian', 'hod'].includes(role)) extra.push('vendors', 'inventory');
  return [...new Set([...config.modules, ...extra])];
}

export function resolveRoleConfig(role, record) {
  const defaults = getDefaultRolePermissions(role);
  if (!defaults && (!isCustomRole(role) || !record)) return null;
  if (role === 'super-admin') {
    return { ...defaults, buttons: ['*'] };
  }

  const modules = (record?.modules || factoryModules(role)).filter((id) => moduleAppliesToRole(role, id));
  const configuredButtons = record?.buttons || [...actions.values()].filter((action) =>
    action.routes.length
      ? action.routes.some((roles) => !roles.length || roles.includes(role))
      : defaults?.buttons.includes(action.id)
  ).map(({ id }) => id);

  const buttons = [...actions.keys()].filter((id) =>
    (configuredButtons.includes(id) || configuredButtons.includes('*')) &&
    modules.includes(actions.get(id).module) && actionAppliesToRole(role, id)
  );
  return {
    role,
    name: record?.name,
    isCustom: isCustomRole(role),
    isCustomized: Boolean(record),
    modules,
    buttons,
    actions: record?.actions || defaults?.actions || {},
    viewScope: record?.viewScope || defaults?.viewScope || 'school_wide',
    workflowSettings: { ...defaults?.workflowSettings, ...record?.workflowSettings },
  };
}

export async function listRoleRecords(schoolId) {
  if (!schoolId) return [];
  if (checkFallback()) return FallbackDb.find('rolePermissions').filter((row) => row.schoolId === schoolId);
  return RolePermission.find({ schoolId }).lean();
}

export async function getActiveRoleConfig(schoolId, value) {
  const role = normalizeRole(value);
  if (!schoolId) return resolveRoleConfig(role);
  const context = tenantContext.getStore();
  const school = context?.schoolId === schoolId && Object.hasOwn(context, 'schoolAccess')
    ? context.schoolAccess : await findSchoolAccess(schoolId);
  let record;
  if (role !== 'super-admin') {
    record = checkFallback()
      ? FallbackDb.find('rolePermissions').find((row) => row.schoolId === schoolId && row.role === role)
      : await RolePermission.findOne({ schoolId, role }).lean();
  }
  const config = resolveRoleConfig(role, record);
  const disabled = school?.disabledModules || [];
  if (!config || !disabled.length) return config;
  const modules = config.modules.includes('*') ? [...moduleIds] : config.modules;
  return {
    ...config,
    modules: modules.filter((module) => !disabled.includes(module)),
    platformDisabledModules: disabled,
  };
}

export function allowsRoleAccess(config, module, action) {
  return Boolean(config && (config.modules.includes('*') || config.modules.includes(module)) &&
    (!action || config.buttons.includes('*') || config.buttons.includes(action)));
}

export function getRoleCatalog() {
  return {
    allModules: ALL_SYSTEM_MODULES,
    allButtons: [...actions.values()].map(({ routes, ...action }) => action),
    systemRoles: Object.keys(DEFAULT_ROLE_PERMISSIONS),
  };
}

export function getRoleChoices(role) {
  return {
    allowedModules: ALL_SYSTEM_MODULES.map(({ id }) => id).filter((id) => moduleAppliesToRole(role, id)),
    allowedButtons: [...actions.keys()].filter((id) => actionAppliesToRole(role, id)),
  };
}

export async function listSchoolRolePermissions(schoolId) {
  const { allModules, allButtons, systemRoles } = getRoleCatalog();
  const records = await listRoleRecords(schoolId);
  const byRole = new Map(records.map((record) => [record.role, record]));
  const roles = [...systemRoles, ...records.filter(({ role }) => isCustomRole(role)).map(({ role }) => role)]
    .map((role) => ({ ...resolveRoleConfig(role, byRole.get(role)), ...getRoleChoices(role) }));
  return { allModules, allButtons, roles };
}

export function buildRolePermissionUpdate(role, body, existing) {
  const { allowedModules, allowedButtons } = getRoleChoices(role);
  const byButton = new Map(getRoleCatalog().allButtons.map((button) => [button.id, button.module]));
  const { modules, buttons, workflowSettings = {} } = body;
  if (!Array.isArray(modules) || !Array.isArray(buttons) ||
      modules.some((id) => !allowedModules.includes(id)) || buttons.some((id) => !allowedButtons.includes(id))) {
    return null;
  }

  const leaveApprovalScope = workflowSettings.leaveApprovalScope || 'none';
  if (!['none', 'class_students', 'all_students', 'staff_and_teachers', 'all'].includes(leaveApprovalScope)) return null;
  return {
    modules: [...new Set(modules)],
    buttons: [...new Set(buttons)].filter((id) => modules.includes(byButton.get(id))),
    viewScope: existing?.viewScope || 'school_wide',
    workflowSettings: {
      canApplyLeaveSelf: workflowSettings.canApplyLeaveSelf !== false,
      canApplyLeaveOnBehalf: !['student', 'parent'].includes(role) && workflowSettings.canApplyLeaveOnBehalf === true,
      canApproveLeaves: workflowSettings.canApproveLeaves === true,
      leaveApprovalScope,
      canViewBudget: modules.includes('budget'),
      canReviseBudget: buttons.includes('REVISE_BUDGET'),
      canManageUsers: modules.includes('user-management'),
    },
    isCustomized: true,
  };
}

export async function saveRolePermission(schoolId, role, payload, { create = false, custom = false } = {}) {
  if (checkFallback()) {
    return FallbackDb.transaction(['rolePermissions'], ({ rolePermissions }) => {
      const index = rolePermissions.findIndex((row) => row.schoolId === schoolId && row.role === role);
      if (index >= 0 && create) return null;
      if (index < 0 && custom && !create) return null;
      const record = { ...rolePermissions[index], ...payload, schoolId, role, updatedAt: new Date().toISOString() };
      if (index < 0) rolePermissions.push(record);
      else rolePermissions[index] = record;
      return record;
    });
  }
  if (create) return (await RolePermission.create({ ...payload, schoolId, role })).toObject();
  return RolePermission.findOneAndUpdate(
    { schoolId, role }, { $set: payload }, { new: true, upsert: !custom, runValidators: true }
  ).lean();
}

export async function deleteRoleOverrides(schoolId, roles) {
  if (checkFallback()) {
    await FallbackDb.transaction(['rolePermissions'], (draft) => {
      draft.rolePermissions = draft.rolePermissions.filter((row) => row.schoolId !== schoolId || !roles.includes(row.role));
    });
  } else {
    await RolePermission.deleteMany({ schoolId, role: { $in: roles } });
  }
}
