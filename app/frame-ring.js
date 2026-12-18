function createFrameRing({ capacity = 12 } = {}) {
  const maxEntries = Number.isInteger(capacity) && capacity > 0 ? capacity : 12;
  let nextId = 1;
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
      frameId: nextId++,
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

module.exports = { createFrameRing };
