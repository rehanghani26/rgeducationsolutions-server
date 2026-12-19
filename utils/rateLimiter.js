// In-memory sliding-window rate limiter utility for authentication and OTP endpoints.

const buckets = new Map();
const MAX_KEYS_PER_BUCKET = 10_000;

function getBucket(name) {
  if (!buckets.has(name)) {
    buckets.set(name, new Map());
  }
  return buckets.get(name);
}

// Removes expired timestamps and bounds memory growth.
function pruneBucket(bucket, now, windowMs) {
  for (const [key, timestamps] of bucket.entries()) {
    const active = timestamps.filter((ts) => now - ts < windowMs);
    if (active.length === 0) {
      bucket.delete(key);
    } else if (active.length !== timestamps.length) {
      bucket.set(key, active);
    }
  }
  if (bucket.size > MAX_KEYS_PER_BUCKET) {
    const excess = bucket.size - MAX_KEYS_PER_BUCKET;
    let removed = 0;
    for (const key of bucket.keys()) {
      bucket.delete(key);
      removed += 1;
      if (removed >= excess) break;
    }
  }
}

const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const bucket of buckets.values()) {
    pruneBucket(bucket, now, 60 * 60 * 1000);
  }
}, 5 * 60 * 1000);
if (typeof cleanupTimer.unref === 'function') {
  cleanupTimer.unref();
}

export function extractClientIp(req) {
  const forwarded = req.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return String(req.ip || req.socket?.remoteAddress || 'unknown').trim();
}

export function checkRateLimit(bucketName, key, maxRequests, windowMs) {
  const cleanKey = String(key || '').trim();
  if (!cleanKey) {
    return { allowed: true, remaining: maxRequests, retryAfterSeconds: 0 };
  }

  const now = Date.now();
  const bucket = getBucket(bucketName);
  const existing = bucket.get(cleanKey) || [];
  const active = existing.filter((ts) => now - ts < windowMs);

  if (active.length >= maxRequests) {
    const oldest = active[0];
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    bucket.set(cleanKey, active);
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds,
    };
  }

  active.push(now);
  bucket.set(cleanKey, active);
  return {
    allowed: true,
    remaining: Math.max(0, maxRequests - active.length),
    retryAfterSeconds: 0,
  };
}

export function resetRateLimitBucket(bucketName) {
  if (bucketName) {
    buckets.delete(bucketName);
  } else {
    buckets.clear();
  }
}

export function createRateLimitMiddleware({
  name,
  windowMs = 15 * 60 * 1000,
  max = 20,
  keyGenerator = (req) => extractClientIp(req),
  message = 'Too many requests. Please wait a few minutes before trying again.',
}) {
  return (req, res, next) => {
    const key = keyGenerator(req);
    const result = checkRateLimit(name, key, max, windowMs);
    if (result.allowed) {
      return next();
    }
    res.set('Retry-After', String(result.retryAfterSeconds));
    return res.status(429).json({
      success: false,
      retryAfterSeconds: result.retryAfterSeconds,
      message,
    });
  };
}
