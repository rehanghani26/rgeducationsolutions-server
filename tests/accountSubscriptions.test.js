import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// Isolate fallback JSON persistence in memory so tests never mutate local workspace files.
const basename = fileURLToPath(new URL('../uploads/fallback_db.json', import.meta.url));
const originalFs = {
  existsSync: fs.existsSync,
  readFileSync: fs.readFileSync,
  writeFileSync: fs.writeFileSync,
  renameSync: fs.renameSync,
};
const memFiles = new Map();
const isFallbackTarget = (value) => typeof value === 'string' && value.startsWith(basename);
fs.existsSync = (file) =>
  isFallbackTarget(file) ? memFiles.has(file) : originalFs.existsSync(file);
fs.readFileSync = (file, ...args) =>
  isFallbackTarget(file) ? memFiles.get(file) : originalFs.readFileSync(file, ...args);
fs.writeFileSync = (file, value, ...args) =>
  isFallbackTarget(file)
    ? memFiles.set(file, value)
    : originalFs.writeFileSync(file, value, ...args);
fs.renameSync = (file, target) => {
  if (!isFallbackTarget(target)) return originalFs.renameSync(file, target);
  memFiles.set(target, memFiles.get(file));
  memFiles.delete(file);
};

import { createHmac, randomUUID } from 'node:crypto';
import express from 'express';

Object.assign(process.env, {
  USE_FALLBACK_DB: 'true',
  JWT_SECRET: randomUUID(),
  JWT_REFRESH_SECRET: randomUUID(),
  ADMIN_UI_URL: 'http://localhost:5100',
  PAYMENT_GATEWAY_ENABLED: 'true',
  PAYMENT_GATEWAY_MODE: 'sandbox',
  CASHFREE_APP_ID: 'testing',
  CASHFREE_SECRET_KEY: randomUUID(),
  CASHFREE_BASE_URL: '',
});
const { FallbackDb: db } = await import('../services/dbFallback.js');
const { generateTokens } = await import('../middleware/auth.js');
const { default: tenant } = await import('../middleware/tenant.js');
const { default: subscriptions } = await import('../routes/subscriptionRoutes.js');
const { subscriptionWebhook } = await import('../controllers/subscriptionController.js');
const { default: roles } = await import('../routes/roleAccessRoutes.js');
const { default: admin } = await import('../routes/adminRoutes.js');
const { default: finance } = await import('../routes/financeRoutes.js');
const { default: PlatformAdmin } = await import('../models/RGESAdmin.js');

const app = express();
app.use(
  express.json({
    verify: (req, res, buf) => {
      req.rawBody = buf.toString();
    },
  })
);
app.use('/api/v1/admin', admin);
app.post('/api/v1/subscriptions/webhook/cashfree', subscriptionWebhook);
app.use('/api/v1', tenant);
app.use('/api/v1/role-access', roles);
app.use('/api/v1/subscriptions', subscriptions);
app.use('/api/v1/finance', finance);
const server = await new Promise((resolve) => {
  const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
});
const base = 'http://127.0.0.1:' + server.address().port + '/api/v1/';
const nativeFetch = global.fetch;
const originalFindOne = PlatformAdmin.findOne;
let operator = { _id: '6a46e48a72967d5432c14122', role: 'admin-operator' };
PlatformAdmin.findOne = () => ({ select: () => ({ lean: () => operator }) });
const orders = new Map();
let failure;
global.fetch = async (url, config) => {
  assert.ok(url.startsWith('https://sandbox.cashfree.com/pg/orders'));
  if (config.method === 'POST') {
    const body = JSON.parse(config.body);
    assert.equal(config.headers['x-idempotency-key'], body.order_id);
    if (failure === 'rejected') return Response.json({}, { status: 422 });
    orders.set(body.order_id, {
      ...body,
      order_status: 'ACTIVE',
      payments: [],
      payment_session_id: 'secret-session',
    });
    if (failure === 'timeout') throw new Error('Response lost');
    return Response.json({ order_id: body.order_id, payment_session_id: 'secret-session' });
  }
  const [, id, payments] = url.split('/orders')[1].split('/');
  if (!orders.has(id)) return Response.json({}, { status: 404 });
  return Response.json(payments ? orders.get(id).payments : orders.get(id));
};

async function request(path, token, expected, body, headers = {}, method = body ? 'POST' : 'GET') {
  const res = await nativeFetch(base + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token && { Authorization: 'Bearer ' + token }),
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  assert.equal(res.status, expected, path + ' ' + json.message);
  return json.data || json;
}
const token = (account) => generateTokens(account).accessToken;
const schoolId = 'SUB01';
const policyPath = 'admin/schools/' + schoolId + '/subscriptions';
const my = 'role-access/my';
const plan = {
  enabled: true,
  revision: 0,
  userAmount: 99,
  studentAmount: 50.25,
  termDays: 30,
  reminderDays: 5,
};
const quote = { amount: plan.studentAmount, termDays: 30, phone: '9876543210' };

try {
  db.create('schools', { _id: schoolId, schoolId, schoolName: 'Test School', status: 'active' });
  db.create('schools', { _id: 'OTHER', schoolId: 'OTHER', status: 'active' });
  const student = token(
    db.create('students', { name: 'Student', role: 'student', schoolId, admissionNumber: 'S1' })
  );
  const staff = token(db.create('users', { name: 'Staff', role: 'school-admin', schoolId }));
  const exempt = token(db.create('users', { name: 'Exempt', role: 'super-admin', schoolId }));
  const other = token(db.create('users', { schoolId: 'OTHER', role: 'school-admin' }));
  const platform = token(operator);
  await request(my, staff, 200);
  await request(policyPath, staff, 401);
  operator.role = 'viewer';
  await request(policyPath, platform, 403, plan, {}, 'PUT');
  operator.role = 'admin-operator';
  await request(policyPath, platform, 400, { ...plan, studentAmount: -1 }, {}, 'PUT');
  await request(policyPath, platform, 200, plan, {}, 'PUT');
  await request(policyPath, platform, 409, plan, {}, 'PUT');
  await request(my, other, 200);
  await request(my, student, 403, undefined, { 'x-school-id': 'OTHER' });
  assert.equal((await request(my, exempt, 200)).subscription.status, 'exempt');
  assert.equal((await request(my, staff, 402)).subscription.amount, 99);
  assert.equal((await request(my, student, 402)).subscription.amount, 50.25);
  await request('finance/dashboard', staff, 402);
  await request('subscriptions/order', exempt, 409, quote);
  await request('subscriptions/order', student, 409, { ...quote, amount: 1 });
  const order = () => request('subscriptions/order', student, 200, quote);
  const start = await order();
  assert.equal((await order()).checkoutUrl, start.checkoutUrl);
  const orderId = new URL(start.checkoutUrl).hash.slice(1);
  const checkout = await request('subscriptions/checkout', null, 200, { orderId });
  assert.equal(checkout.paymentSessionId, 'secret-session');
  assert.equal(checkout.accountId, undefined);
  const remote = orders.get(orderId);
  await request('subscriptions/webhook/cashfree', null, 401, { data: {} });
  assert.equal(
    (await request('subscriptions/verify', null, 200, { orderId, status: 'paid' })).status,
    'pending'
  );
  remote.order_status = 'PAID';
  remote.order_amount = 1;
  await request('subscriptions/verify', null, 409, { orderId });
  remote.order_amount = quote.amount;
  await request('subscriptions/verify', null, 503, { orderId });
  await request(my, student, 402);
  remote.payments.push({
    order_id: orderId,
    payment_status: 'SUCCESS',
    cf_payment_id: 'verified',
    payment_amount: quote.amount,
    payment_currency: 'INR',
  });
  const body = { data: { order: { order_id: orderId } } };
  const timestamp = String(Date.now());
  const signature = createHmac('sha256', process.env.CASHFREE_SECRET_KEY)
    .update(timestamp + JSON.stringify(body))
    .digest('base64');
  const webhook = () =>
    request('subscriptions/webhook/cashfree', null, 200, body, {
      'x-webhook-timestamp': timestamp,
      'x-webhook-signature': signature,
    });
  await Promise.all([
    webhook(),
    webhook(),
    request('subscriptions/verify', null, 200, { orderId }),
  ]);
  const active = (await request(my, student, 200)).subscription;
  assert.equal(active.history.length, 1);
  assert.equal(active.daysLeft, 30);
  assert.equal(active.history[0].paymentSessionId, undefined);
  await request('subscriptions/order', student, 409, quote);
  await request(my, staff, 402);
  process.env.PAYMENT_GATEWAY_MODE = 'production';
  await request(my, student, 402);
  process.env.PAYMENT_GATEWAY_MODE = 'sandbox';
  const list = await request(policyPath, platform, 200);
  await request('admin/subscriptions', staff, 401);
  const platformList = await request('admin/subscriptions', platform, 200);
  assert.ok(platformList.users.some((row) => row.schoolId === 'OTHER'));
  assert.equal(platformList.students[0].status, 'paid');
  assert.equal(platformList.students[0].history, undefined);
  assert.equal(list.users.length, 2);
  assert.equal(list.students.length, 1);
  assert.equal(list.students[0].status, 'paid');
  assert.equal(list.summary.paidOrdersCount, 1);
  assert.equal(list.summary.revenueCollected, plan.studentAmount);
  assert.equal(list.schools[0].stats.paid, 1);
  assert.equal(list.schools[0].plan.enabled, true);
  assert.equal(platformList.summary.billingEnabledSchools, 1);
  assert.equal(platformList.summary.revenueCollected, plan.studentAmount);
  const end = Date.now() + 86400000;
  db.find('accountSubscriptions')[0].expiresAt = new Date(end);
  assert.equal((await request(my, student, 200)).subscription.status, 'expiring');
  const expiredId = new URL((await order()).checkoutUrl).hash.slice(1);
  orders.get(expiredId).order_status = 'EXPIRED';
  assert.equal((await request('subscriptions/check', student, 200, {})).pending, false);
  const renewalId = new URL((await order()).checkoutUrl).hash.slice(1);
  assert.notEqual(renewalId, expiredId);
  orders.get(renewalId).order_status = 'PAID';
  orders.get(renewalId).payments = [
    { ...remote.payments[0], order_id: renewalId, cf_payment_id: 'renewal' },
  ];
  const renewed = await request('subscriptions/check', student, 200, {});
  assert.equal(Date.parse(renewed.expiresAt), end + 30 * 86400000);
  db.find('accountSubscriptions')[0].expiresAt = new Date(Date.now() - 1000);
  assert.equal((await request(my, student, 402)).subscription.status, 'expired');
  const userQuote = { ...quote, amount: plan.userAmount };
  failure = 'rejected';
  await request('subscriptions/order', staff, 400, userQuote);
  assert.equal((await request(my, staff, 402)).subscription.pending, false);
  failure = 'timeout';
  const recovered = await request('subscriptions/order', staff, 200, userQuote);
  const recoveredId = new URL(recovered.checkoutUrl).hash.slice(1);
  await request('subscriptions/checkout', null, 200, { orderId: recoveredId });
  assert.equal((await request(my, staff, 402)).subscription.resumable, true);
  await request(policyPath, platform, 200, { ...plan, revision: 1, enabled: false }, {}, 'PUT');
  await request('subscriptions/checkout', null, 409, { orderId: recoveredId });
  await request(my, student, 200);
} finally {
  Object.assign(fs, originalFs);
  global.fetch = nativeFetch;
  PlatformAdmin.findOne = originalFindOne;
  await new Promise((resolve) => server.close(resolve));
}
