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

// Windows-MCP inspired merging of fragmented same-line link/word nodes.
function mergeAdjacentWordControls(items) {
  const safe = Array.isArray(items) ? items : [];
  const out = [];
  for (const raw of safe) {
    if (!raw || typeof raw !== "object") continue;
    const prev = out.at(-1);
    const canMerge =
      prev &&
      (prev.role === "link" || prev.wordFragment) &&
      (raw.role === "link" || raw.wordFragment) &&
      prev.role === raw.role &&
      prev.target?.window &&
      prev.target.window === raw.target?.window &&
      typeof prev.name === "string" &&
      typeof raw.name === "string" &&
      prev.name.length > 0 &&
      raw.name.length > 0 &&
      prev.name.length + 1 + raw.name.length <= 80 &&
      Math.abs((prev.y ?? 0) - (raw.y ?? 0)) <= 6 &&
      (raw.left ?? 0) - ((prev.left ?? 0) + (prev.w ?? 0)) >= -2 &&
      (raw.left ?? 0) - ((prev.left ?? 0) + (prev.w ?? 0)) <= 14;
    if (canMerge) {
      const left = Math.min(prev.left, raw.left);
      const top = Math.min(prev.top, raw.top);
      const right = Math.max(prev.left + prev.w, raw.left + raw.w);
      const bottom = Math.max(prev.top + prev.h, raw.top + raw.h);
      prev.name = `${prev.name} ${raw.name}`.replace(/\s+/g, " ").trim();
      prev.left = left;
      prev.top = top;
      prev.w = right - left;
      prev.h = bottom - top;
      prev.x = round2(left + prev.w / 2);
      prev.y = round2(top + prev.h / 2);
    } else {
      out.push({ ...raw });
    }
  }
  return out;
}

const COMPACT_ROLE_MAP = {
  button: "btn",
  checkbox: "chk",
  menuitem: "menu",
  listitem: "item",
  combobox: "combo",
  field: "input",
  tab: "tab",
  link: "link",
  radio: "radio",
};

function formatCompactControls(list) {
  if (!Array.isArray(list) || !list.length) return "";
  return list
    .map((c) => {
      const role = COMPACT_ROLE_MAP[c.role] || c.role || "el";
      const label = String(c.name || "")
        .replace(/\s+/g, " ")
        .replace(/"/g, "'")
        .trim();
      const state =
        typeof c.state === "boolean"
          ? c.state
            ? " [checked]"
            : " [unchecked]"
          : "";
      const x = Math.round(Number(c.x) || 0);
      const y = Math.round(Number(c.y) || 0);
      return `${c.controlId} [${role}] "${label}" @(${x},${y})${state}`;
    })
    .join("\n");
}

function publicControls(items, limit = 64, { includeContainers = false } = {}) {
  const maxItems = Math.max(1, Number.isInteger(limit) ? limit : 64);
  const safeItems = mergeAdjacentWordControls(items);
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
      name: redactSecrets(item.name),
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

function diffControlLists(prevList, nextList) {
  const prev = Array.isArray(prevList) ? prevList : [];
  const next = Array.isArray(nextList) ? nextList : [];
  const buckets = new Map();
  for (const c of prev) {
    if (!c || typeof c !== "object") continue;
    const key = `${c.role || ""}\0${c.name || ""}`;
    let q = buckets.get(key);
    if (!q) {
      q = [];
      buckets.set(key, q);
    }
    q.push(c);
  }
  const added = [];
  const changed = [];
  let unchangedCount = 0;
  for (const c of next) {
    if (!c || typeof c !== "object") continue;
    const key = `${c.role || ""}\0${c.name || ""}`;
    const q = buckets.get(key);
    if (q && q.length) {
      const old = q.shift();
      const stateChanged =
        (typeof old.state === "boolean" || typeof c.state === "boolean") &&
        old.state !== c.state;
      const moved =
        Math.abs((Number(old.x) || 0) - (Number(c.x) || 0)) > 16 ||
        Math.abs((Number(old.y) || 0) - (Number(c.y) || 0)) > 16;
      if (stateChanged || moved) {
        changed.push({
          ...c,
          ...(stateChanged ? { previousState: old.state } : {}),
          ...(moved ? { moved: true } : {}),
        });
      } else {
        unchangedCount++;
      }
      continue;
    }
    added.push(c);
  }
  const removed = [];
  for (const q of buckets.values()) {
    for (const c of q) removed.push(c);
  }
  return { added, removed, changed, unchangedCount };
}

const COMPACT_ROLE_ALIASES = {
  btn: "button",
  chk: "checkbox",
  input: "field",
  menu: "menuitem",
  combo: "combobox",
  item: "listitem",
};

function controlStateLabel(c) {
  if (typeof c?.state === "boolean") return c.state ? "checked" : "unchecked";
  if (typeof c?.state === "string" && c.state.trim())
    return c.state.trim().toLowerCase();
  return "";
}

function filterControls(list, query) {
  if (!Array.isArray(list)) return [];
  const raw = typeof query === "string" ? query.trim() : "";
  if (!raw) return list.slice();
  const tokens = raw.toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return list.slice();
  return list.filter((c) => {
    if (!c || typeof c !== "object") return false;
    const roleL = String(c.role || "").toLowerCase();
    const nameL = String(c.name || "").toLowerCase();
    const stateL = controlStateLabel(c);
    return tokens.every((tok) => {
      if (tok.startsWith("role:")) {
        const wanted = tok.slice(5);
        const mapped = COMPACT_ROLE_ALIASES[wanted] || wanted;
        return roleL === mapped || roleL.startsWith(mapped);
      }
      if (tok.startsWith("state:")) {
        return stateL === tok.slice(6);
      }
      return nameL.includes(tok) || roleL.includes(tok) || stateL.includes(tok);
    });
  });
}

const CJK_CHAR_CLASS =
  "\\u3000-\\u303F\\u3040-\\u30FF\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uFF00-\\uFFEF";
const CJK_SPACE_RE = new RegExp(
  `(?<=[${CJK_CHAR_CLASS}]) (?=[${CJK_CHAR_CLASS}])`,
  "gu",
);
const OCR_SECRET_TOKEN_RE =
  /(?:sk-|oc_sk_|gh[pousr]_|xox[baprs]-|gsk_|vck_)[A-Za-z0-9._-]{6,}|AIza[0-9A-Za-z_-]{20,}|AQ\.[0-9A-Za-z._-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}/gi;
const OCR_BEARER_RE = /\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const PEM_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/gi;
const LABELED_SECRET_RE =
  /(?:api[_-]?key|secret|token|password|passwd|密码|口令|密钥)\s*[:=：]\s*\S+/gi;
const OTP_CONTEXT_RE =
  /(?:验证码|verification\s+code|passcode|\botp\b|\b2fa\b)[^0-9]{0,12}\d{6}\b/gi;

function redactSecrets(raw) {
  if (typeof raw !== "string") return "";
  if (!raw) return "";
  return raw
    .replace(PEM_KEY_RE, "[redacted]")
    .replace(OCR_BEARER_RE, "[redacted]")
    .replace(OCR_SECRET_TOKEN_RE, "[redacted]")
    .replace(LABELED_SECRET_RE, "[redacted]")
    .replace(OTP_CONTEXT_RE, "[redacted]");
}

function normalizeOcrText(raw, maxLen = 96) {
  if (typeof raw !== "string") return "";
  const collapsed = raw
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!collapsed) return "";
  return redactSecrets(collapsed.replace(CJK_SPACE_RE, ""))
    .trim()
    .slice(0, maxLen);
}

module.exports = {
  createFrameRing,
  createControlLeaseStore,
  publicControls,
  mergeAdjacentWordControls,
  formatCompactControls,
  diffControlLists,
  filterControls,
  redactSecrets,
  normalizeOcrText,
};
