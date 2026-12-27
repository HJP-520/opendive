const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createSessionMemory,
  sanitizeEntry,
} = require("../app/runtime/session-memory");

test("session-memory sanitizes secrets/URLs and produces bounded summaries", () => {
  assert.equal(sanitizeEntry("sk-secret12345"), "[redacted]");
  assert.equal(sanitizeEntry("https://private.local/a"), "[redacted]");
  assert.equal(sanitizeEntry("  Click\nSave  "), "Click Save");

  let tick = 1;
  const mem = createSessionMemory({
    maxSteps: 6,
    maxSessions: 2,
    now: () => tick++,
  });
  mem.recordStep("s1", {
    app: "Calc",
    actionSummary: "click",
    targetSig: "click@5,5",
    outcome: "unverified",
    visualChanged: false,
  });
  mem.recordStep("s1", {
    app: "Calc",
    actionSummary: "click",
    targetSig: "click@5,5",
    outcome: "unverified",
    visualChanged: false,
  });
  mem.recordStep("s1", {
    app: "Calc",
    actionSummary: "password=hunter2",
    outcome: "confirmed",
    visualChanged: true,
  });
  const text = mem.summary("s1");
  assert.ok(text.length > 0 && text.length <= 600);
  assert.match(text, /App: Calc/);
  assert.match(text, /Avoid: click@5,5\(x2\)/);
  assert.equal(text.includes("hunter2"), false);

  // LRU eviction keeps only 2 sessions.
  mem.recordStep("s2", { app: "Notes", actionSummary: "type" });
  mem.recordStep("s3", { app: "Edge", actionSummary: "scroll" });
  assert.equal(mem.get("s1"), null);
  assert.equal(mem.stats().activeSessions, 2);

  mem.clearAll();
  assert.deepEqual(mem.stats(), { activeSessions: 0, totalSteps: 0 });
});
