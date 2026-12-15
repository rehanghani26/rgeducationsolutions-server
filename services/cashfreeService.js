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
  const defaultBaseUrl = mode === 'production'
    ? 'https://api.cashfree.com/pg'
    : 'https://sandbox.cashfree.com/pg';
  const baseUrl = String(process.env.CASHFREE_BASE_URL || defaultBaseUrl).trim().replace(/\/+$/, '');
  const apiVersion = String(process.env.CASHFREE_API_VERSION || '2025-01-01').trim();
  const webhookUrl = String(process.env.CASHFREE_WEBHOOK_URL || '').trim();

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

async function cashfreeRequest(cfg, path, { method = 'GET', body } = {}) {
  const response = await fetch(`${cfg.baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-client-id': cfg.appId,
      'x-client-secret': cfg.secretKey,
      'x-api-version': cfg.apiVersion,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errMsg =
      payload?.message ||
      payload?.error_description ||
      `Cashfree API rejected the request (HTTP ${response.status}).`;
    throw academicError(errMsg, response.status >= 400 && response.status < 500 ? 400 : 502);
  }
  return payload;
}

export async function createCashfreeOrder({
  orderId,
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
      customer_id: String(customer.id || 'student').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48),
      customer_name: String(customer.name || 'Student').slice(0, 100),
      customer_email:
        customer.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)
          ? customer.email
          : 'fees@rgeducationsolutions.in',
      customer_phone: normalizeGatewayPhone(customer.phone, cfg.mode),
    },
    ...(Object.keys(orderMeta).length ? { order_meta: orderMeta } : {}),
    ...(orderNote ? { order_note: String(orderNote).slice(0, 240) } : {}),
    ...(tags && Object.keys(tags).length ? { order_tags: tags } : {}),
  };

  const data = await cashfreeRequest(cfg, '/orders', { method: 'POST', body: payload });
  return {
    cfg,
    orderId: data.order_id || orderId,
    cfOrderId: data.cf_order_id ? String(data.cf_order_id) : '',
    paymentSessionId: data.payment_session_id || '',
    orderStatus: data.order_status || 'ACTIVE',
    raw: data,
  };
}

export async function fetchCashfreeOrderVerification(orderId) {
  const cfg = assertGatewayReady();
  const encoded = encodeURIComponent(String(orderId));
  const [order, payments] = await Promise.all([
    cashfreeRequest(cfg, `/orders/${encoded}`),
    cashfreeRequest(cfg, `/orders/${encoded}/payments`).catch(() => []),
  ]);
  const list = Array.isArray(payments) ? payments : [];
  const successfulPayment =
    list.find((p) => String(p.payment_status || '').toUpperCase() === 'SUCCESS') || null;
  const latestPayment = list[0] || null;

  return {
    cfg,
    order,
    payments: list,
    successfulPayment,
    latestPayment,
    orderStatus: String(order?.order_status || '').toUpperCase(),
    isPaid:
      String(order?.order_status || '').toUpperCase() === 'PAID' ||
      Boolean(successfulPayment),
  };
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
