import AccountSubscription from '../models/AccountSubscription.js';
import SchoolEmail from '../models/SchoolEmail.js';
import Setting from '../models/Setting.js';
import Student from '../models/Student.js';
import User from '../models/User.js';
import { checkoutOrigin } from './accountSubscriptionService.js';
import { getPublicGatewayStatus } from './cashfreeService.js';
import { MODULE_LABELS, resolveModuleKey } from './emailMonitoringService.js';
import { getEmailConfiguration } from './notifications/emailConfiguration.js';
import { normalizeRole } from './roleAccessService.js';
import { emailPeriods, schoolEmailState } from './schoolEmailService.js';

const DAY_MS = 86_400_000;
const EXEMPT_ROLES = new Set(['super-admin', 'platform-super-admin']);

function safeGatewayInfo() {
  const gateway = getPublicGatewayStatus();
  try {
    checkoutOrigin();
  } catch (error) {
    gateway.configured = false;
    gateway.message = error.message;
  }
  return gateway;
}

function summarizeSubscriptionRows(subDocs = [], nowMs, reminderBySchool, periodStartMs = null) {
  const map = new Map();
  for (const doc of subDocs) {
    const entry = map.get(doc.schoolId) || {
      activePaidCount: 0,
      expiringCount: 0,
      expiredCount: 0,
      pendingCount: 0,
      paidOrdersCount: 0,
      revenueCollected: 0,
      periodPaidOrdersCount: 0,
      periodRevenueCollected: 0,
      lastPaidAt: null,
    };
    const reminderDays = reminderBySchool.get(doc.schoolId) ?? 7;
    const expMs = doc.expiresAt ? new Date(doc.expiresAt).getTime() : 0;
    if (expMs > nowMs) {
      entry.activePaidCount += 1;
      const daysLeft = Math.max(0, Math.ceil((expMs - nowMs) / DAY_MS));
      if (daysLeft <= reminderDays) entry.expiringCount += 1;
    } else if (doc.expiresAt) {
      entry.expiredCount += 1;
    }

    let hasPending = false;
    for (const order of doc.orders || []) {
      if (order.status === 'pending') hasPending = true;
      if (order.status === 'paid') {
        const amount = Number(order.amount || 0);
        entry.paidOrdersCount += 1;
        entry.revenueCollected = Number((entry.revenueCollected + amount).toFixed(2));
        const paidTime = order.paidAt ? new Date(order.paidAt).getTime() : 0;
        if (periodStartMs && paidTime >= periodStartMs) {
          entry.periodPaidOrdersCount += 1;
          entry.periodRevenueCollected = Number((entry.periodRevenueCollected + amount).toFixed(2));
        }
        if (order.paidAt && (!entry.lastPaidAt || new Date(order.paidAt) > new Date(entry.lastPaidAt))) {
          entry.lastPaidAt = order.paidAt;
        }
      }
    }
    if (hasPending) entry.pendingCount += 1;
    map.set(doc.schoolId, entry);
  }
  return map;
}

export async function loadSchoolOperationalSummaries(schoolDocs = []) {
  if (!schoolDocs.length) return new Map();
  const schoolIds = schoolDocs.map((s) => s.schoolId || s._id).filter(Boolean);
  const periods = emailPeriods();
  const gateway = safeGatewayInfo();
  const nowMs = Date.now();
  const reminderBySchool = new Map(
    schoolDocs.map((s) => [s.schoolId || s._id, Number(s.accountBilling?.reminderDays ?? 7)])
  );

  const [settingDocs, emailRows, subRows] = await Promise.all([
    Setting.find({ schoolId: { $in: schoolIds } })
      .select('schoolId enableEmailAlerts enableAutoReminder +emailConfiguration')
      .lean(),
    SchoolEmail.aggregate([
      { $match: { schoolId: { $in: schoolIds } } },
      {
        $group: {
          _id: '$schoolId',
          accepted: { $sum: '$acceptedCount' },
          failed: {
            $sum: {
              $cond: [
                { $in: ['$status', ['failed', 'partial']] },
                { $subtract: ['$count', '$acceptedCount'] },
                0,
              ],
            },
          },
          blocked: { $sum: { $cond: [{ $eq: ['$status', 'blocked'] }, '$count', 0] } },
          totalAttempts: { $sum: 1 },
          lastSentAt: { $max: '$createdAt' },
        },
      },
    ]),
    AccountSubscription.aggregate([
      { $match: { schoolId: { $in: schoolIds }, mode: gateway.mode } },
      { $project: { schoolId: 1, expiresAt: 1, orders: 1 } },
    ]),
  ]);

  const settingMap = new Map(settingDocs.map((doc) => [doc.schoolId, doc]));
  const emailMap = new Map(emailRows.map((row) => [row._id, row]));
  const subStatsMap = summarizeSubscriptionRows(subRows, nowMs, reminderBySchool);

  const result = new Map();
  for (const school of schoolDocs) {
    const sid = school.schoolId || school._id;
    const setting = settingMap.get(sid);
    const config = getEmailConfiguration(setting?.emailConfiguration);
    const emailRow = emailMap.get(sid) || {
      accepted: 0,
      failed: 0,
      blocked: 0,
      totalAttempts: 0,
      lastSentAt: null,
    };
    const emailState = schoolEmailState(school, periods);
    const overall = school.emailMeter?.overall != null ? emailState.overall : emailRow.accepted || 0;
    const billing = school.accountBilling || {};
    const reminderDays = reminderBySchool.get(sid) ?? 7;
    const subStats = subStatsMap.get(sid) || {
      activePaidCount: 0,
      expiringCount: 0,
      expiredCount: 0,
      pendingCount: 0,
      paidOrdersCount: 0,
      revenueCollected: 0,
      lastPaidAt: null,
    };

    result.set(sid, {
      emailSummary: {
        enabled: emailState.policy.enabled,
        held: emailState.held,
        schoolAlertsEnabled: setting?.enableEmailAlerts !== false,
        autoReminderEnabled: setting?.enableAutoReminder !== false,
        daily: emailState.daily,
        dailyLimit: emailState.policy.dailyLimit,
        monthly: emailState.monthly,
        monthlyLimit: emailState.policy.monthlyLimit,
        overall,
        overallLimit: emailState.policy.overallLimit,
        accepted: emailRow.accepted || 0,
        failed: emailRow.failed || 0,
        blocked: emailRow.blocked || 0,
        totalAttempts: emailRow.totalAttempts || 0,
        lastSentAt: emailRow.lastSentAt || null,
        disabledModuleIds: config.disabledModules,
        disabledModulesCount: config.disabledModules.length,
        mutedEventsCount: config.disabledEvents.length,
        senderName: config.branding?.senderName || '',
        replyTo: config.branding?.replyTo || '',
      },
      subscriptionSummary: {
        enabled: Boolean(billing.enabled),
        mode: gateway.mode,
        gatewayConfigured: gateway.configured,
        userAmount: Number(billing.userAmount || 0),
        studentAmount: Number(billing.studentAmount || 0),
        termDays: Number(billing.termDays || 30),
        reminderDays,
        activePaidCount: subStats.activePaidCount,
        expiringCount: subStats.expiringCount,
        expiredCount: subStats.expiredCount,
        pendingCount: subStats.pendingCount,
        paidOrdersCount: subStats.paidOrdersCount,
        revenueCollected: subStats.revenueCollected,
        lastPaidAt: subStats.lastPaidAt,
      },
    });
  }
  return result;
}

export async function buildOperationsEmailAndSubscriptionOverview(
  schoolDocs = [],
  { days = 7 } = {}
) {
  const gateway = safeGatewayInfo();
  const periods = emailPeriods();
  const periodDays = Number(days) || 7;
  const periodStartMs = Date.now() - periodDays * DAY_MS;
  const periodStartDate = new Date(periodStartMs);

  if (!schoolDocs.length) {
    return {
      emailOverview: {
        days: periodDays,
        totalSchools: 0,
        activeEmailSchools: 0,
        platformPausedCount: 0,
        heldSchoolsCount: 0,
        studioDisabledCount: 0,
        dailyUsed: 0,
        monthlyUsed: 0,
        overallAccepted: 0,
        totalFailed: 0,
        totalBlocked: 0,
        periodAccepted: 0,
        periodFailed: 0,
        periodBlocked: 0,
        periodAttempts: 0,
        periodRecipients: 0,
        successRate: 100,
        lastSentAt: null,
        byModule: [],
        schools: [],
      },
      subscriptionOverview: {
        days: periodDays,
        mode: gateway.mode,
        gatewayConfigured: gateway.configured,
        gatewayMessage: gateway.message || '',
        totalSchools: 0,
        billingEnabledSchools: 0,
        totalUsers: 0,
        totalStudents: 0,
        totalAccounts: 0,
        activePaidCount: 0,
        expiringCount: 0,
        expiredCount: 0,
        unpaidCount: 0,
        exemptCount: 0,
        disabledCount: 0,
        pendingCount: 0,
        paidOrdersCount: 0,
        revenueCollected: 0,
        periodPaidOrdersCount: 0,
        periodRevenueCollected: 0,
        lastPaidAt: null,
        schools: [],
      },
    };
  }

  const schoolIds = schoolDocs.map((s) => s.schoolId || s._id).filter(Boolean);
  const reminderBySchool = new Map(
    schoolDocs.map((s) => [s.schoolId || s._id, Number(s.accountBilling?.reminderDays ?? 7)])
  );
  const nowMs = Date.now();
  const condSum = (cond, expr) => ({ $sum: { $cond: [cond, expr, 0] } });
  const isPeriod = { $gte: ['$createdAt', periodStartDate] };
  const isFailed = { $in: ['$status', ['failed', 'partial']] };
  const isBlocked = { $eq: ['$status', 'blocked'] };
  const failedUnits = { $subtract: ['$count', '$acceptedCount'] };

  const [settingDocs, emailBySchoolRows, emailModuleRows, subDocs, userRoleCounts, studentCounts] =
    await Promise.all([
      Setting.find({ schoolId: { $in: schoolIds } })
        .select('schoolId enableEmailAlerts enableAutoReminder +emailConfiguration')
        .lean(),
      SchoolEmail.aggregate([
        { $match: { schoolId: { $in: schoolIds } } },
        {
          $group: {
            _id: '$schoolId',
            accepted: { $sum: '$acceptedCount' },
            failed: condSum(isFailed, failedUnits),
            blocked: condSum(isBlocked, '$count'),
            attempts: { $sum: 1 },
            periodAccepted: condSum(isPeriod, '$acceptedCount'),
            periodFailed: condSum({ $and: [isPeriod, isFailed] }, failedUnits),
            periodBlocked: condSum({ $and: [isPeriod, isBlocked] }, '$count'),
            periodAttempts: condSum(isPeriod, 1),
            periodRecipients: condSum(isPeriod, '$count'),
            lastSentAt: { $max: '$createdAt' },
          },
        },
      ]),
      SchoolEmail.aggregate([
        { $match: { schoolId: { $in: schoolIds }, createdAt: { $gte: periodStartDate } } },
        {
          $group: {
            _id: { $ifNull: ['$module', '$event'] },
            attempts: { $sum: 1 },
            accepted: { $sum: '$acceptedCount' },
            failed: condSum(isFailed, failedUnits),
            blocked: condSum(isBlocked, '$count'),
          },
        },
        { $sort: { accepted: -1, attempts: -1 } },
      ]),
      AccountSubscription.aggregate([
        { $match: { schoolId: { $in: schoolIds }, mode: gateway.mode } },
        { $project: { schoolId: 1, expiresAt: 1, orders: 1 } },
      ]),
      User.aggregate([
        { $match: { schoolId: { $in: schoolIds } } },
        { $group: { _id: { schoolId: '$schoolId', role: '$role' }, count: { $sum: 1 } } },
      ]),
      Student.aggregate([
        { $match: { schoolId: { $in: schoolIds } } },
        { $group: { _id: '$schoolId', count: { $sum: 1 } } },
      ]),
    ]);

  const settingMap = new Map(settingDocs.map((doc) => [doc.schoolId, doc]));
  const emailMap = new Map(emailBySchoolRows.map((row) => [row._id, row]));
  const subStatsMap = summarizeSubscriptionRows(subDocs, nowMs, reminderBySchool, periodStartMs);

  const accountCountsBySchool = new Map();
  for (const row of userRoleCounts) {
    const sid = row._id?.schoolId;
    if (!sid) continue;
    const bucket = accountCountsBySchool.get(sid) || {
      usersCount: 0,
      exemptCount: 0,
      billableUsersCount: 0,
      studentsCount: 0,
    };
    bucket.usersCount += row.count || 0;
    if (EXEMPT_ROLES.has(normalizeRole(row._id?.role))) {
      bucket.exemptCount += row.count || 0;
    } else {
      bucket.billableUsersCount += row.count || 0;
    }
    accountCountsBySchool.set(sid, bucket);
  }
  for (const row of studentCounts) {
    const sid = row._id;
    if (!sid) continue;
    const bucket = accountCountsBySchool.get(sid) || {
      usersCount: 0,
      exemptCount: 0,
      billableUsersCount: 0,
      studentsCount: 0,
    };
    bucket.studentsCount += row.count || 0;
    accountCountsBySchool.set(sid, bucket);
  }

  const moduleBuckets = new Map();
  for (const row of emailModuleRows) {
    const rawKey = String(row._id || '');
    const key = resolveModuleKey({ event: rawKey, module: rawKey.includes('.') ? '' : rawKey });
    const existing = moduleBuckets.get(key) || {
      key,
      label: MODULE_LABELS[key] || key,
      attempts: 0,
      accepted: 0,
      failed: 0,
      blocked: 0,
    };
    existing.attempts += row.attempts || 0;
    existing.accepted += row.accepted || 0;
    existing.failed += row.failed || 0;
    existing.blocked += row.blocked || 0;
    moduleBuckets.set(key, existing);
  }
  const byModule = [...moduleBuckets.values()]
    .sort((a, b) => b.accepted + b.attempts - (a.accepted + a.attempts))
    .slice(0, 8);

  const emailSchools = [];
  const subSchools = [];

  const emailTotals = {
    days: periodDays,
    totalSchools: schoolDocs.length,
    activeEmailSchools: 0,
    platformPausedCount: 0,
    heldSchoolsCount: 0,
    studioDisabledCount: 0,
    dailyUsed: 0,
    monthlyUsed: 0,
    overallAccepted: 0,
    totalFailed: 0,
    totalBlocked: 0,
    periodAccepted: 0,
    periodFailed: 0,
    periodBlocked: 0,
    periodAttempts: 0,
    periodRecipients: 0,
    lastSentAt: null,
  };

  const subTotals = {
    days: periodDays,
    mode: gateway.mode,
    gatewayConfigured: gateway.configured,
    gatewayMessage: gateway.message || '',
    totalSchools: schoolDocs.length,
    billingEnabledSchools: 0,
    totalUsers: 0,
    totalStudents: 0,
    totalAccounts: 0,
    activePaidCount: 0,
    expiringCount: 0,
    expiredCount: 0,
    unpaidCount: 0,
    exemptCount: 0,
    disabledCount: 0,
    pendingCount: 0,
    paidOrdersCount: 0,
    revenueCollected: 0,
    periodPaidOrdersCount: 0,
    periodRevenueCollected: 0,
    lastPaidAt: null,
  };

  for (const school of schoolDocs) {
    const sid = school.schoolId || school._id;
    const setting = settingMap.get(sid);
    const config = getEmailConfiguration(setting?.emailConfiguration);
    const emailRow = emailMap.get(sid) || {
      accepted: 0,
      failed: 0,
      blocked: 0,
      attempts: 0,
      periodAccepted: 0,
      periodFailed: 0,
      periodBlocked: 0,
      periodAttempts: 0,
      periodRecipients: 0,
      lastSentAt: null,
    };
    const emailState = schoolEmailState(school, periods);
    const overall = school.emailMeter?.overall != null ? emailState.overall : emailRow.accepted || 0;
    const schoolAlertsEnabled = setting?.enableEmailAlerts !== false;
    const autoReminderEnabled = setting?.enableAutoReminder !== false;

    if (emailState.held) emailTotals.heldSchoolsCount += 1;
    else if (!emailState.policy.enabled) emailTotals.platformPausedCount += 1;
    else if (schoolAlertsEnabled) emailTotals.activeEmailSchools += 1;
    if (!schoolAlertsEnabled) emailTotals.studioDisabledCount += 1;

    emailTotals.dailyUsed += emailState.daily || 0;
    emailTotals.monthlyUsed += emailState.monthly || 0;
    emailTotals.overallAccepted += overall;
    emailTotals.totalFailed += emailRow.failed || 0;
    emailTotals.totalBlocked += emailRow.blocked || 0;
    emailTotals.periodAccepted += emailRow.periodAccepted || 0;
    emailTotals.periodFailed += emailRow.periodFailed || 0;
    emailTotals.periodBlocked += emailRow.periodBlocked || 0;
    emailTotals.periodAttempts += emailRow.periodAttempts || 0;
    emailTotals.periodRecipients += emailRow.periodRecipients || 0;
    if (
      emailRow.lastSentAt &&
      (!emailTotals.lastSentAt || new Date(emailRow.lastSentAt) > new Date(emailTotals.lastSentAt))
    ) {
      emailTotals.lastSentAt = emailRow.lastSentAt;
    }

    emailSchools.push({
      id: school._id,
      schoolId: sid,
      schoolName: school.schoolName,
      schoolCode: school.schoolCode,
      status: school.status || 'active',
      policyEnabled: emailState.policy.enabled,
      held: emailState.held,
      schoolAlertsEnabled,
      autoReminderEnabled,
      disabledModulesCount: config.disabledModules.length,
      daily: emailState.daily,
      dailyLimit: emailState.policy.dailyLimit,
      monthly: emailState.monthly,
      monthlyLimit: emailState.policy.monthlyLimit,
      overall,
      overallLimit: emailState.policy.overallLimit,
      accepted: emailRow.accepted || 0,
      failed: emailRow.failed || 0,
      blocked: emailRow.blocked || 0,
      periodAccepted: emailRow.periodAccepted || 0,
      periodFailed: emailRow.periodFailed || 0,
      periodBlocked: emailRow.periodBlocked || 0,
      periodAttempts: emailRow.periodAttempts || 0,
      lastSentAt: emailRow.lastSentAt || null,
    });

    const billing = school.accountBilling || {};
    const billingEnabled = Boolean(billing.enabled);
    const ac = accountCountsBySchool.get(sid) || {
      usersCount: 0,
      exemptCount: 0,
      billableUsersCount: 0,
      studentsCount: 0,
    };
    const subStats = subStatsMap.get(sid) || {
      activePaidCount: 0,
      expiringCount: 0,
      expiredCount: 0,
      pendingCount: 0,
      paidOrdersCount: 0,
      revenueCollected: 0,
      periodPaidOrdersCount: 0,
      periodRevenueCollected: 0,
      lastPaidAt: null,
    };
    const totalSchoolAccounts = ac.usersCount + ac.studentsCount;
    const potentialBillable = ac.billableUsersCount + ac.studentsCount;
    const billableAccounts = billingEnabled ? potentialBillable : 0;
    const disabledAccounts = billingEnabled ? 0 : potentialBillable;
    const unpaidAccounts = billingEnabled
      ? Math.max(0, potentialBillable - subStats.activePaidCount - subStats.expiredCount)
      : 0;

    if (billingEnabled) subTotals.billingEnabledSchools += 1;
    subTotals.totalUsers += ac.usersCount;
    subTotals.totalStudents += ac.studentsCount;
    subTotals.totalAccounts += totalSchoolAccounts;
    subTotals.activePaidCount += subStats.activePaidCount;
    subTotals.expiringCount += subStats.expiringCount;
    subTotals.expiredCount += subStats.expiredCount;
    subTotals.unpaidCount += unpaidAccounts;
    subTotals.exemptCount += ac.exemptCount;
    subTotals.disabledCount += disabledAccounts;
    subTotals.pendingCount += subStats.pendingCount;
    subTotals.paidOrdersCount += subStats.paidOrdersCount;
    subTotals.revenueCollected = Number((subTotals.revenueCollected + subStats.revenueCollected).toFixed(2));
    subTotals.periodPaidOrdersCount += subStats.periodPaidOrdersCount;
    subTotals.periodRevenueCollected = Number(
      (subTotals.periodRevenueCollected + subStats.periodRevenueCollected).toFixed(2)
    );
    if (
      subStats.lastPaidAt &&
      (!subTotals.lastPaidAt || new Date(subStats.lastPaidAt) > new Date(subTotals.lastPaidAt))
    ) {
      subTotals.lastPaidAt = subStats.lastPaidAt;
    }

    subSchools.push({
      id: school._id,
      schoolId: sid,
      schoolName: school.schoolName,
      schoolCode: school.schoolCode,
      subscriptionPlan: school.subscriptionPlan || 'standard',
      billingEnabled,
      userAmount: Number(billing.userAmount || 0),
      studentAmount: Number(billing.studentAmount || 0),
      termDays: Number(billing.termDays || 30),
      reminderDays: reminderBySchool.get(sid) ?? 7,
      usersCount: ac.usersCount,
      studentsCount: ac.studentsCount,
      totalAccounts: totalSchoolAccounts,
      billableAccounts,
      activePaidCount: subStats.activePaidCount,
      expiringCount: subStats.expiringCount,
      expiredCount: subStats.expiredCount,
      unpaidCount: unpaidAccounts,
      exemptCount: ac.exemptCount,
      pendingCount: subStats.pendingCount,
      paidOrdersCount: subStats.paidOrdersCount,
      revenueCollected: subStats.revenueCollected,
      periodPaidOrdersCount: subStats.periodPaidOrdersCount,
      periodRevenueCollected: subStats.periodRevenueCollected,
      lastPaidAt: subStats.lastPaidAt,
    });
  }

  const periodBase = emailTotals.periodAccepted + emailTotals.periodFailed;
  const successRate =
    periodBase > 0 ? Math.round((emailTotals.periodAccepted / periodBase) * 1000) / 10 : 100;

  return {
    emailOverview: {
      ...emailTotals,
      successRate,
      byModule,
      schools: emailSchools.sort(
        (a, b) => b.periodAccepted - a.periodAccepted || b.overall - a.overall
      ),
    },
    subscriptionOverview: {
      ...subTotals,
      schools: subSchools.sort(
        (a, b) =>
          b.revenueCollected - a.revenueCollected ||
          Number(b.billingEnabled) - Number(a.billingEnabled)
      ),
    },
  };
}
