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

export async function listSubscriptions(identifier) {
  const schools = identifier
    ? [await loadSchool(identifier)]
    : checkFallback()
      ? FallbackDb.find('schools')
      : await School.find().select('schoolId schoolName accountBilling').lean();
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
    rows('users', User, 'schoolId name username email role isActive status'),
    rows('students', Student, 'schoolId name admissionNumber status'),
    rows('accountSubscriptions', AccountSubscription, subscriptionFields, { mode: gateway.mode }),
  ]);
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
    return {
      id,
      name: user.name,
      role,
      schoolId: user.schoolId,
      schoolName: school.schoolName,
      identifier: kind === 'student' ? user.admissionNumber : user.username || user.email,
      accountStatus: user.isActive === false ? 'inactive' : user.status || 'active',
      ...summary,
    };
  };
  return {
    plan: identifier ? { ...defaults, ...schools[0].accountBilling } : null,
    gateway,
    schools: schools.map((school) => ({
      id: school.schoolId || school._id,
      name: school.schoolName,
    })),
    users: users.map(present('user')),
    students: students.map(present('student')),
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
