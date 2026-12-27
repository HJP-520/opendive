const test = require("node:test");
const assert = require("node:assert/strict");
const {
  batchSignature,
  createLoopDetector,
} = require("../app/runtime/loop-detector");

test("loop-detector quantizes coordinates to catch repeated clicks with jitter", () => {
  const s1 = batchSignature([{ action: "click", x: 100, y: 200 }]);
  const s2 = batchSignature([{ action: "click", x: 106, y: 196 }]);
  assert.equal(s1, s2);

  const det = createLoopDetector();
  assert.equal(
    det.record("s1", { steps: [{ action: "click", x: 100, y: 200 }] }).looping,
    false,
  );
  assert.equal(
    det.record("s1", { steps: [{ action: "click", x: 104, y: 198 }] }).looping,
    false,
  );
  const third = det.record("s1", {
    steps: [{ action: "click", x: 102, y: 203 }],
  });
  assert.equal(third.looping, true);
  assert.equal(third.period, 1);
  assert.equal(third.kind, "repeat");
  assert.equal(third.count, 3);
});

test("loop-detector catches 2-step ping-pong and 3-step cycles", () => {
  const det = createLoopDetector();
  const a = [{ action: "click", x: 100, y: 100 }];
  const b = [{ action: "click", x: 500, y: 100 }];
  const c = [{ action: "click", x: 500, y: 500 }];

  det.record("s1", { steps: a });
  det.record("s1", { steps: b });
  det.record("s1", { steps: a });
  const pingPong = det.record("s1", { steps: b });
  assert.equal(pingPong.looping, true);
  assert.equal(pingPong.period, 2);
  assert.equal(pingPong.kind, "cycle");

  det.reset("s1");
  det.record("s1", { steps: a });
  det.record("s1", { steps: b });
  det.record("s1", { steps: c });
  det.record("s1", { steps: a });
  det.record("s1", { steps: b });
  const tri = det.record("s1", { steps: c });
  assert.equal(tri.looping, true);
  assert.equal(tri.period, 3);
  assert.equal(tri.kind, "cycle");
});

test("loop-detector detects 3x visual stagnation and isolates sessions", () => {
  const det = createLoopDetector();
  det.record("a", {
    steps: [{ action: "click", x: 100, y: 100 }],
    app: "Calc",
    visualChanged: false,
  });
  det.record("a", {
    steps: [{ action: "click", x: 300, y: 100 }],
    app: "Calc",
    visualChanged: false,
  });
  // Unrelated session b must not interfere.
  const resB = det.record("b", {
    steps: [{ action: "click", x: 800, y: 800 }],
    app: "Notes",
    visualChanged: true,
  });
  assert.equal(resB.looping, false);

  const stag = det.record("a", {
    steps: [{ action: "click", x: 600, y: 100 }],
    app: "Calc",
    outcome: "unverified",
    visualChanged: false,
  });
  assert.equal(stag.looping, true);
  assert.equal(stag.kind, "stagnation");

  det.clearAll();
  assert.deepEqual(det.stats(), { sessions: 0, entries: 0 });
});
