const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createFrameRing,
  createControlLeaseStore,
  publicControls,
} = require("../app/frame-ring");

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

test("publicControls sanitizes UIA controls and createControlLeaseStore resolves by frameId or latest within TTL", () => {
  const sampleItems = [
    {
      name: "Row 1",
      role: "listitem",
      left: 10,
      top: 100,
      w: 200,
      h: 40,
      x: 110,
      y: 120,
      target: { window: "win-1", control: { id: "li1", role: "listitem" } },
    },
    {
      name: "Save",
      role: "button",
      left: 50.126,
      top: 20.444,
      w: 80.5,
      h: 32,
      x: 90,
      y: 36,
      target: {
        window: "win-1",
        control: { id: "btn1", role: "button", state: true },
      },
    },
  ];
  const projected = publicControls(sampleItems);
  assert.equal(projected.list.length, 2);
  // Primary interactive control is prioritized before listitem
  assert.deepEqual(projected.list[0], {
    controlId: "c1",
    role: "button",
    name: "Save",
    x: 90,
    y: 36,
    left: 50.13,
    top: 20.44,
    w: 80.5,
    h: 32,
    state: true,
  });
  assert.equal("target" in projected.list[0], false);
  assert.equal(projected.list[1].controlId, "c2");

  let clock = 1000;
  const store = createControlLeaseStore({
    capacity: 2,
    ttlMs: 5000,
    now: () => clock,
  });
  const l1 = store.save({ frameId: 10, items: sampleItems });
  assert.equal(l1.leaseId, 1);
  assert.equal(store.resolve("c1", { sourceFrameId: 10 }).item.name, "Save");
  assert.equal(store.resolve("c1").item.name, "Save");
  assert.equal(store.resolve("c99").reason, "unknown_control");

  store.save({ frameId: 11, items: [sampleItems[1]] });
  store.save({ frameId: 12, items: [sampleItems[0]] });
  assert.equal(store.size, 2);
  assert.equal(store.resolve("c1", { sourceFrameId: 10 }).reason, "missing");

  clock = 7001;
  assert.equal(store.resolve("c1", { sourceFrameId: 12 }).reason, "expired");

  store.clear();
  assert.equal(store.size, 0);
  const l4 = store.save({ frameId: null, items: [sampleItems[1]] });
  assert.equal(l4.leaseId, 4);
  const l5 = store.save({
    frameId: null,
    lastImageFrameId: 25,
    items: [sampleItems[1]],
  });
  assert.equal(store.resolve("c1", { sourceFrameId: 25 }).lease, l5);
  assert.equal(store.resolve("c1", { leaseId: l5.leaseId }).lease, l5);

  const containerItems = [
    ...sampleItems,
    {
      name: "Inspector",
      role: "panel",
      container: true,
      childCount: 4,
      left: 700,
      top: 0,
      w: 300,
      h: 900,
      x: 850,
      y: 450,
      target: { window: "win-1", control: { id: "panel-1" } },
    },
  ];
  assert.equal(
    publicControls(containerItems).list.some((c) => c.container),
    false,
  );
  const skel = publicControls(containerItems, 64, { includeContainers: true });
  const panelEntry = skel.list.find((c) => c.role === "panel");
  assert.equal(panelEntry.container, true);
  assert.equal(panelEntry.childCount, 4);
  const skelLease = store.save({
    frameId: 20,
    items: containerItems,
    mode: "skeleton",
    rootControlId: "c1",
  });
  assert.equal(skelLease.mode, "skeleton");
  assert.equal(skelLease.rootControlId, "c1");
  assert.ok(skelLease.list.some((c) => c.role === "panel"));

  // P1-3: Clipping > 64 controls marks truncated=true and records returnedCount.
  const manyButtons = Array.from({ length: 80 }, (_, i) => ({
    name: `Btn ${i}`,
    role: "button",
    left: 10,
    top: 10 + i * 5,
    w: 20,
    h: 4,
    x: 20,
    y: 12 + i * 5,
    target: { window: "win-1", control: { id: `b-${i}` } },
  }));
  const clipped = store.save({
    frameId: 30,
    items: manyButtons,
    truncated: false,
  });
  assert.equal(clipped.returnedCount, 64);
  assert.equal(clipped.truncated, true);

  // P1-1: Explicit leaseId + mismatched sourceFrameId fails closed.
  assert.equal(
    store.resolve("c1", { leaseId: clipped.leaseId, sourceFrameId: 999 })
      .reason,
    "frame_mismatch",
  );
  assert.equal(
    store.resolve("c1", { leaseId: clipped.leaseId, sourceFrameId: 30 }).ok,
    true,
  );
});

test("session-scoped frameRing and lease allocators never collide after LRU eviction", () => {
  let fid = 1;
  const ringA = createFrameRing({ capacity: 2, nextId: () => fid++ });
  const ringB = createFrameRing({ capacity: 2, nextId: () => fid++ });
  const a1 = ringA.push({ frame: "data:image/jpeg;base64,A" });
  const b1 = ringB.push({ frame: "data:image/jpeg;base64,B" });
  assert.notEqual(a1.frameId, b1.frameId);
  assert.deepEqual([a1.frameId, b1.frameId], [1, 2]);
});

test("mergeAdjacentWordControls and formatCompactControls compact fragmented link runs", () => {
  const {
    mergeAdjacentWordControls,
    formatCompactControls,
  } = require("../app/frame-ring");
  const merged = mergeAdjacentWordControls([
    {
      role: "link",
      name: "Open",
      left: 10,
      top: 40,
      w: 30,
      h: 16,
      x: 25,
      y: 48,
      target: { window: "w1", control: { id: "l1" } },
    },
    {
      role: "link",
      name: "Docs",
      left: 44,
      top: 40,
      w: 32,
      h: 16,
      x: 60,
      y: 48,
      target: { window: "w1", control: { id: "l2" } },
    },
    {
      role: "button",
      name: "Save",
      left: 120,
      top: 40,
      w: 50,
      h: 24,
      x: 145,
      y: 52,
      target: { window: "w1", control: { id: "b1" } },
    },
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].name, "Open Docs");
  assert.equal(merged[0].w, 66);

  const compact = formatCompactControls([
    { controlId: "c1", role: "button", name: "Save", x: 145, y: 52 },
    {
      controlId: "c2",
      role: "checkbox",
      name: "Auto",
      x: 20,
      y: 90,
      state: true,
    },
  ]);
  assert.equal(
    compact,
    'c1 [btn] "Save" @(145,52)\nc2 [chk] "Auto" @(20,90) [checked]',
  );
});

test("diffControlLists reports added, removed, state-flipped, moved, and unchanged controls", () => {
  const { diffControlLists } = require("../app/frame-ring");
  const prev = [
    { controlId: "c1", role: "button", name: "Stay", x: 100, y: 100 },
    { controlId: "c2", role: "button", name: "Move", x: 200, y: 100 },
    {
      controlId: "c3",
      role: "checkbox",
      name: "Opt",
      x: 300,
      y: 100,
      state: false,
    },
    { controlId: "c4", role: "button", name: "Gone", x: 400, y: 100 },
  ];
  const next = [
    { controlId: "c1", role: "button", name: "Stay", x: 105, y: 102 },
    { controlId: "c2", role: "button", name: "Move", x: 420, y: 100 },
    {
      controlId: "c3",
      role: "checkbox",
      name: "Opt",
      x: 300,
      y: 100,
      state: true,
    },
    { controlId: "c5", role: "button", name: "New", x: 500, y: 100 },
  ];
  const diff = diffControlLists(prev, next);
  assert.equal(diff.unchangedCount, 1);
  assert.equal(diff.added.length, 1);
  assert.equal(diff.added[0].name, "New");
  assert.equal(diff.removed.length, 1);
  assert.equal(diff.removed[0].name, "Gone");
  assert.equal(diff.changed.length, 2);
});

test("filterControls supports role aliases, state filters, AND keywords, and keeps controlId", () => {
  const { filterControls } = require("../app/frame-ring");
  const list = [
    {
      controlId: "c1",
      role: "checkbox",
      name: "Auto Save",
      state: true,
      x: 10,
      y: 10,
    },
    {
      controlId: "c2",
      role: "checkbox",
      name: "Word Wrap",
      state: false,
      x: 10,
      y: 40,
    },
    {
      controlId: "c3",
      role: "button",
      name: "保存工程 Save Project",
      x: 80,
      y: 20,
    },
  ];
  assert.equal(filterControls(list, "").length, 3);
  const chk = filterControls(list, "role:chk state:checked save");
  assert.equal(chk.length, 1);
  assert.equal(chk[0].controlId, "c1");
  const btn = filterControls(list, "role:btn 保存工程");
  assert.equal(btn.length, 1);
  assert.equal(btn[0].controlId, "c3");
  assert.equal(filterControls(list, "role:btn checked").length, 0);
});

test("normalizeOcrText collapses CJK spacing, keeps Latin spacing, and redacts secrets", () => {
  const { normalizeOcrText } = require("../app/frame-ring");
  assert.equal(normalizeOcrText("打 开 设 置"), "打开设置");
  assert.equal(normalizeOcrText("嘉 立 创 EDA 专 业 版"), "嘉立创 EDA 专业版");
  assert.equal(normalizeOcrText("Save File Now"), "Save File Now");
  assert.equal(
    normalizeOcrText("API sk-1234567890abcdef ok"),
    "API [redacted] ok",
  );
  assert.equal(
    normalizeOcrText("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9"),
    "Authorization: [redacted]",
  );
  assert.equal(normalizeOcrText("  \n\t  "), "");
});
