import { createHash, randomUUID } from 'node:crypto';
import { checkFallback } from '../config/db.js';
import AccountSubscription from '../models/AccountSubscription.js';
import Student from '../models/Student.js';
import User from '../models/User.js';
import { academicError } from '../utils/academicScope.js';
import { isStudentUnavailable } from '../utils/studentStatus.js';
import { FallbackDb } from './dbFallback.js';
import { normalizeRole } from './roleAccessService.js';
import { findSchoolAccess, isSchoolHeld } from './schoolAccessService.js';
import {
  createCashfreeOrder,
  fetchCashfreeOrder,
  fetchCashfreeOrderVerification,
  getCashfreeConfig,
} from './cashfreeService.js';

const day = 86400000;
const kindOf = (user) => (normalizeRole(user.role) === 'student' ? 'student' : 'user');
const isExempt = (user) =>
  ['super-admin', 'platform-super-admin'].includes(normalizeRole(user.role));
const pendingOrder = (record) => record?.orders.find((o) => o.status === 'pending');
const identity = (user) => {
  const kind = kindOf(user);
  const accountId = String(user._id || user.id);
  const schoolId = String(user.schoolId);
  const mode = getCashfreeConfig().mode;
  const _id = createHash('sha256')
    .update(JSON.stringify([schoolId, kind, accountId, mode]))
    .digest('hex');
  return { _id, schoolId, accountId, kind, mode };
};

export function checkoutOrigin() {
  const { mode } = getCashfreeConfig();
  try {
    const url = new URL(
      process.env.ADMIN_UI_URL || (mode === 'sandbox' ? 'http://localhost:5100' : '')
    );
    if (url.protocol === 'https:' || (mode === 'sandbox' && url.protocol === 'http:')) {
      return url.origin;
    }
  } catch {
    /* Missing or invalid deployment configuration. */
  }
  throw academicError('Configure ADMIN_UI_URL for subscription checkout.', 503);
}

export function subscriptionSummary(school, user, record, now = Date.now()) {
  const plan = school?.accountBilling || {};
  const exempt = isExempt(user);
  const required = !exempt && Boolean(plan.enabled);
  const expiresAt = record?.expiresAt || null;
  const remaining = expiresAt ? new Date(expiresAt).getTime() - now : 0;
  const active = remaining > 0;
  const daysLeft = Math.max(0, Math.ceil(remaining / day));
  const expiring = active && daysLeft <= plan.reminderDays;
  const pending = pendingOrder(record);
  let status = expiresAt ? 'expired' : 'unpaid';
  if (active) status = expiring ? 'expiring' : 'paid';
  if (!required) status = exempt ? 'exempt' : 'disabled';
  return {
    status,
    required,
    hasAccess: !required || active,
    expiresAt,
    daysLeft,
    mode: getCashfreeConfig().mode,
    canRenew: required && (!active || expiring),
    amount: pending?.amount ?? (kindOf(user) === 'student' ? plan.studentAmount : plan.userAmount),
    termDays: pending?.termDays ?? plan.termDays,
    pending: Boolean(pending),
    resumable: Boolean(pending?.paymentSessionId),
    history: (record?.orders || [])
      .map(
        ({
          orderId,
          amount,
          termDays,
          status,
          createdAt,
          paidAt,
          startsAt,
          expiresAt,
          paymentId,
        }) => ({
          orderId,
          amount,
          termDays,
          status,
          createdAt,
          paidAt,
          startsAt,
          expiresAt,
          paymentId,
        })
      )
      .reverse(),
  };
}

async function readAccount(key) {
  return checkFallback()
    ? FallbackDb.findOne('accountSubscriptions', key)
    : AccountSubscription.findOne(key).lean();
}

export async function getSubscriptionAccess(school, user) {
  if (!school?.accountBilling?.enabled || isExempt(user)) return subscriptionSummary(school, user);
  return subscriptionSummary(school, user, await readAccount(identity(user)));
}

// The entitlement and its orders share a version. Checkout retries and webhook
// deliveries can race, but only one writer can grant the term for a paid order.
async function changeAccount(key, change) {
  const apply = (existing) => {
    const record = existing || { ...key, version: 0, orders: [] };
    if (change(record) === false) return null;
    record.version += 1;
    return record;
  };
  if (checkFallback()) {
    return FallbackDb.transaction(['accountSubscriptions'], ({ accountSubscriptions }) => {
      const existing = accountSubscriptions.find((row) => row._id === key._id);
      const updated = apply(existing);
      if (updated && !existing) accountSubscriptions.push(updated);
      return updated || existing;
    });
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await readAccount(key);
    const updated = apply(existing);
    if (!updated) return existing;
    if (!existing) {
      try {
        await AccountSubscription.create(updated);
        return updated;
      } catch (error) {
        if (error.code !== 11000) throw error;
      }
    } else {
      const { orders, version, expiresAt } = updated;
      const result = await AccountSubscription.updateOne(
        { ...key, version: version - 1 },
        { $set: { orders, version, expiresAt } },
        { runValidators: true }
      );
      if (result.modifiedCount) return updated;
    }
  }
  throw academicError('Subscription changed. Refresh your account and retry.', 409);
}

async function locateOrder(orderId) {
  if (typeof orderId !== 'string' || !/^[a-f0-9-]{36}$/.test(orderId)) {
    throw academicError('Invalid checkout link.');
  }
  const mode = getCashfreeConfig().mode;
  const record = checkFallback()
    ? FallbackDb.find('accountSubscriptions').find(
        (row) => row.mode === mode && row.orders.some((o) => o.orderId === orderId)
      )
    : await AccountSubscription.findOne({ mode, 'orders.orderId': orderId }).lean();
  if (!record) throw academicError('Checkout not found.', 404);
  const { _id, schoolId, accountId, kind } = record;
  return {
    key: { _id, schoolId, accountId, kind, mode },
    order: record.orders.find((o) => o.orderId === orderId),
  };
}

export async function verifySubscriptionOrder(orderId) {
  const { key, order } = await locateOrder(orderId);
  if (order.status !== 'pending') return { status: order.status };
  const {
    order: remote,
    orderStatus,
    successfulPayment: payment,
  } = await fetchCashfreeOrderVerification(orderId);
  if (
    remote.order_id !== orderId ||
    remote.order_currency !== 'INR' ||
    Number(remote.order_amount) !== order.amount
  ) {
    throw academicError('Checkout details could not be verified.', 409);
  }
  const expired = ['EXPIRED', 'TERMINATED'].includes(orderStatus);
  if (!expired && orderStatus !== 'PAID') return { status: 'pending' };
  if (
    !expired &&
    (!payment?.cf_payment_id ||
      payment.order_id !== orderId ||
      payment.payment_currency !== 'INR' ||
      Number(payment.payment_amount) !== order.amount)
  ) {
    throw academicError('Payment confirmation is pending. Check again shortly.', 503);
  }
  const record = await changeAccount(key, (account) => {
    const item = account.orders.find((o) => o.orderId === orderId);
    if (item?.status !== 'pending') return false;
    delete item.paymentSessionId;
    if (expired) {
      item.status = 'expired';
      return;
    }
    const start = Math.max(Date.now(), new Date(account.expiresAt).getTime() || 0);
    item.status = 'paid';
    item.paymentId = String(payment.cf_payment_id);
    item.paidAt = new Date();
    item.startsAt = new Date(start);
    item.expiresAt = new Date(start + item.termDays * day);
    account.expiresAt = item.expiresAt;
  });
  return { status: record.orders.find((o) => o.orderId === orderId).status };
}

export async function publicCheckout(orderId) {
  const { key, order } = await locateOrder(orderId);
  const { amount, termDays, status, paymentSessionId } = order;
  if (status === 'pending') {
    const { schoolId, accountId, kind } = key;
    const school = await findSchoolAccess(schoolId);
    const student = kind === 'student';
    const user = checkFallback()
      ? FallbackDb.findById(student ? 'students' : 'users', accountId)
      : await (student ? Student : User)
          .findOne({ schoolId, _id: accountId })
          .select('schoolId role isActive status')
          .lean();
    if (
      !school?.accountBilling?.enabled ||
      isSchoolHeld(school) ||
      user?.schoolId !== schoolId ||
      user.isActive === false ||
      user.status === 'inactive' ||
      isExempt(user) ||
      (student && isStudentUnavailable(user))
    ) {
      throw academicError(
        'This account cannot accept a subscription payment. Return to your school portal.',
        409
      );
    }
    if (!paymentSessionId) {
      throw academicError(
        'Checkout is being prepared. Return to your school portal and retry.',
        409
      );
    }
  }
  return { mode: key.mode, amount, termDays, status, paymentSessionId };
}

export async function refreshSubscription(school, user) {
  if (school?.accountBilling?.enabled && !isExempt(user)) {
    const pending = pendingOrder(await readAccount(identity(user)));
    if (pending?.paymentSessionId) await verifySubscriptionOrder(pending.orderId);
  }
  return getSubscriptionAccess(school, user);
}

async function openOrder(key, data) {
  try {
    return await createCashfreeOrder(data);
  } catch (error) {
    // A timeout may occur after the provider created the order. Recover it by
    // the reserved ID before permitting a replacement or asking for a retry.
    const remote = await fetchCashfreeOrder(data.orderId).catch((failure) => {
      if (failure.providerStatus !== 404) throw error;
      return null;
    });
    if (
      remote?.order_id === data.orderId &&
      Number(remote.order_amount) === data.amount &&
      remote.order_currency === 'INR' &&
      remote.payment_session_id
    ) {
      return { orderId: remote.order_id, paymentSessionId: remote.payment_session_id };
    }
    if (!remote && [400, 422].includes(error.providerStatus)) {
      await changeAccount(key, (account) => {
        const pending = pendingOrder(account);
        if (pending?.orderId !== data.orderId || pending.paymentSessionId) return false;
        pending.status = 'failed';
      });
    }
    throw error;
  }
}

export async function startSubscription(school, user, input = {}) {
  const origin = checkoutOrigin();
  const key = identity(user);
  if (!getCashfreeConfig().ready) {
    throw academicError('Subscription checkout is unavailable. Contact your school.', 503);
  }
  const phone = String(input.phone || '').trim();
  const reserved = await changeAccount(key, (account) => {
    const summary = subscriptionSummary(school, user, account);
    if (!summary.canRenew) {
      throw academicError('This account does not need a subscription payment.', 409);
    }
    if (summary.amount !== input.amount || summary.termDays !== input.termDays) {
      throw academicError('The price or term changed. Refresh before paying.', 409);
    }
    if (summary.resumable) return false;
    if (!/^\d{10}$/.test(phone)) throw academicError('Enter a 10-digit mobile number.');
    if (summary.pending) return false;
    account.orders.push({
      orderId: randomUUID(),
      status: 'pending',
      createdAt: new Date(),
      amount: summary.amount,
      termDays: summary.termDays,
    });
  });
  const { orderId, amount, termDays, paymentSessionId } = pendingOrder(reserved);
  const checkoutUrl = origin + '/subscription-checkout#' + orderId;
  if (paymentSessionId) {
    const result = await verifySubscriptionOrder(orderId);
    return result.status === 'pending'
      ? { checkoutUrl }
      : { subscription: await getSubscriptionAccess(school, user) };
  }
  const result = await openOrder(key, {
    orderId,
    idempotencyKey: orderId,
    amount,
    customer: { id: key._id, phone, name: user.name, email: user.email },
    returnUrl: checkoutUrl,
    orderNote: 'RGES account access for ' + termDays + ' days',
  });
  if (result.orderId !== orderId || !result.paymentSessionId) {
    throw academicError('Unable to start checkout.', 502);
  }
  await changeAccount(key, (account) => {
    const order = pendingOrder(account);
    if (order?.orderId !== orderId || order.paymentSessionId) return false;
    order.paymentSessionId = result.paymentSessionId;
  });
  return { checkoutUrl };
}
