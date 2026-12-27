const test = require("node:test");
const assert = require("node:assert/strict");
const { adviseRecovery } = require("../app/runtime/recovery-advisor");
const { compressTrajectory } = require("../app/runtime/trajectory-compressor");
const { createSessionMemory } = require("../app/runtime/session-memory");

test("adviseRecovery returns null when confirmed and maps every failure state", () => {
  assert.equal(
    adviseRecovery({ outcome: "confirmed", kind: "done", loopWarning: null }),
    null,
  );
  assert.equal(
    adviseRecovery({ blockingModal: { title: "Alert" } }).strategy,
    "dismiss_modal",
  );
  assert.equal(
    adviseRecovery({ kind: "uipi_blocked" }).strategy,
    "elevate_or_handoff",
  );
  assert.equal(
    adviseRecovery({ text: "Target window runs at a higher integrity level" })
      .strategy,
    "elevate_or_handoff",
  );
  assert.equal(
    adviseRecovery({ outcome: "visual_drift" }).strategy,
    "reobserve_fresh",
  );
  assert.equal(
    adviseRecovery({ outcome: "window_changed" }).strategy,
    "refocus_or_reobserve",
  );
  assert.equal(
    adviseRecovery({
      outcome: "confirmed",
      loopWarning: { looping: true, period: 2, kind: "cycle" },
    }).strategy,
    "break_loop",
  );
  assert.equal(
    adviseRecovery({
      outcome: "unverified",
      loopWarning: { looping: true, kind: "stagnation" },
    }).strategy,
    "break_loop",
  );
  assert.equal(
    adviseRecovery({ outcome: "unverified", hadTypeStep: true }).strategy,
    "retry_type_with_paste",
  );
  assert.equal(
    adviseRecovery({ outcome: "unverified" }).strategy,
    "verify_or_fallback_uia",
  );
  assert.equal(adviseRecovery({ kind: "stopped" }).strategy, "wait_for_user");
  assert.equal(
    adviseRecovery({ outcome: "failed", text: "boom" }).strategy,
    "reobserve_and_replan",
  );
});

test("compressTrajectory achieves >=70% byte savings, groups spans, and redacts secrets", () => {
  const empty = compressTrajectory([]);
  assert.equal(empty.text, "");
  assert.equal(empty.totalSteps, 0);

  const steps = [];
  for (let i = 0; i < 60; i++) {
    const app =
      i < 20 ? "VSCode" : i < 40 ? "Explorer" : i < 55 ? "Chrome" : "lceda-pro";
    steps.push({
      app,
      actionSummary:
        i === 57
          ? "type sk-1234567890abcdef https://secret.example"
          : `click-control-${i}`,
      targetSig: i % 15 === 0 ? "btn@100,100" : `ctrl-${i}@200,200`,
      outcome: i % 15 === 0 ? "unverified" : "confirmed",
      visualChanged: i % 15 !== 0,
    });
  }
  const rawBytes = Buffer.byteLength(JSON.stringify(steps), "utf8");
  const res = compressTrajectory(steps, { keepRecent: 5, maxChars: 600 });
  const compressedBytes = Buffer.byteLength(res.text, "utf8");
  const savings = 1 - compressedBytes / rawBytes;

  assert.ok(
    savings >= 0.7,
    `expected >=70% compression, got ${(savings * 100).toFixed(1)}% (${compressedBytes}/${rawBytes})`,
  );
  assert.equal(res.totalSteps, 60);
  assert.equal(res.compressedSteps, 55);
  assert.equal(res.recentSteps, 5);
  assert.ok(res.text.includes("VSCode: 20 steps"));
  assert.ok(res.text.includes("Explorer: 20 steps"));
  assert.ok(res.text.includes("Avoid: btn@100,100(x4)"));
  assert.equal(res.text.includes("sk-123456"), false);
  assert.equal(res.text.includes("https://"), false);
  assert.ok(res.text.length <= 600);
});

test("sessionMemory.compressedSummary delegates cleanly", () => {
  const mem = createSessionMemory({ maxSteps: 20 });
  assert.equal(mem.compressedSummary("empty").text, "");
  for (let i = 0; i < 8; i++) {
    mem.recordStep("s1", {
      app: i < 5 ? "VSCode" : "Explorer",
      actionSummary: `step-${i}`,
      targetSig: "same",
      outcome: i === 2 || i === 3 ? "unverified" : "confirmed",
      visualChanged: i !== 2 && i !== 3,
    });
  }
  const comp = mem.compressedSummary("s1", { keepRecent: 3, maxChars: 400 });
  assert.equal(comp.totalSteps, 8);
  assert.equal(comp.compressedSteps, 5);
  assert.equal(comp.recentSteps, 3);
  assert.ok(comp.text.includes("VSCode: 5 steps"));
});
