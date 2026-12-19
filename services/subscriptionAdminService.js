import { checkFallback } from '../config/db.js';
import School from '../models/School.js';
import Student from '../models/Student.js';
import User from '../models/User.js';
import AccountSubscription from '../models/AccountSubscription.js';
import { academicError } from '../utils/academicScope.js';
import { logActivity } from '../utils/activityLogger.js';
import { FallbackDb } from './dbFallback.js';
import { findSchoolAccess } from './schoolAccessService.js';
import { getPublicGatewayStatus } from './cashfreeService.js';
import { checkoutOrigin, subscriptionSummary } from './accountSubscriptionService.js';

const defaults = {
  enabled: false,
  userAmount: 0,
  studentAmount: 0,
  termDays: 30,
  reminderDays: 7,
  revision: 0,
};

async function loadSchool(identifier) {
  const school = await findSchoolAccess(identifier);
  if (!school) throw academicError('School not found.', 404);
  return school;
}

async function orderStatsBySchool(schoolFilter, mode, fullRecords = null) {
  if (fullRecords) {
    const map = new Map();
    for (const rec of fullRecords) {
      for (const order of rec.orders || []) {
        if (order.status !== 'paid') continue;
        const entry = map.get(rec.schoolId) || {
          paidOrdersCount: 0,
          revenueCollected: 0,
          lastPaidAt: null,
        };
        entry.paidOrdersCount += 1;
        entry.revenueCollected = Number((entry.revenueCollected + Number(order.amount || 0)).toFixed(2));
        if (order.paidAt && (!entry.lastPaidAt || new Date(order.paidAt) > new Date(entry.lastPaidAt))) {
          entry.lastPaidAt = order.paidAt;
        }
        map.set(rec.schoolId, entry);
      }
    }
    return map;
  }
  const rows = await AccountSubscription.aggregate([
    { $match: { schoolId: schoolFilter, mode } },
    { $unwind: '$orders' },
    { $match: { 'orders.status': 'paid' } },
    {
      $group: {
        _id: '$schoolId',
        paidOrdersCount: { $sum: 1 },
        revenueCollected: { $sum: '$orders.amount' },
        lastPaidAt: { $max: '$orders.paidAt' },
      },
    },
  ]);
  return new Map(
    rows.map((row) => [
      row._id,
      {
        paidOrdersCount: row.paidOrdersCount || 0,
        revenueCollected: Number((row.revenueCollected || 0).toFixed(2)),
        lastPaidAt: row.lastPaidAt || null,
      },
    ])
  );
}

export async function listSubscriptions(identifier) {
  const schools = identifier
    ? [await loadSchool(identifier)]
    : checkFallback()
      ? FallbackDb.find('schools')
      : await School.find().select('schoolId schoolCode schoolName status accountBilling').lean();
  const schoolIndex = new Map(
    schools.map((school) => [String(school.schoolId || school._id), school])
  );
  const schoolFilter = { $in: [...schoolIndex.keys()] };
  const gateway = getPublicGatewayStatus();
  try {
    checkoutOrigin();
  } catch (error) {
    gateway.configured = false;
    gateway.message = error.message;
  }
  const rows = (name, model, projection, filter = {}) =>
    checkFallback()
      ? FallbackDb.find(name).filter(
          (row) => schoolIndex.has(row.schoolId) && (!filter.mode || row.mode === filter.mode)
        )
      : model
          .find({ schoolId: schoolFilter, ...filter })
          .select(projection)
          .lean();
  // Only the school detail view needs transaction history.
  const subscriptionFields = identifier
    ? '-orders.paymentSessionId'
    : { schoolId: 1, accountId: 1, kind: 1, expiresAt: 1, orders: { $slice: -1 } };
  const [users, students, records] = await Promise.all([
    rows('users', User, 'schoolId name username email phone role isActive status'),
    rows(
      'students',
      Student,
      'schoolId name admissionNumber email parentEmail className standardGrade section status'
    ),
    rows('accountSubscriptions', AccountSubscription, subscriptionFields, { mode: gateway.mode }),
  ]);
  const orderStats = await orderStatsBySchool(
    schoolFilter,
    gateway.mode,
    checkFallback() || identifier ? records : null
  );
  const index = new Map(
    records.map((row) => [row.schoolId + ':' + row.kind + ':' + row.accountId, row])
  );
  const present = (kind) => (user) => {
    const id = String(user._id || user.id);
    const school = schoolIndex.get(user.schoolId);
    const role = kind === 'student' ? 'student' : user.role;
    const record = index.get(user.schoolId + ':' + kind + ':' + id);
    const summary = subscriptionSummary(school, { role }, record);
    if (!identifier) delete summary.history;
    const email =
      kind === 'student'
        ? user.email || user.parentEmail || ''
        : user.email || '';
    const classLabel =
      kind === 'student'
        ? [user.className || user.standardGrade, user.section].filter(Boolean).join('-')
        : '';
    return {
      id,
      name: user.name,
      role,
      schoolId: user.schoolId,
      schoolName: school.schoolName,
      identifier: kind === 'student' ? user.admissionNumber : user.username || user.email,
      email,
      phone: user.phone || '',
      classLabel,
      accountStatus: user.isActive === false ? 'inactive' : user.status || 'active',
      ...summary,
    };
  };

  const presentedUsers = users.map(present('user'));
  const presentedStudents = students.map(present('student'));
  const schoolStatsMap = new Map(
    [...schoolIndex.keys()].map((id) => {
      const ord = orderStats.get(id) || { paidOrdersCount: 0, revenueCollected: 0, lastPaidAt: null };
      return [
        id,
        {
          usersCount: 0,
          studentsCount: 0,
          totalAccounts: 0,
          paid: 0,
          expiring: 0,
          unpaid: 0,
          expired: 0,
          exempt: 0,
          disabled: 0,
          pending: 0,
          ...ord,
        },
      ];
    })
  );

  for (const row of presentedUsers) {
    const bucket = schoolStatsMap.get(row.schoolId);
    if (!bucket) continue;
    bucket.usersCount += 1;
    bucket.totalAccounts += 1;
    if (bucket[row.status] !== undefined) bucket[row.status] += 1;
    if (row.pending) bucket.pending += 1;
  }
  for (const row of presentedStudents) {
    const bucket = schoolStatsMap.get(row.schoolId);
    if (!bucket) continue;
    bucket.studentsCount += 1;
    bucket.totalAccounts += 1;
    if (bucket[row.status] !== undefined) bucket[row.status] += 1;
    if (row.pending) bucket.pending += 1;
  }

  const enrichedSchools = schools.map((school) => {
    const sid = String(school.schoolId || school._id);
    const plan = { ...defaults, ...school.accountBilling };
    return {
      id: sid,
      recordId: String(school._id || sid),
      name: school.schoolName,
      code: school.schoolCode || '',
      status: school.status || 'active',
      plan,
      stats: schoolStatsMap.get(sid),
    };
  });

  const summary = enrichedSchools.reduce(
    (acc, item) => {
      acc.totalSchools += 1;
      if (item.plan.enabled) acc.billingEnabledSchools += 1;
      const st = item.stats;
      acc.usersCount += st.usersCount;
      acc.studentsCount += st.studentsCount;
      acc.totalAccounts += st.totalAccounts;
      acc.paid += st.paid;
      acc.expiring += st.expiring;
      acc.unpaid += st.unpaid;
      acc.expired += st.expired;
      acc.exempt += st.exempt;
      acc.disabled += st.disabled;
      acc.pending += st.pending;
      acc.paidOrdersCount += st.paidOrdersCount;
      acc.revenueCollected = Number((acc.revenueCollected + st.revenueCollected).toFixed(2));
      if (st.lastPaidAt && (!acc.lastPaidAt || new Date(st.lastPaidAt) > new Date(acc.lastPaidAt))) {
        acc.lastPaidAt = st.lastPaidAt;
      }
      return acc;
    },
    {
      totalSchools: 0,
      billingEnabledSchools: 0,
      usersCount: 0,
      studentsCount: 0,
      totalAccounts: 0,
      paid: 0,
      expiring: 0,
      unpaid: 0,
      expired: 0,
      exempt: 0,
      disabled: 0,
      pending: 0,
      paidOrdersCount: 0,
      revenueCollected: 0,
      lastPaidAt: null,
    }
  );

  return {
    plan: identifier ? { ...defaults, ...schools[0].accountBilling } : null,
    gateway,
    summary,
    schools: enrichedSchools,
    users: presentedUsers,
    students: presentedStudents,
  };
}

export async function saveSubscriptionPlan(identifier, input, actor) {
  const school = await loadSchool(identifier);
  const { enabled, revision, userAmount, studentAmount, termDays, reminderDays } = input;
  if (typeof enabled !== 'boolean' || !Number.isInteger(revision) || revision < 0) {
    throw academicError('Choose a billing status and refresh the current plan.');
  }
  const validAmount = (value) =>
    Number.isFinite(value) &&
    Number.isSafeInteger(Math.round(value * 100)) &&
    Number(value.toFixed(2)) === value &&
    (value >= 1 || (!enabled && value === 0));
  if (!validAmount(userAmount) || !validAmount(studentAmount)) {
    throw academicError('Enter prices of at least INR 1 with up to two decimal places.');
  }
  if (
    !Number.isSafeInteger(termDays) ||
    termDays < 1 ||
    !Number.isFinite(new Date(Date.now() + termDays * 86400000).getTime()) ||
    !Number.isInteger(reminderDays) ||
    reminderDays < 0 ||
    reminderDays >= termDays
  ) {
    throw academicError(
      'Enter a positive term and a reminder between zero and one day less than the term.'
    );
  }
  if (enabled) {
    if (!getPublicGatewayStatus().configured) {
      throw academicError('Configure Cashfree before requiring subscriptions.', 409);
    }
    checkoutOrigin();
  }
  const plan = {
    enabled,
    userAmount,
    studentAmount,
    termDays,
    reminderDays,
    revision: revision + 1,
    updatedBy: String(actor._id),
    updatedAt: new Date(),
  };
  const changed = checkFallback()
    ? await FallbackDb.transaction(['schools'], ({ schools }) => {
        const current = schools.find((row) => row._id === school._id);
        if (!current || (current.accountBilling?.revision || 0) !== revision) return false;
        current.accountBilling = plan;
        return true;
      })
    : await School.findOneAndUpdate(
        { _id: school._id, 'accountBilling.revision': revision || { $in: [0, null] } },
        { $set: { accountBilling: plan } },
        { runValidators: true }
      );
  if (!changed) {
    throw academicError('Another administrator changed billing. Refresh and try again.', 409);
  }
  await logActivity({
    schoolId: school.schoolId,
    userId: actor._id,
    module: 'platform-subscriptions',
    action: 'UPDATE',
    recordId: String(school._id),
    details: 'Updated account subscription plan',
    metadata: { before: school.accountBilling || defaults, after: plan },
  });
  return plan;
}
