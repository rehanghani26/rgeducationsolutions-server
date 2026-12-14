/**
 * @file sseHub.js
 * @description Tenant- and user-isolated Server-Sent Events (SSE) hub for real-time in-app notifications.
 */

const connections = new Map();

const connectionKey = (schoolId, userId) =>
  `${String(schoolId || 'GLOBAL').trim().toUpperCase()}::${String(userId || '').trim()}`;

const normalizeRole = (role) =>
  String(role || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-')
    .replace(/^superadmin$/, 'super-admin');

const writeSseEvent = (res, event, data) => {
  try {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  } catch {
    // Socket closed; cleanup happens on 'close'
  }
};

/**
 * Registers an authenticated Express response stream for SSE notifications.
 */
export function registerSseClient(req, res, { schoolId, userId, userIds = [], role }) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const allUserIds = Array.from(
    new Set([userId, ...(Array.isArray(userIds) ? userIds : [])].map((v) => String(v || '').trim()).filter(Boolean))
  );
  const primaryId = allUserIds[0] || String(userId || '').trim();
  const key = connectionKey(schoolId, primaryId);
  if (!connections.has(key)) {
    connections.set(key, new Set());
  }

  const entry = {
    res,
    schoolId: String(schoolId || 'GLOBAL').trim().toUpperCase(),
    userId: primaryId,
    userIds: allUserIds,
    role: normalizeRole(role),
  };
  connections.get(key).add(entry);

  writeSseEvent(res, 'connected', {
    connectedAt: new Date().toISOString(),
    userId: entry.userId,
  });

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(heartbeat);
    }
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    const set = connections.get(key);
    if (set) {
      set.delete(entry);
      if (set.size === 0) connections.delete(key);
    }
  });
}

/**
 * Emits an SSE event to specific user IDs or matching roles within a tenant.
 */
export function emitSseNotification(
  schoolId,
  { userIds = [], roles = [], broadcast = false },
  eventName,
  payload
) {
  const cleanSchool = String(schoolId || 'GLOBAL').trim().toUpperCase();
  const targetIds = new Set((userIds || []).map((id) => String(id).trim()).filter(Boolean));
  const targetRoles = new Set((roles || []).map(normalizeRole).filter(Boolean));

  for (const set of connections.values()) {
    for (const client of set) {
      if (client.schoolId !== cleanSchool) continue;
      const clientIds = client.userIds?.length ? client.userIds : [client.userId];
      const matchesUser = clientIds.some((cid) => targetIds.has(cid));
      const matchesRole = targetRoles.has('all') || targetRoles.has(client.role);
      if (broadcast || matchesUser || matchesRole) {
        writeSseEvent(client.res, eventName, payload);
      }
    }
  }
}

export function getActiveSseConnectionsCount(schoolId) {
  const cleanSchool = String(schoolId || '').trim().toUpperCase();
  let count = 0;
  for (const set of connections.values()) {
    for (const client of set) {
      if (!cleanSchool || client.schoolId === cleanSchool) count += 1;
    }
  }
  return count;
}

export function closeSchoolSseConnections(schoolIds = []) {
  const targets = new Set((schoolIds || []).map((id) => String(id || '').trim().toUpperCase()).filter(Boolean));
  if (!targets.size) return 0;
  let closed = 0;
  for (const [key, set] of connections.entries()) {
    for (const client of [...set]) {
      if (!targets.has(client.schoolId)) continue;
      writeSseEvent(client.res, 'school-deleted', { schoolId: client.schoolId });
      try {
        client.res.end();
      } catch {
        // Socket already closed
      }
      set.delete(client);
      closed += 1;
    }
    if (set.size === 0) connections.delete(key);
  }
  return closed;
}
