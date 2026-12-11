import { checkFallback } from '../../config/db.js';
import User from '../../models/User.js';
import { isValidObjectId } from '../../utils/commonUtil.js';
import { FallbackDb } from '../dbFallback.js';
import { dispatchNotification, getTenantNotificationSettings } from '../notificationService.js';
import {
  allowsRoleAccess,
  canManageTargetRole,
  listSchoolRolePermissions,
  normalizeRole,
} from '../roleAccessService.js';
import { NOTIFICATION_MODULES } from './moduleEvents.js';
import { resolveSchoolLeaders, resolveStudentRecipients } from './recipientResolver.js';

const SECURITY_MODULE = NOTIFICATION_MODULES.find((m) => m.key === 'security') || {
  key: 'security',
  type: 'security',
  defaultRoute: '/settings/password-security',
  events: {
    REQUEST_SUBMITTED: 'security.password_request.submitted',
    REQUEST_APPROVED: 'security.password_request.approved',
    REQUEST_REJECTED: 'security.password_request.rejected',
    REQUEST_CANCELLED: 'security.password_request.cancelled',
    DIRECT_RESET: 'security.password_direct_reset',
    OWN_CHANGED: 'security.password_changed',
  },
};

const DEFAULT_SECURITY_CFG = {
  enabled: true,
  inApp: true,
  email: true,
  sms: false,
  push: true,
  onRequestSubmitted: true,
  onRequestReviewed: true,
  onRequestCancelled: true,
  onDirectReset: true,
  onOwnChange: true,
};

const ROLE_QUERY_ALIASES = {
  'super-admin': ['super-admin', 'super_admin', 'superadmin'],
  'school-admin': ['school-admin', 'school_admin', 'admin'],
  'head-teacher': ['head-teacher', 'head_teacher'],
};

function formatRoleLabel(role) {
  const clean = normalizeRole(role || 'user').replace(/^custom-/, '');
  return clean
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function truncateText(value, maxLength = 140) {
  const text = String(value || '').trim();
  if (!text) return '';
  return text.length > maxLength ? `${text.slice(0, maxLength - 3)}...` : text;
}

function normalizeSchoolId(value) {
  return String(value || '')
    .trim()
    .toUpperCase();
}

function mergeIdentityIds(...groups) {
  const ids = [];
  for (const g of groups) {
    if (Array.isArray(g)) {
      for (const item of g) {
        if (item) ids.push(String(item));
      }
    } else if (g) {
      ids.push(String(g));
    }
  }
  return [...new Set(ids)];
}

function dedupeRecipients(list = [], excludeUserIds = []) {
  const exclude = new Set(excludeUserIds.filter(Boolean).map(String));
  const map = new Map();

  for (const item of list) {
    if (!item) continue;
    const allIds = mergeIdentityIds(item.userId, item.userIds);
    if (allIds.some((id) => exclude.has(id))) continue;

    const primaryKey = String(item.userId || allIds[0] || item.email || item.phone || '').trim();
    if (!primaryKey) continue;

    const existing = map.get(primaryKey);
    if (existing) {
      existing.userIds = mergeIdentityIds(existing.userIds, allIds);
      if (!existing.email && item.email) existing.email = item.email;
      if (!existing.phone && item.phone) existing.phone = item.phone;
    } else {
      map.set(primaryKey, {
        userId: item.userId ? String(item.userId) : allIds[0] || null,
        userIds: allIds,
        role: normalizeRole(item.role || 'user'),
        name: item.name || 'User',
        email: item.email || '',
        phone: item.phone || '',
      });
    }
  }

  return [...map.values()];
}

function buildSecurityChannelOverride(secCfg) {
  return {
    inApp: secCfg.inApp !== false,
    email: secCfg.email !== false,
    sms: secCfg.sms === true,
    push: secCfg.push !== false,
  };
}

async function getSecurityConfig(schoolId) {
  const tenant = await getTenantNotificationSettings(schoolId);
  const secCfg = {
    ...DEFAULT_SECURITY_CFG,
    ...(tenant?.notificationModuleSettings?.security || {}),
  };
  return { tenant, secCfg };
}

/**
 * Resolves only the school roles and user accounts that are permitted to review
 * password requests for `requesterRole` (matching RBAC + hierarchy rank rules).
 */
async function resolveAuthorizedReviewers(schoolId, requesterRole, excludeUserIds = []) {
  const cleanRequesterRole = normalizeRole(requesterRole || 'student');
  const { roles = [] } = await listSchoolRolePermissions(schoolId);

  const eligibleRoleConfigs = roles.filter(
    (cfg) =>
      allowsRoleAccess(cfg, 'profile', 'REVIEW_PASSWORD_REQUESTS') &&
      canManageTargetRole(cfg.role, cleanRequesterRole, {
        viewScope: cfg.viewScope || 'school_wide',
      })
  );

  const eligibleRoles = [...new Set(eligibleRoleConfigs.map((cfg) => normalizeRole(cfg.role)))];
  if (eligibleRoles.length === 0) {
    return { eligibleRoles: [], recipients: [] };
  }

  const configByRole = new Map(
    eligibleRoleConfigs.map((cfg) => [normalizeRole(cfg.role), cfg])
  );

  const queryRoles = [
    ...new Set(
      eligibleRoles.flatMap((role) => ROLE_QUERY_ALIASES[role] || [role])
    ),
  ];

  const resolvedLeaders = await resolveSchoolLeaders(schoolId, queryRoles, excludeUserIds);
  const authorizedLeaders = resolvedLeaders.filter((leader) => {
    const leaderRole = normalizeRole(leader.role);
    const cfg = configByRole.get(leaderRole);
    if (!cfg) return false;
    return canManageTargetRole(leaderRole, cleanRequesterRole, {
      viewScope: cfg.viewScope || 'school_wide',
    });
  });

  return {
    eligibleRoles,
    recipients: dedupeRecipients(authorizedLeaders, excludeUserIds),
  };
}

async function resolveTargetAccountRecipient({
  schoolId,
  targetId,
  targetModel,
  role,
  name,
  email,
}) {
  const cleanId = String(targetId || '').trim();
  const normRole = normalizeRole(role || (targetModel === 'Student' ? 'student' : 'user'));
  const cleanSchoolId = normalizeSchoolId(schoolId);

  if (!cleanId) return null;

  if (targetModel === 'Student' || normRole === 'student') {
    const studentMap = await resolveStudentRecipients(cleanSchoolId, [cleanId]);
    const entry = studentMap.get(cleanId);
    const stuRec = entry?.studentRecipient;
    const stuDoc = entry?.student;
    const userIds = mergeIdentityIds(cleanId, stuRec?.userId, stuRec?.userIds, stuDoc?.user);
    return {
      userId: String(stuRec?.userId || cleanId),
      userIds,
      role: 'student',
      name: stuRec?.name || name || stuDoc?.name || 'Student',
      email: stuRec?.email || email || stuDoc?.email || '',
      phone: stuRec?.phone || stuDoc?.phone || '',
    };
  }

  let userDoc = null;
  if (checkFallback()) {
    userDoc = (FallbackDb.find('users') || []).find(
      (u) =>
        (String(u.id || '') === cleanId ||
          String(u._id || '') === cleanId ||
          String(u.profileId || '') === cleanId) &&
        (!cleanSchoolId || normalizeSchoolId(u.schoolId) === cleanSchoolId)
    );
  } else if (isValidObjectId(cleanId)) {
    userDoc = await User.findOne({
      _id: cleanId,
      ...(cleanSchoolId ? { schoolId: cleanSchoolId } : {}),
    })
      .select('_id name username email phone role profileId')
      .lean();
  }

  const resolvedId = String(userDoc?._id || userDoc?.id || cleanId);
  return {
    userId: resolvedId,
    userIds: mergeIdentityIds(cleanId, userDoc?._id, userDoc?.id, userDoc?.profileId),
    role: normalizeRole(userDoc?.role || normRole),
    name: userDoc?.name || userDoc?.username || name || 'User',
    email: userDoc?.email || email || '',
    phone: userDoc?.phone || '',
  };
}

export async function notifyPasswordRequestSubmitted({
  schoolId,
  sessionId = null,
  request,
  actor = {},
}) {
  try {
    if (!schoolId || !request) return null;
    const { secCfg } = await getSecurityConfig(schoolId);
    if (secCfg.enabled === false || secCfg.onRequestSubmitted === false) return null;

    const requesterId = String(actor.userId || request.userId || '');
    const requesterRole = normalizeRole(request.userRole || actor.role || 'student');
    const roleLabel = formatRoleLabel(requesterRole);
    const requesterName = request.userName || actor.name || 'User';

    const { eligibleRoles, recipients } = await resolveAuthorizedReviewers(
      schoolId,
      requesterRole,
      requesterId ? [requesterId] : []
    );

    const nonSelfEligibleRoles = eligibleRoles.filter((r) => r !== requesterRole);
    if (recipients.length === 0 && nonSelfEligibleRoles.length === 0) return null;

    const shortNote = truncateText(request.notes, 140);
    const idBadge = request.admissionNumber
      ? ` (Adm: ${request.admissionNumber})`
      : request.employeeId
        ? ` (Emp: ${request.employeeId})`
        : '';

    return await dispatchNotification({
      schoolId,
      sessionId,
      module: SECURITY_MODULE.key,
      eventKey: SECURITY_MODULE.events.REQUEST_SUBMITTED,
      type: SECURITY_MODULE.type,
      priority: 'high',
      title: `Password Reset Request: ${requesterName}`,
      message: `${requesterName} (${roleLabel}${idBadge}) requested a password update.${shortNote ? ` Reason: "${shortNote}"` : ''}`,
      actionUrl: SECURITY_MODULE.defaultRoute,
      entityType: 'PasswordChangeRequest',
      entityId: String(request._id || request.id || ''),
      actor: {
        userId: requesterId || null,
        role: requesterRole,
        name: requesterName,
      },
      recipients,
      roleVisibility: nonSelfEligibleRoles.length ? nonSelfEligibleRoles : eligibleRoles,
      targetMode: recipients.length > 0 ? 'users' : 'roles',
      channelsOverride: buildSecurityChannelOverride(secCfg),
      metadata: {
        requestId: String(request._id || request.id || ''),
        requesterId,
        requesterRole,
        targetModel: request.targetModel || 'User',
        admissionNumber: request.admissionNumber || '',
        employeeId: request.employeeId || '',
      },
      emailDetails: [
        { label: 'Requester', value: `${requesterName} (${roleLabel})` },
        ...(request.admissionNumber
          ? [{ label: 'Admission No.', value: request.admissionNumber }]
          : []),
        ...(request.employeeId ? [{ label: 'Employee ID', value: request.employeeId }] : []),
        ...(shortNote ? [{ label: 'Reason', value: shortNote }] : []),
        { label: 'Status', value: 'Pending Review' },
      ],
    });
  } catch (err) {
    console.error('[PasswordSecurityNotifications] notifyPasswordRequestSubmitted error:', err.message);
    return null;
  }
}

export async function notifyPasswordRequestReviewed({
  schoolId,
  sessionId = null,
  request,
  action,
  reviewer = {},
  adminNotes = '',
}) {
  try {
    if (!schoolId || !request) return null;
    const { secCfg } = await getSecurityConfig(schoolId);
    if (secCfg.enabled === false || secCfg.onRequestReviewed === false) return null;

    const target = await resolveTargetAccountRecipient({
      schoolId,
      targetId: String(request.userId || ''),
      targetModel: request.targetModel,
      role: request.userRole,
      name: request.userName,
      email: request.userEmail,
    });
    if (!target) return null;

    const isApproved = action === 'approve' || request.status === 'approved';
    const reviewerName = reviewer.name || request.reviewedByName || 'Administrator';
    const cleanRemark = truncateText(adminNotes || request.adminNotes, 160);

    return await dispatchNotification({
      schoolId,
      sessionId,
      module: SECURITY_MODULE.key,
      eventKey: isApproved
        ? SECURITY_MODULE.events.REQUEST_APPROVED
        : SECURITY_MODULE.events.REQUEST_REJECTED,
      type: SECURITY_MODULE.type,
      priority: isApproved ? 'high' : 'normal',
      title: isApproved ? 'Password Request Approved' : 'Password Request Rejected',
      message: isApproved
        ? `Your password change request was approved by ${reviewerName}. You can now sign in with your new password.${cleanRemark ? ` Note: ${cleanRemark}` : ''}`
        : `Your password change request was rejected by ${reviewerName}.${cleanRemark ? ` Reason: ${cleanRemark}` : ''}`,
      actionUrl: SECURITY_MODULE.defaultRoute,
      entityType: 'PasswordChangeRequest',
      entityId: String(request._id || request.id || ''),
      actor: {
        userId: reviewer.userId ? String(reviewer.userId) : null,
        role: normalizeRole(reviewer.role || 'school-admin'),
        name: reviewerName,
      },
      recipients: [target],
      roleVisibility: [normalizeRole(request.userRole || target.role)],
      targetMode: 'users',
      channelsOverride: buildSecurityChannelOverride(secCfg),
      metadata: {
        requestId: String(request._id || request.id || ''),
        decision: isApproved ? 'approved' : 'rejected',
        reviewedByName: reviewerName,
      },
      emailDetails: [
        { label: 'Decision', value: isApproved ? 'Approved' : 'Rejected' },
        { label: 'Reviewed By', value: reviewerName },
        ...(cleanRemark ? [{ label: 'Notes', value: cleanRemark }] : []),
      ],
    });
  } catch (err) {
    console.error('[PasswordSecurityNotifications] notifyPasswordRequestReviewed error:', err.message);
    return null;
  }
}

export async function notifyPasswordRequestCancelled({
  schoolId,
  sessionId = null,
  request,
  actor = {},
}) {
  try {
    if (!schoolId || !request) return null;
    const { secCfg } = await getSecurityConfig(schoolId);
    if (secCfg.enabled === false || secCfg.onRequestCancelled === false) return null;

    const requesterId = String(actor.userId || request.userId || '');
    const requesterRole = normalizeRole(request.userRole || actor.role || 'student');
    const roleLabel = formatRoleLabel(requesterRole);
    const requesterName = request.userName || actor.name || 'User';

    const { eligibleRoles, recipients } = await resolveAuthorizedReviewers(
      schoolId,
      requesterRole,
      requesterId ? [requesterId] : []
    );

    const nonSelfEligibleRoles = eligibleRoles.filter((r) => r !== requesterRole);
    if (recipients.length === 0 && nonSelfEligibleRoles.length === 0) return null;

    return await dispatchNotification({
      schoolId,
      sessionId,
      module: SECURITY_MODULE.key,
      eventKey: SECURITY_MODULE.events.REQUEST_CANCELLED,
      type: SECURITY_MODULE.type,
      priority: 'low',
      title: `Password Request Cancelled: ${requesterName}`,
      message: `${requesterName} (${roleLabel}) cancelled their pending password change request.`,
      actionUrl: SECURITY_MODULE.defaultRoute,
      entityType: 'PasswordChangeRequest',
      entityId: String(request._id || request.id || ''),
      actor: {
        userId: requesterId || null,
        role: requesterRole,
        name: requesterName,
      },
      recipients,
      roleVisibility: nonSelfEligibleRoles.length ? nonSelfEligibleRoles : eligibleRoles,
      targetMode: recipients.length > 0 ? 'users' : 'roles',
      channelsOverride: {
        ...buildSecurityChannelOverride(secCfg),
        sms: false,
      },
      metadata: {
        requestId: String(request._id || request.id || ''),
        requesterId,
        requesterRole,
        status: 'cancelled',
      },
      emailDetails: [
        { label: 'Account', value: `${requesterName} (${roleLabel})` },
        { label: 'Status', value: 'Cancelled by Requester' },
      ],
    });
  } catch (err) {
    console.error('[PasswordSecurityNotifications] notifyPasswordRequestCancelled error:', err.message);
    return null;
  }
}

export async function notifyDirectPasswordReset({
  schoolId,
  sessionId = null,
  request,
  target = {},
  reviewer = {},
  forcePasswordChange = false,
  adminNotes = '',
}) {
  try {
    if (!schoolId || !target?.userId) return null;
    const { secCfg } = await getSecurityConfig(schoolId);
    if (secCfg.enabled === false || secCfg.onDirectReset === false) return null;

    const recipient = await resolveTargetAccountRecipient({
      schoolId,
      targetId: String(target.userId),
      targetModel: target.targetModel,
      role: target.role,
      name: target.name,
      email: target.email,
    });
    if (!recipient) return null;

    const reviewerName = reviewer.name || 'Administrator';
    const cleanNotes = truncateText(adminNotes, 160);
    const requestId = String(request?._id || request?.id || '');

    return await dispatchNotification({
      schoolId,
      sessionId,
      module: SECURITY_MODULE.key,
      eventKey: SECURITY_MODULE.events.DIRECT_RESET,
      type: SECURITY_MODULE.type,
      priority: 'high',
      title: 'Account Password Reset by Administrator',
      message: `Your account password was updated directly by ${reviewerName}.${forcePasswordChange ? ' Please update your password after signing in.' : ''}${cleanNotes ? ` Note: ${cleanNotes}` : ''}`,
      actionUrl: SECURITY_MODULE.defaultRoute,
      entityType: 'PasswordChangeRequest',
      entityId: requestId || String(target.userId),
      actor: {
        userId: reviewer.userId ? String(reviewer.userId) : null,
        role: normalizeRole(reviewer.role || 'school-admin'),
        name: reviewerName,
      },
      recipients: [recipient],
      roleVisibility: [normalizeRole(recipient.role)],
      targetMode: 'users',
      channelsOverride: buildSecurityChannelOverride(secCfg),
      metadata: {
        requestId,
        targetUserId: String(target.userId),
        targetRole: normalizeRole(recipient.role),
        forcePasswordChange: Boolean(forcePasswordChange),
      },
      emailDetails: [
        { label: 'Updated By', value: reviewerName },
        {
          label: 'Next Login Requirement',
          value: forcePasswordChange ? 'Change password on next login' : 'Ready to sign in',
        },
        ...(cleanNotes ? [{ label: 'Administrator Note', value: cleanNotes }] : []),
      ],
    });
  } catch (err) {
    console.error('[PasswordSecurityNotifications] notifyDirectPasswordReset error:', err.message);
    return null;
  }
}

export async function notifyOwnPasswordChanged({
  schoolId,
  sessionId = null,
  account = {},
  actor = {},
}) {
  try {
    if (!schoolId || !account?.userId) return null;
    const { secCfg } = await getSecurityConfig(schoolId);
    if (secCfg.enabled === false || secCfg.onOwnChange === false) return null;

    const recipient = await resolveTargetAccountRecipient({
      schoolId,
      targetId: String(account.userId),
      targetModel: account.targetModel,
      role: account.role || actor.role,
      name: account.name || actor.name,
      email: account.email || actor.email,
    });
    if (!recipient) return null;

    return await dispatchNotification({
      schoolId,
      sessionId,
      module: SECURITY_MODULE.key,
      eventKey: SECURITY_MODULE.events.OWN_CHANGED,
      type: SECURITY_MODULE.type,
      priority: 'normal',
      title: 'Password Changed Successfully',
      message:
        'Your account password was changed. If you did not authorize this update, contact your school administrator right away.',
      actionUrl: SECURITY_MODULE.defaultRoute,
      entityType: recipient.role === 'student' ? 'Student' : 'User',
      entityId: String(account.userId),
      actor: {
        userId: String(account.userId),
        role: normalizeRole(recipient.role),
        name: recipient.name,
      },
      recipients: [recipient],
      roleVisibility: [normalizeRole(recipient.role)],
      targetMode: 'users',
      channelsOverride: {
        ...buildSecurityChannelOverride(secCfg),
        sms: false,
      },
      metadata: {
        userId: String(account.userId),
        role: normalizeRole(recipient.role),
      },
      emailDetails: [
        { label: 'Account', value: recipient.name },
        { label: 'Event', value: 'Self-service password update' },
      ],
    });
  } catch (err) {
    console.error('[PasswordSecurityNotifications] notifyOwnPasswordChanged error:', err.message);
    return null;
  }
}
