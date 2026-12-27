// MiniSkydive + UFO2 inspired 1-3 step cycle and visual stagnation detector.
const DEFAULT_MAX_HISTORY = 16;
const BUCKET_SIZE = 24;

function bucket(v) {
  return Number.isFinite(v) ? Math.round(v / BUCKET_SIZE) : "";
}

function stepSignature(step) {
  if (!step || typeof step !== "object") return "";
  const action = String(step.action || "");
  if (action === "scroll") {
    const sx = Math.sign(Number(step.dx || 0));
    const sy = Math.sign(Number(step.dy || 0));
    return `scroll:${sx},${sy}@${bucket(step.x)},${bucket(step.y)}`;
  }
  if (step.controlId) {
    return `${action}:ctrl:${step.controlId}`;
  }
  if (action === "drag") {
    return `drag:${bucket(step.x)},${bucket(step.y)}->${bucket(step.x2)},${bucket(step.y2)}`;
  }
  if (action === "press" || action === "hotkey" || action === "key") {
    const keys = Array.isArray(step.keys)
      ? step.keys.map((k) => String(k).toLowerCase()).join("+")
      : String(step.text || "")
          .trim()
          .toLowerCase();
    return `${action}:${keys}`;
  }
  if (action === "type") {
    return `type:${String(step.text || "")
      .trim()
      .slice(0, 48)}`;
  }
  if (action === "wait") {
    return `wait`;
  }
  if (step.x != null || step.y != null) {
    return `${action}@${bucket(step.x)},${bucket(step.y)}`;
  }
  return action;
}

function batchSignature(steps) {
  if (!Array.isArray(steps) || !steps.length) return "";
  return steps.map(stepSignature).join("|");
}

function detectLoop(history) {
  const none = { looping: false, period: 0, kind: "none", count: 0 };
  if (!Array.isArray(history) || history.length < 3) return none;
  const n = history.length;

  // 1-step repeat: last 3 identical signatures
  const s1 = history[n - 1].sig;
  if (s1 && history[n - 2].sig === s1 && history[n - 3].sig === s1) {
    let count = 3;
    while (count < n && history[n - 1 - count].sig === s1) count++;
    return {
      looping: true,
      period: 1,
      kind: "repeat",
      count,
      suggestion:
        "Same action repeated 3+ times. Re-observe screen or choose a different control/strategy.",
    };
  }

  // 2-step ping-pong cycle: A, B, A, B
  if (n >= 4) {
    const a1 = history[n - 4].sig;
    const b1 = history[n - 3].sig;
    const a2 = history[n - 2].sig;
    const b2 = history[n - 1].sig;
    if (a1 && b1 && a1 !== b1 && a1 === a2 && b1 === b2) {
      return {
        looping: true,
        period: 2,
        kind: "cycle",
        count: 2,
        suggestion:
          "Detected 2-step alternating loop. Break out by re-observing state or trying an alternative path.",
      };
    }
  }

  // 3-step cycle: A, B, C, A, B, C
  if (n >= 6) {
    const a1 = history[n - 6].sig;
    const b1 = history[n - 5].sig;
    const c1 = history[n - 4].sig;
    if (
      a1 &&
      b1 &&
      c1 &&
      new Set([a1, b1, c1]).size >= 2 &&
      history[n - 3].sig === a1 &&
      history[n - 2].sig === b1 &&
      history[n - 1].sig === c1
    ) {
      return {
        looping: true,
        period: 3,
        kind: "cycle",
        count: 2,
        suggestion:
          "Detected 3-step repeating loop. Stop repeating and re-plan from current screen.",
      };
    }
  }

  // 3x visual stagnation in the same app
  const tail = history.slice(n - 3);
  const app = tail[2].app || "";
  if (
    tail.every(
      (e) =>
        (e.visualChanged === false || e.outcome === "unverified") &&
        (e.app || "") === app,
    )
  ) {
    return {
      looping: true,
      period: 0,
      kind: "stagnation",
      count: 3,
      suggestion:
        "Last 3 actions produced no visible change in this app. Check focus, permissions, or try keyboard/UIA controls.",
    };
  }

  return none;
}

function createLoopDetector({ maxHistory = DEFAULT_MAX_HISTORY } = {}) {
  const limit =
    Number.isInteger(maxHistory) && maxHistory > 0
      ? maxHistory
      : DEFAULT_MAX_HISTORY;
  const bySession = new Map();

  function record(
    sessionId = "default",
    {
      steps = [],
      sig = null,
      app = "",
      outcome = "confirmed",
      visualChanged = true,
    } = {},
  ) {
    const sid = String(sessionId || "default");
    const signature = sig ?? batchSignature(steps);
    if (!signature) return detectLoop([]);
    let history = bySession.get(sid);
    if (!history) {
      history = [];
      bySession.set(sid, history);
    }
    history.push({
      sig: signature,
      app: String(app || ""),
      outcome: String(outcome || ""),
      visualChanged: Boolean(visualChanged),
    });
    if (history.length > limit) {
      history.splice(0, history.length - limit);
    }
    return detectLoop(history);
  }

  function reset(sessionId = "default") {
    bySession.delete(String(sessionId || "default"));
  }

  function clearAll() {
    bySession.clear();
  }

  function stats() {
    return {
      sessions: bySession.size,
      entries: [...bySession.values()].reduce((acc, h) => acc + h.length, 0),
    };
  }

  return { record, reset, clearAll, stats };
}

module.exports = {
  batchSignature,
  createLoopDetector,
  detectLoop,
};
