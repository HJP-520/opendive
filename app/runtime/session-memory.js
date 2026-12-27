// Browser-Use inspired structured per-session working memory (in-memory scratchpad).
const DEFAULT_MAX_STEPS = 24;
const DEFAULT_MAX_SESSIONS = 16;
const MAX_FIELD_CHARS = 120;
const MAX_SUMMARY_CHARS = 600;

const SECRET_RE =
  /(?:sk-|oc_sk_|gh[pousr]_|xox[baprs]-|gsk_|vck_)|AIza[0-9A-Za-z_-]{20,}|AQ\.[0-9A-Za-z._-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}|PRIVATE KEY|\b(?:bearer|password|passcode|secret|token|api[ _-]?key)\b|密码|验证码|密钥|:\/\//i;

function sanitizeEntry(value) {
  if (value == null) return "";
  const cleaned = String(value)
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (SECRET_RE.test(cleaned)) return "[redacted]";
  return cleaned.length > MAX_FIELD_CHARS
    ? cleaned.slice(0, MAX_FIELD_CHARS)
    : cleaned;
}

function createSessionMemory({
  maxSteps = DEFAULT_MAX_STEPS,
  maxSessions = DEFAULT_MAX_SESSIONS,
  now = () => Date.now(),
} = {}) {
  const stepLimit =
    Number.isInteger(maxSteps) && maxSteps > 0 ? maxSteps : DEFAULT_MAX_STEPS;
  const sessionLimit =
    Number.isInteger(maxSessions) && maxSessions > 0
      ? maxSessions
      : DEFAULT_MAX_SESSIONS;
  const sessions = new Map();

  function evictIfNeeded() {
    while (sessions.size > sessionLimit) {
      let oldestId = null;
      let oldestAt = Infinity;
      for (const [id, entry] of sessions) {
        if (entry.updatedAt < oldestAt) {
          oldestAt = entry.updatedAt;
          oldestId = id;
        }
      }
      if (oldestId === null) break;
      sessions.delete(oldestId);
    }
  }

  function recordStep(
    sessionId = "default",
    {
      app = "",
      actionSummary = "",
      targetSig = "",
      outcome = "confirmed",
      visualChanged = true,
    } = {},
  ) {
    const sid = String(sessionId || "default");
    let entry = sessions.get(sid);
    if (!entry) {
      entry = {
        activeApp: "",
        steps: [],
        failedTargets: new Map(),
        updatedAt: now(),
      };
      sessions.set(sid, entry);
      evictIfNeeded();
    }
    const cleanApp = sanitizeEntry(app);
    const cleanAction = sanitizeEntry(actionSummary);
    const cleanSig = sanitizeEntry(targetSig);
    const cleanOutcome = sanitizeEntry(outcome) || "confirmed";
    if (cleanApp) entry.activeApp = cleanApp;
    entry.steps.push({
      app: cleanApp,
      actionSummary: cleanAction,
      outcome: cleanOutcome,
      visualChanged: Boolean(visualChanged),
      at: now(),
    });
    if (entry.steps.length > stepLimit) {
      entry.steps.splice(0, entry.steps.length - stepLimit);
    }
    if (cleanSig && (cleanOutcome === "unverified" || !visualChanged)) {
      entry.failedTargets.set(
        cleanSig,
        (entry.failedTargets.get(cleanSig) || 0) + 1,
      );
    }
    entry.updatedAt = now();
    return entry;
  }

  function get(sessionId = "default") {
    const entry = sessions.get(String(sessionId || "default"));
    if (!entry) return null;
    return {
      activeApp: entry.activeApp,
      steps: [...entry.steps],
      failedTargets: Object.fromEntries(entry.failedTargets),
      updatedAt: entry.updatedAt,
    };
  }

  function summary(sessionId = "default") {
    const entry = sessions.get(String(sessionId || "default"));
    if (!entry || !entry.steps.length) return "";
    const parts = [];
    if (entry.activeApp) parts.push(`App: ${entry.activeApp}`);
    const recent = entry.steps
      .slice(-5)
      .map((s) => `${s.actionSummary || "act"}->${s.outcome}`)
      .join("; ");
    if (recent) parts.push(`Recent: ${recent}`);
    const repeated = [...entry.failedTargets.entries()]
      .filter(([, count]) => count >= 2)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([sig, count]) => `${sig}(x${count})`);
    if (repeated.length) parts.push(`Avoid: ${repeated.join(", ")}`);
    const text = parts.join(" | ");
    return text.length > MAX_SUMMARY_CHARS
      ? text.slice(0, MAX_SUMMARY_CHARS)
      : text;
  }

  function reset(sessionId = "default") {
    sessions.delete(String(sessionId || "default"));
  }

  function clearAll() {
    sessions.clear();
  }

  function stats() {
    let totalSteps = 0;
    for (const entry of sessions.values()) totalSteps += entry.steps.length;
    return { activeSessions: sessions.size, totalSteps };
  }

  function compressedSummary(sessionId = "default", opts = {}) {
    const entry = sessions.get(String(sessionId || "default"));
    if (!entry || !entry.steps.length) {
      return {
        text: "",
        totalSteps: 0,
        compressedSteps: 0,
        recentSteps: 0,
        appsVisited: [],
        avoidedCount: 0,
      };
    }
    const { compressTrajectory } = require("./trajectory-compressor");
    return compressTrajectory(entry.steps, opts);
  }

  return {
    recordStep,
    get,
    summary,
    compressedSummary,
    reset,
    clearAll,
    stats,
  };
}

module.exports = {
  createSessionMemory,
  sanitizeEntry,
};
