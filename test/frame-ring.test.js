const test = require("node:test");
const assert = require("node:assert/strict");
const { createFrameRing } = require("../app/frame-ring");

test("createFrameRing assigns monotonic IDs, evicts oldest entries, strips frames in meta(), and keeps nextId across clear()", () => {
  const ring = createFrameRing({ capacity: 3 });
  assert.equal(ring.size, 0);
  assert.equal(ring.latest(), null);
  assert.throws(() => ring.push({ frame: "" }), /Frame data is required/);

  const f1 = ring.push({
    frame: "data:image/jpeg;base64,1",
    capturedAt: 1000,
    windowId: "win-1",
    activeApp: "LCEDA",
    displayId: 1,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    scaleFactor: 1.5,
  });
  const f2 = ring.push({ frame: "data:image/jpeg;base64,2", capturedAt: 2000 });
  const f3 = ring.push({ frame: "data:image/jpeg;base64,3", capturedAt: 3000 });
  assert.deepEqual([f1.frameId, f2.frameId, f3.frameId], [1, 2, 3]);
  assert.equal(ring.size, 3);

  const f4 = ring.push({ frame: "data:image/jpeg;base64,4", capturedAt: 4000 });
  assert.equal(f4.frameId, 4);
  assert.equal(ring.size, 3);
  assert.equal(ring.get(1), null);
  assert.equal(ring.get(2).frame, "data:image/jpeg;base64,2");
  assert.equal(ring.latest().frameId, 4);

  const summary = ring.meta(f1);
  assert.equal(summary.frameId, 1);
  assert.equal(summary.activeApp, "LCEDA");
  assert.equal(summary.scaleFactor, 1.5);
  assert.equal("frame" in summary, false);
  assert.equal(ring.meta(null), null);

  ring.clear();
  assert.equal(ring.size, 0);
  assert.equal(ring.latest(), null);
  const f5 = ring.push({ frame: "data:image/jpeg;base64,5", capturedAt: 5000 });
  assert.equal(f5.frameId, 5);
});
