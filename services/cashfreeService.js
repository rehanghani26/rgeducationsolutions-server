import crypto from 'crypto';
import { academicError } from '../utils/academicScope.js';

const PLACEHOLDER_REGEX = /^YOUR_|^CHANGE_ME|^REPLACE_/i;

export function getCashfreeConfig() {
  const enabled = String(process.env.PAYMENT_GATEWAY_ENABLED || '').toLowerCase() === 'true';
  const provider = String(process.env.PAYMENT_GATEWAY_PROVIDER || 'cashfree').toLowerCase().trim();
  const mode = String(process.env.PAYMENT_GATEWAY_MODE || 'sandbox').toLowerCase() === 'production'
    ? 'production'
    : 'sandbox';
  const appId = String(process.env.CASHFREE_APP_ID || '').trim();
  const secretKey = String(process.env.CASHFREE_SECRET_KEY || '').trim();
  const baseUrl = mode === 'production'
    ? 'https://api.cashfree.com/pg'
    : 'https://sandbox.cashfree.com/pg';
  const apiVersion = String(process.env.CASHFREE_API_VERSION || '2025-01-01').trim();
  const webhookUrl = String(process.env.CASHFREE_WEBHOOK_URL || '').trim()
    .replace('/finance/gateway/webhook/cashfree', '/subscriptions/webhook/cashfree');

  const hasCredentials =
    Boolean(appId) &&
    Boolean(secretKey) &&
    !PLACEHOLDER_REGEX.test(appId) &&
    !PLACEHOLDER_REGEX.test(secretKey);

  return {
    enabled,
    provider,
    mode,
    appId,
    secretKey,
    baseUrl,
    apiVersion,
    webhookUrl,
    hasCredentials,
    ready: enabled && provider === 'cashfree' && hasCredentials,
  };
}

export function getPublicGatewayStatus() {
  const cfg = getCashfreeConfig();
  let message = 'Cashfree online payments are ready.';
  if (!cfg.enabled) {
    message = 'Online payment gateway is disabled (PAYMENT_GATEWAY_ENABLED=false).';
  } else if (cfg.provider !== 'cashfree') {
    message = `Configured gateway provider "${cfg.provider}" is unsupported; switch to cashfree.`;
  } else if (!cfg.hasCredentials) {
    message =
      'Cashfree credentials are not set yet. Update CASHFREE_APP_ID and CASHFREE_SECRET_KEY in server/.env to launch Cashfree Checkout.';
  }

  return {
    enabled: cfg.enabled,
    provider: cfg.provider,
    mode: cfg.mode,
    apiVersion: cfg.apiVersion,
    configured: cfg.ready,
    message,
  };
}

function assertGatewayReady() {
  const cfg = getCashfreeConfig();
  if (!cfg.enabled) {
    throw academicError('Online payment gateway is currently disabled.', 503);
  }
  if (cfg.provider !== 'cashfree') {
    throw academicError(`Payment gateway provider "${cfg.provider}" is not supported.`, 503);
  }
  if (!cfg.hasCredentials) {
    throw academicError(
      'Cashfree API credentials (CASHFREE_APP_ID / CASHFREE_SECRET_KEY) are missing or still placeholders in server/.env.',
      503
    );
  }
  return cfg;
}

export function normalizeGatewayPhone(rawPhone, mode = 'sandbox') {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (digits.length >= 10) return digits.slice(-10);
  if (mode === 'sandbox') return '9999999999';
  throw academicError('A valid 10-digit mobile number is required for online payment checkout.');
}

async function cashfreeRequest(cfg, path, { method = 'GET', body, idempotencyKey } = {}) {
  const response = await fetch(`${cfg.baseUrl}${path}`, {
    method,
    signal: AbortSignal.timeout(15000),
    headers: {
      'Content-Type': 'application/json',
      'x-client-id': cfg.appId,
      'x-client-secret': cfg.secretKey,
      'x-api-version': cfg.apiVersion,
      ...(idempotencyKey && { 'x-idempotency-key': idempotencyKey }),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  if (!response.ok) {
    const rejected = [400, 422].includes(response.status);
    const message = rejected ? 'Checkout was rejected. Check the payment details or contact your school.'
      : 'Unable to reach the payment provider. Please check the status again shortly.';
    throw Object.assign(academicError(message, rejected ? 400 : 502), { providerStatus: response.status });
  }
  return response.json();
}

export function fetchCashfreeOrder(orderId) {
  return cashfreeRequest(assertGatewayReady(), '/orders/' + encodeURIComponent(orderId));
}

export async function createCashfreeOrder({
  orderId,
  idempotencyKey,
  amount,
  currency = 'INR',
  customer = {},
  returnUrl = '',
  notifyUrl = '',
  orderNote = '',
  tags = {},
}) {
  const cfg = assertGatewayReady();
  const orderAmount = Math.round(Number(amount || 0) * 100) / 100;
  if (!Number.isFinite(orderAmount) || orderAmount < 1) {
    throw academicError('Online payment amount must be at least ₹1.');
  }

  const orderMeta = {};
  if (returnUrl) orderMeta.return_url = returnUrl;
  const resolvedNotifyUrl = notifyUrl || cfg.webhookUrl;
  if (resolvedNotifyUrl && resolvedNotifyUrl.startsWith('https://')) {
    orderMeta.notify_url = resolvedNotifyUrl;
  }

  const payload = {
    order_id: orderId,
    order_amount: orderAmount,
    order_currency: String(currency || 'INR').toUpperCase(),
    customer_details: {
      customer_id: String(customer.id).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48),
      customer_name: String(customer.name || 'RGES user').slice(0, 100),
      ...(customer.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email) && { customer_email: customer.email }),
      customer_phone: normalizeGatewayPhone(customer.phone, cfg.mode),
    },
    ...(Object.keys(orderMeta).length ? { order_meta: orderMeta } : {}),
    ...(orderNote ? { order_note: String(orderNote).slice(0, 240) } : {}),
    ...(tags && Object.keys(tags).length ? { order_tags: tags } : {}),
  };

  const data = await cashfreeRequest(cfg, '/orders', { method: 'POST', body: payload, idempotencyKey });
  return {
    orderId: data.order_id || orderId,
    paymentSessionId: data.payment_session_id || '',
  };
}

export async function fetchCashfreeOrderVerification(orderId) {
  const cfg = assertGatewayReady();
  const encoded = encodeURIComponent(String(orderId));
  const order = await fetchCashfreeOrder(orderId);
  const orderStatus = String(order.order_status || '').toUpperCase();
  if (orderStatus !== 'PAID') return { order, orderStatus };
  const payments = await cashfreeRequest(cfg, `/orders/${encoded}/payments`);
  const list = Array.isArray(payments) ? payments : [];
  const successfulPayment =
    list.find((p) => String(p.payment_status || '').toUpperCase() === 'SUCCESS') || null;
  return { order, orderStatus, successfulPayment };
}

export function verifyCashfreeWebhookSignature({ rawBody, timestamp, signature }) {
  const cfg = getCashfreeConfig();
  if (!cfg.hasCredentials || !rawBody || !timestamp || !signature) {
    return false;
  }
  const signedPayload = `${String(timestamp)}${String(rawBody)}`;
  const expected = crypto
    .createHmac('sha256', cfg.secretKey)
    .update(signedPayload, 'utf8')
    .digest('base64');

  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(String(signature).trim(), 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}
