const DEFAULT_SESSION_ID = "default";
const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

function normalizeSessionId(raw) {
  if (raw == null) return null;
  if (typeof raw !== "string") {
    throw Object.assign(Error("Invalid sessionId."), { status: 400 });
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!SESSION_ID_RE.test(trimmed)) {
    throw Object.assign(
      Error(
        "Invalid sessionId. Use 1-64 characters from letters, digits, '.', '_', or '-'.",
      ),
      { status: 400 },
    );
  }
  return trimmed;
}

function createSessionManager({
  defaultFrameRing,
  defaultControlLeases,
  createFrameRing,
  createControlLeaseStore,
  maxSessions = 16,
  frameCapacity = 8,
  leaseCapacity = 8,
  leaseTtlMs = 15000,
  now = () => Date.now(),
} = {}) {
  const limit =
    Number.isInteger(maxSessions) && maxSessions > 0 ? maxSessions : 16;
  const sessions = new Map();

  if (defaultFrameRing && defaultControlLeases) {
    sessions.set(DEFAULT_SESSION_ID, {
      id: DEFAULT_SESSION_ID,
      frameRing: defaultFrameRing,
      controlLeases: defaultControlLeases,
      lastUsedAt: now(),
      isDefault: true,
    });
  }

  function evictIfNeeded() {
    while (sessions.size > limit) {
      let oldestId = null;
      let oldestAt = Infinity;
      for (const [id, entry] of sessions) {
        if (entry.isDefault) continue;
        if (entry.lastUsedAt < oldestAt) {
          oldestAt = entry.lastUsedAt;
          oldestId = id;
        }
      }
      if (oldestId === null) break;
      const victim = sessions.get(oldestId);
      victim?.frameRing?.clear?.();
      victim?.controlLeases?.clear?.();
      sessions.delete(oldestId);
    }
  }

  function get(rawSessionId) {
    const id = normalizeSessionId(rawSessionId) ?? DEFAULT_SESSION_ID;
    const existing = sessions.get(id);
    if (existing) {
      existing.lastUsedAt = now();
      return existing;
    }
    const frameRing =
      typeof createFrameRing === "function"
        ? createFrameRing({ capacity: frameCapacity })
        : defaultFrameRing;
    const controlLeases =
      typeof createControlLeaseStore === "function"
        ? createControlLeaseStore({
            capacity: leaseCapacity,
            ttlMs: leaseTtlMs,
            now,
          })
        : defaultControlLeases;
    const entry = {
      id,
      frameRing,
      controlLeases,
      lastUsedAt: now(),
      isDefault: false,
    };
    sessions.set(id, entry);
    evictIfNeeded();
    return entry;
  }

  function invalidateOthers(activeSessionId) {
    const keepId = normalizeSessionId(activeSessionId) ?? DEFAULT_SESSION_ID;
    let invalidated = 0;
    for (const [id, entry] of sessions) {
      if (id === keepId) continue;
      entry.frameRing?.clear?.();
      entry.controlLeases?.clear?.();
      invalidated++;
    }
    return invalidated;
  }

  function clearAll() {
    for (const entry of sessions.values()) {
      entry.frameRing?.clear?.();
      entry.controlLeases?.clear?.();
    }
  }

  function stats() {
    const sessionIds = [];
    for (const [id, entry] of sessions) {
      if (
        !entry.isDefault ||
        (entry.frameRing?.size ?? 0) > 0 ||
        (entry.controlLeases?.size ?? 0) > 0
      ) {
        sessionIds.push(id);
      }
    }
    return {
      activeSessions: sessionIds.length,
      sessionIds,
    };
  }

  return {
    get,
    invalidateOthers,
    clearAll,
    stats,
    defaultSessionId: DEFAULT_SESSION_ID,
  };
}

module.exports = {
  DEFAULT_SESSION_ID,
  SESSION_ID_RE,
  normalizeSessionId,
  createSessionManager,
};
