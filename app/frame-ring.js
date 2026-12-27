function createFrameRing({ capacity = 12, nextId = null } = {}) {
  const maxEntries = Number.isInteger(capacity) && capacity > 0 ? capacity : 12;
  let localNextId = 1;
  const allocId = typeof nextId === "function" ? nextId : () => localNextId++;
  const entries = new Map();

  function push({
    frame,
    capturedAt = Date.now(),
    observedAt = 0,
    windowId = "",
    activeApp = "",
    displayId = null,
    bounds = null,
    scaleFactor = 1,
  } = {}) {
    if (typeof frame !== "string" || frame.length === 0) {
      throw Error("Frame data is required.");
    }
    const entry = {
      frameId: allocId(),
      frame,
      capturedAt,
      observedAt,
      windowId: String(windowId ?? ""),
      activeApp: String(activeApp ?? ""),
      displayId,
      bounds,
      scaleFactor,
    };
    entries.set(entry.frameId, entry);
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value;
      entries.delete(oldestKey);
    }
    return entry;
  }

  function get(frameId) {
    return Number.isInteger(frameId) ? (entries.get(frameId) ?? null) : null;
  }

  function latest() {
    let last = null;
    for (const entry of entries.values()) last = entry;
    return last;
  }

  function meta(entry) {
    if (!entry) return null;
    const {
      frameId,
      capturedAt,
      windowId,
      activeApp,
      displayId,
      bounds,
      scaleFactor,
    } = entry;
    return {
      frameId,
      capturedAt,
      windowId,
      activeApp,
      displayId,
      bounds,
      scaleFactor,
    };
  }

  function clear() {
    entries.clear();
  }

  return {
    push,
    get,
    latest,
    meta,
    clear,
    get size() {
      return entries.size;
    },
  };
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function publicControls(items, limit = 64, { includeContainers = false } = {}) {
  const maxItems = Math.max(1, Number.isInteger(limit) ? limit : 64);
  const safeItems = Array.isArray(items) ? items : [];
  const primary = [];
  const secondary = [];
  for (const item of safeItems) {
    if (!item || typeof item !== "object") continue;
    if (item.container && !includeContainers) continue;
    (item.role === "listitem" ? secondary : primary).push(item);
  }
  const totalEligible = primary.length + secondary.length;
  const selectedItems = [...primary, ...secondary].slice(0, maxItems);
  const clipped = totalEligible > maxItems;
  const list = [];
  const byId = new Map();
  for (let i = 0; i < selectedItems.length; i++) {
    const item = selectedItems[i];
    const controlId = `c${i + 1}`;
    const state = item.target?.control?.state;
    list.push({
      controlId,
      role: item.role,
      name: item.name,
      x: item.x,
      y: item.y,
      left: round2(item.left),
      top: round2(item.top),
      w: round2(item.w),
      h: round2(item.h),
      ...(typeof state === "boolean" ? { state } : {}),
      ...(item.container ? { container: true } : {}),
      ...(item.container && Number.isInteger(item.childCount)
        ? { childCount: item.childCount }
        : {}),
    });
    byId.set(controlId, item);
  }
  return {
    list,
    byId,
    items: selectedItems,
    clipped,
    totalCount: totalEligible,
  };
}

function createControlLeaseStore({
  capacity = 8,
  ttlMs = 15000,
  now = () => Date.now(),
  nextId = null,
} = {}) {
  const maxEntries = Number.isInteger(capacity) && capacity > 0 ? capacity : 8;
  const maxAgeMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 15000;
  let localNextLeaseId = 1;
  const allocLeaseId =
    typeof nextId === "function" ? nextId : () => localNextLeaseId++;
  const leases = new Map();
  const frameIndex = new Map();

  function evictIfNeeded() {
    while (leases.size > maxEntries) {
      const oldestKey = leases.keys().next().value;
      const oldest = leases.get(oldestKey);
      leases.delete(oldestKey);
      if (
        oldest?.frameId != null &&
        frameIndex.get(oldest.frameId) === oldest
      ) {
        frameIndex.delete(oldest.frameId);
      }
    }
  }

  function save({
    frameId = null,
    lastImageFrameId = null,
    items = [],
    truncated = false,
    windowId = "",
    activeApp = "",
    capturedAt = now(),
    limit = 64,
    mode = "interactive",
    rootControlId = null,
    includeContainers = mode === "skeleton",
  } = {}) {
    const {
      list,
      byId,
      items: selectedItems,
      clipped,
    } = publicControls(items, limit, { includeContainers });
    const lease = {
      leaseId: allocLeaseId(),
      frameId: Number.isInteger(frameId) ? frameId : null,
      lastImageFrameId: Number.isInteger(lastImageFrameId)
        ? lastImageFrameId
        : Number.isInteger(frameId)
          ? frameId
          : null,
      capturedAt,
      windowId: String(windowId ?? ""),
      activeApp: String(activeApp ?? ""),
      truncated: Boolean(truncated || clipped),
      returnedCount: list.length,
      mode,
      rootControlId: rootControlId ?? null,
      list,
      byId,
      items: selectedItems,
    };
    leases.set(lease.leaseId, lease);
    if (lease.frameId !== null) {
      frameIndex.set(lease.frameId, lease);
    }
    evictIfNeeded();
    return lease;
  }

  function latest() {
    let last = null;
    for (const lease of leases.values()) last = lease;
    return last;
  }

  function resolve(controlId, { sourceFrameId = null, leaseId = null } = {}) {
    let lease = null;
    if (leaseId != null && Number.isInteger(leaseId)) {
      lease = leases.get(leaseId) ?? null;
      if (
        lease &&
        sourceFrameId != null &&
        lease.frameId !== sourceFrameId &&
        lease.lastImageFrameId !== sourceFrameId
      ) {
        return { ok: false, reason: "frame_mismatch" };
      }
    } else if (sourceFrameId != null) {
      const last = latest();
      if (
        last &&
        last.frameId === null &&
        last.lastImageFrameId === sourceFrameId &&
        now() - last.capturedAt <= maxAgeMs
      ) {
        lease = last;
      } else {
        lease = frameIndex.get(sourceFrameId) ?? null;
      }
    } else {
      lease = latest();
    }
    if (!lease) return { ok: false, reason: "missing" };
    if (now() - lease.capturedAt > maxAgeMs) {
      return { ok: false, reason: "expired" };
    }
    const item = lease.byId.get(controlId);
    if (!item) return { ok: false, reason: "unknown_control" };
    return { ok: true, item, lease };
  }

  function clear() {
    leases.clear();
    frameIndex.clear();
  }

  return {
    save,
    resolve,
    latest,
    clear,
    get size() {
      return leases.size;
    },
  };
}

module.exports = { createFrameRing, createControlLeaseStore, publicControls };
