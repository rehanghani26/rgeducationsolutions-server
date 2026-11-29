import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { fileURLToPath } from 'url';
import { checkFallback } from '../config/db.js';

/**
 * @file webPushService.js
 * @description Zero-dependency RFC 8292 (VAPID) + RFC 8291 (aes128gcm) Web Push sender.
 * Persists auto-generated VAPID keys in MongoDB (and local JSON fallback) so browser
 * subscriptions on production deployments (e.g. Render) survive restarts and redeploys.
 */

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const VAPID_STORE_PATH = path.join(__dirname, '..', 'uploads', 'vapid_keys.json');

const PlatformPushKeySchema = new mongoose.Schema(
  {
    keyId: { type: String, unique: true, default: 'default' },
    publicKey: { type: String, required: true },
    privateKey: { type: String, required: true },
    subject: { type: String, required: true },
  },
  { timestamps: true, collection: 'platformpushkeys' }
);

const PlatformPushKey =
  mongoose.models.PlatformPushKey ||
  mongoose.model('PlatformPushKey', PlatformPushKeySchema);

let cachedKeys = null;
let pendingResolution = null;

const toBase64Url = (buf) =>
  Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

const fromBase64Url = (str) => {
  const clean = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (clean.length % 4)) % 4;
  return Buffer.from(`${clean}${'='.repeat(padLen)}`, 'base64');
};

const pad32 = (buf) => {
  if (buf.length === 32) return buf;
  if (buf.length > 32) return buf.subarray(buf.length - 32);
  return Buffer.concat([Buffer.alloc(32 - buf.length), buf]);
};

function buildPrivateKeyObject(publicKeyBase64Url, privateKeyRaw) {
  if (String(privateKeyRaw).includes('-----BEGIN')) {
    return crypto.createPrivateKey(privateKeyRaw);
  }
  const pubBuf = fromBase64Url(publicKeyBase64Url);
  if (pubBuf.length !== 65 || pubBuf[0] !== 0x04) {
    throw new Error('Invalid VAPID public key format (expected 65-byte uncompressed P-256 point).');
  }
  const x = toBase64Url(pubBuf.subarray(1, 33));
  const y = toBase64Url(pubBuf.subarray(33, 65));
  const d = toBase64Url(fromBase64Url(privateKeyRaw));
  return crypto.createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', x, y, d },
    format: 'jwk',
  });
}

function getDefaultSubject() {
  return (
    (process.env.VAPID_SUBJECT || '').trim() ||
    (process.env.EMAIL_FROM?.match(/<([^>]+)>/)?.[1]
      ? `mailto:${process.env.EMAIL_FROM.match(/<([^>]+)>/)[1]}`
      : 'mailto:admin@rgeducationsolutions.in')
  );
}

async function resolveVapidKeys() {
  if (cachedKeys) return cachedKeys;
  if (pendingResolution) return pendingResolution;

  pendingResolution = (async () => {
    const envPub = (process.env.VAPID_PUBLIC_KEY || '').trim();
    const envPriv = (process.env.VAPID_PRIVATE_KEY || '').trim();
    const envSub = getDefaultSubject();

    // 1. Explicit environment variables
    if (envPub && envPriv) {
      cachedKeys = {
        publicKey: envPub,
        privateKey: envPriv,
        subject: envSub,
        privateKeyObj: buildPrivateKeyObject(envPub, envPriv),
        source: 'env',
      };
      return cachedKeys;
    }

    // 2. MongoDB persistent storage (survives ephemeral server restarts like Render)
    if (!checkFallback() && mongoose.connection.readyState === 1) {
      try {
        const stored = await PlatformPushKey.findOne({ keyId: 'default' }).lean();
        if (stored?.publicKey && stored?.privateKey) {
          cachedKeys = {
            publicKey: stored.publicKey,
            privateKey: stored.privateKey,
            subject: stored.subject || envSub,
            privateKeyObj: buildPrivateKeyObject(stored.publicKey, stored.privateKey),
            source: 'database',
          };
          return cachedKeys;
        }
      } catch (err) {
        console.warn('Unable to read VAPID keys from MongoDB:', err.message);
      }
    }

    // 3. Local JSON fallback file
    let localKeys = null;
    try {
      if (fs.existsSync(VAPID_STORE_PATH)) {
        const saved = JSON.parse(fs.readFileSync(VAPID_STORE_PATH, 'utf8'));
        if (saved?.publicKey && saved?.privateKey) {
          localKeys = saved;
        }
      }
    } catch (err) {
      console.warn('Unable to read local VAPID keys:', err.message);
    }

    let pubStr = localKeys?.publicKey;
    let privStr = localKeys?.privateKey;
    let subStr = localKeys?.subject || envSub;
    let privateKeyObj = null;

    if (!pubStr || !privStr) {
      const { privateKey } = crypto.generateKeyPairSync('ec', {
        namedCurve: 'prime256v1',
      });
      const jwk = privateKey.export({ format: 'jwk' });
      const pubUncompressed = Buffer.concat([
        Buffer.from([0x04]),
        pad32(fromBase64Url(jwk.x)),
        pad32(fromBase64Url(jwk.y)),
      ]);
      pubStr = toBase64Url(pubUncompressed);
      privStr = jwk.d;
      privateKeyObj = privateKey;
    } else {
      privateKeyObj = buildPrivateKeyObject(pubStr, privStr);
    }

    // Persist to MongoDB if connected
    let source = 'generated';
    if (!checkFallback() && mongoose.connection.readyState === 1) {
      try {
        const doc = await PlatformPushKey.findOneAndUpdate(
          { keyId: 'default' },
          {
            $setOnInsert: {
              keyId: 'default',
              publicKey: pubStr,
              privateKey: privStr,
              subject: subStr,
            },
          },
          { new: true, upsert: true }
        ).lean();
        if (doc?.publicKey && doc?.privateKey) {
          pubStr = doc.publicKey;
          privStr = doc.privateKey;
          subStr = doc.subject || subStr;
          privateKeyObj = buildPrivateKeyObject(pubStr, privStr);
          source = 'database';
        }
      } catch (err) {
        console.warn('Could not persist VAPID keys to MongoDB:', err.message);
      }
    }

    // Also mirror to local file for fallback mode
    try {
      const dir = path.dirname(VAPID_STORE_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        VAPID_STORE_PATH,
        JSON.stringify({ publicKey: pubStr, privateKey: privStr, subject: subStr }, null, 2),
        'utf8'
      );
    } catch (err) {
      console.warn('Could not persist local VAPID keys:', err.message);
    }

    cachedKeys = {
      publicKey: pubStr,
      privateKey: privStr,
      subject: subStr,
      privateKeyObj,
      source,
    };
    return cachedKeys;
  })().finally(() => {
    pendingResolution = null;
  });

  return pendingResolution;
}

export async function getVapidPublicKey() {
  const keys = await resolveVapidKeys();
  return keys.publicKey;
}

export async function getWebPushStatus() {
  const keys = await resolveVapidKeys();
  return {
    ready: Boolean(keys?.publicKey && keys?.privateKeyObj),
    publicKey: keys?.publicKey || '',
    source: keys?.source || 'database',
  };
}

function signVapidJwt(endpointUrl, keys) {
  const parsed = new URL(endpointUrl);
  const audience = parsed.origin;
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;

  const header = toBase64Url(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = toBase64Url(
    Buffer.from(JSON.stringify({ aud: audience, exp, sub: keys.subject }))
  );
  const unsigned = `${header}.${payload}`;
  const sig = crypto.sign('sha256', Buffer.from(unsigned, 'utf8'), {
    key: keys.privateKeyObj,
    dsaEncoding: 'ieee-p1363',
  });
  return `${unsigned}.${toBase64Url(sig)}`;
}

function encryptAes128GcmPayload(subscription, payloadString) {
  const uaPublic = fromBase64Url(subscription?.keys?.p256dh);
  const authSecret = fromBase64Url(subscription?.keys?.auth);

  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error('Invalid Web Push p256dh key.');
  }
  if (authSecret.length !== 16) {
    throw new Error('Invalid Web Push auth secret.');
  }

  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const sharedSecret = ecdh.computeSecret(uaPublic);

  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'),
    uaPublic,
    asPublic,
  ]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32));

  const salt = crypto.randomBytes(16);
  const cek = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16)
  );
  const nonce = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12)
  );

  // RFC 8188 single-record padding delimiter (0x02 = final record)
  const plaintext = Buffer.concat([Buffer.from(payloadString, 'utf8'), Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(4096, 0);
  const keyIdLen = Buffer.from([asPublic.length]);

  return Buffer.concat([salt, recordSize, keyIdLen, asPublic, encrypted]);
}

/**
 * Send a Browser Push Notification using VAPID + aes128gcm encryption.
 */
export async function sendWebPush(subscription, payloadObj) {
  if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
    return { success: false, expired: true, error: 'Malformed Web Push subscription.' };
  }

  try {
    const keys = await resolveVapidKeys();
    const jwt = signVapidJwt(subscription.endpoint, keys);
    const payloadString =
      typeof payloadObj === 'string' ? payloadObj : JSON.stringify(payloadObj);
    const body = encryptAes128GcmPayload(subscription, payloadString);

    const response = await fetch(subscription.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `vapid t=${jwt}, k=${keys.publicKey}`,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: '86400',
        Urgency: 'normal',
      },
      body,
    });

    if (response.status === 201 || response.status === 200 || response.status === 202) {
      return { success: true, status: response.status };
    }

    const expired = response.status === 404 || response.status === 410;
    const text = await response.text().catch(() => '');
    return {
      success: false,
      expired,
      status: response.status,
      error: text || `Web Push failed with HTTP ${response.status}`,
    };
  } catch (err) {
    return { success: false, expired: false, error: err.message };
  }
}
