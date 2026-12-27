// Agent-S / OSWorld inspired long-horizon trajectory compressor.
// Compresses older steps into contiguous per-app milestone spans while preserving
// recent actions verbatim and redacting secrets/URLs.

const { sanitizeEntry } = require("./session-memory");

const DEFAULT_KEEP_RECENT = 5;
const DEFAULT_MAX_CHARS = 1000;

function isSuccessOutcome(step) {
  return step?.outcome === "confirmed" && step?.visualChanged !== false;
}

function compressTrajectory(
  steps,
  { keepRecent = DEFAULT_KEEP_RECENT, maxChars = DEFAULT_MAX_CHARS } = {},
) {
  const list = Array.isArray(steps) ? steps : [];
  if (!list.length) {
    return {
      text: "",
      totalSteps: 0,
      compressedSteps: 0,
      recentSteps: 0,
      appsVisited: [],
      avoidedCount: 0,
    };
  }
  const keep = Math.max(1, Math.min(list.length, Math.trunc(keepRecent)));
  const split = Math.max(0, list.length - keep);
  const older = list.slice(0, split);
  const recent = list.slice(split);

  const appsSet = new Set();
  const spans = [];
  const failCounts = new Map();

  for (const raw of list) {
    const app = sanitizeEntry(raw?.app || "") || "App";
    appsSet.add(app);
    if (!isSuccessOutcome(raw)) {
      const sig = sanitizeEntry(raw?.targetSig || raw?.actionSummary || "");
      if (sig && sig !== "[redacted]") {
        failCounts.set(sig, (failCounts.get(sig) || 0) + 1);
      }
    }
  }

  for (const raw of older) {
    const app = sanitizeEntry(raw?.app || "") || "App";
    const ok = isSuccessOutcome(raw);
    const prev = spans[spans.length - 1];
    if (prev && prev.app === app) {
      prev.count++;
      if (ok) prev.ok++;
      else prev.failed++;
    } else {
      spans.push({ app, count: 1, ok: ok ? 1 : 0, failed: ok ? 0 : 1 });
    }
  }

  const parts = [];
  if (spans.length) {
    const spanText = spans
      .map((sp) => {
        const detail = sp.failed
          ? `${sp.ok} ok, ${sp.failed} fail`
          : `${sp.ok} ok`;
        return `${sp.app}: ${sp.count} steps (${detail})`;
      })
      .join(" -> ");
    parts.push(`History: ${spanText}`);
  }

  const recentText = recent
    .map((s) => {
      const act = sanitizeEntry(s?.actionSummary || "act") || "act";
      const out = sanitizeEntry(s?.outcome || "confirmed") || "confirmed";
      return `${act}->${out}`;
    })
    .join("; ");
  if (recentText) parts.push(`Recent: ${recentText}`);

  const repeated = [...failCounts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4);
  if (repeated.length) {
    parts.push(
      `Avoid: ${repeated.map(([sig, count]) => `${sig}(x${count})`).join(", ")}`,
    );
  }

  let text = parts.join(" | ");
  const cap = Math.max(80, Math.trunc(maxChars));
  if (text.length > cap) {
    text = text.slice(0, cap - 1).trimEnd() + "…";
  }

  return {
    text,
    totalSteps: list.length,
    compressedSteps: older.length,
    recentSteps: recent.length,
    appsVisited: [...appsSet],
    avoidedCount: repeated.length,
  };
}

module.exports = { compressTrajectory };
