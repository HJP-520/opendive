const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createFrameRing,
  createControlLeaseStore,
} = require("../app/frame-ring");
const {
  normalizeSessionId,
  createSessionManager,
} = require("../app/runtime/session-manager");

test("normalizeSessionId accepts valid ids and rejects invalid ones", () => {
  assert.equal(normalizeSessionId(null), null);
  assert.equal(normalizeSessionId(undefined), null);
  assert.equal(normalizeSessionId("   "), null);
  assert.equal(normalizeSessionId("client-a_1.0"), "client-a_1.0");
  assert.throws(
    () => normalizeSessionId("bad id with spaces"),
    /Invalid sessionId/,
  );
  assert.throws(() => normalizeSessionId("a".repeat(65)), /Invalid sessionId/);
  assert.throws(() => normalizeSessionId(123), /Invalid sessionId/);
  assert.throws(() => normalizeSessionId("../escape"), /Invalid sessionId/);
});

test("session manager isolates frame rings and control leases per sessionId", () => {
  let nowMs = 1000;
  const defaultFrameRing = createFrameRing({ capacity: 4 });
  const defaultControlLeases = createControlLeaseStore({
    capacity: 4,
    ttlMs: 15000,
    now: () => nowMs,
  });
  const mgr = createSessionManager({
    defaultFrameRing,
    defaultControlLeases,
    createFrameRing,
    createControlLeaseStore,
    maxSessions: 3,
    frameCapacity: 4,
    leaseCapacity: 4,
    leaseTtlMs: 15000,
    now: () => nowMs,
  });

  const a = mgr.get("client-a");
  const b = mgr.get("client-b");
  assert.notEqual(a.frameRing, b.frameRing);
  assert.notEqual(a.controlLeases, b.controlLeases);
  assert.equal(mgr.get(null).frameRing, defaultFrameRing);

  const frameA = a.frameRing.push({
    frame: "data:image/jpeg;base64,AAAA",
    capturedAt: nowMs,
  });
  const frameB = b.frameRing.push({
    frame: "data:image/jpeg;base64,BBBB",
    capturedAt: nowMs,
  });
  a.controlLeases.save({
    frameId: frameA.frameId,
    items: [
      {
        role: "button",
        name: "A",
        x: 10,
        y: 10,
        left: 0,
        top: 0,
        w: 20,
        h: 20,
      },
    ],
    capturedAt: nowMs,
  });
  b.controlLeases.save({
    frameId: frameB.frameId,
    items: [
      {
        role: "button",
        name: "B",
        x: 50,
        y: 50,
        left: 40,
        top: 40,
        w: 20,
        h: 20,
      },
    ],
    capturedAt: nowMs,
  });

  assert.equal(a.controlLeases.resolve("c1").item.name, "A");
  assert.equal(b.controlLeases.resolve("c1").item.name, "B");
  assert.equal(mgr.stats().activeSessions, 2);

  // Mutating in session A invalidates B (and default), preserving A.
  mgr.invalidateOthers("client-a");
  assert.equal(a.frameRing.size, 1);
  assert.equal(a.controlLeases.resolve("c1").ok, true);
  assert.equal(b.frameRing.size, 0);
  assert.equal(b.controlLeases.resolve("c1").ok, false);

  // LRU eviction keeps default session intact when maxSessions is exceeded.
  nowMs += 100;
  mgr.get("client-a");
  nowMs += 100;
  mgr.get("client-c");
  nowMs += 100;
  mgr.get("client-d");
  const ids = mgr.stats().sessionIds;
  assert.ok(ids.includes("client-c"));
  assert.ok(ids.includes("client-d"));
  assert.ok(!ids.includes("client-b"));

  mgr.clearAll();
  assert.equal(a.frameRing.size, 0);
});
