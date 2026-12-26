const test = require("node:test");
const assert = require("node:assert/strict");
const { createActionRegistry } = require("../app/runtime/action-registry");
const { createProviderRegistry } = require("../app/runtime/provider-registry");
const { createSessionBus } = require("../app/runtime/session-bus");
const { createResourceGuard } = require("../app/runtime/resource-guard");
const { createMcpController } = require("../app/runtime/mcp-controller");

test("action-registry handles built-in actions, descriptions, and custom registrations", () => {
  const registry = createActionRegistry();
  assert.equal(registry.isPointerInput({ action: "click" }), true);
  assert.equal(
    registry.isPointerInput({ action: "hold", text: "mouse_left" }),
    true,
  );
  assert.equal(
    registry.isPointerInput({ action: "hold", text: "ctrl" }),
    false,
  );
  assert.equal(registry.isOverlayOnly({ action: "label" }), true);
  assert.equal(registry.isOverlayOnly({ action: "click" }), false);
  assert.equal(registry.skipsInitialCheck({ action: "open" }), true);
  const tr = (text, values) =>
    values ? text.replace("{name}", values.name) : text;
  assert.equal(
    registry.describe({ action: "open", text: "notepad" }, tr),
    "Opening Notepad",
  );
  registry.register("custom_ping", {
    pointer: false,
    overlayOnly: true,
    label: "Pinging",
  });
  assert.equal(registry.isOverlayOnly({ action: "custom_ping" }), true);
  assert.equal(registry.describe({ action: "custom_ping" }), "Pinging");
  assert.throws(() => registry.register("", {}));
});

test("provider-registry resolves built-in providers and supports custom entries", () => {
  const registry = createProviderRegistry();
  assert.ok(registry.has("opencode"));
  assert.ok(registry.has("chatgpt"));
  assert.equal(registry.has("nonexistent"), false);
  const customClient = class CustomTest {};
  registry.register("my-local", () => customClient);
  assert.equal(registry.resolve("my-local"), customClient);
  assert.throws(() => registry.resolve("missing"), /Unsupported provider/);
});

test("session-bus isolates listener errors, supports unsubscribe, and caps history", () => {
  const bus = createSessionBus({ maxHistory: 3, now: () => 123 });
  const received = [];
  const off = bus.on("task:start", (e) => received.push(e.payload.id));
  bus.on("task:start", () => {
    throw Error("boom");
  });
  bus.emit("task:start", { id: 1 });
  bus.emit("task:step", { id: 2 });
  bus.emit("task:step", { id: 3 });
  bus.emit("task:end", { id: 4 });
  off();
  bus.emit("task:start", { id: 5 });
  assert.deepEqual(received, [1]);
  assert.deepEqual(
    bus.recent(10).map((e) => e.payload.id),
    [3, 4, 5],
  );
  assert.equal(bus.stats().historySize, 3);
  bus.clear();
  assert.equal(bus.stats().historySize, 0);
});

test("resource-guard triggers idle trim once and respects memory pressure threshold", async () => {
  const trims = [];
  let rssBytes = 120 * 1024 * 1024;
  const rg = createResourceGuard({
    idleMs: 25,
    rssSoftMb: 300,
    memoryUsage: () => ({ rss: rssBytes }),
    onTrim: (info) => trims.push(info),
    now: () => 999,
  });
  rg.markIdle();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(trims.length, 1);
  assert.equal(trims[0].reason, "idle");
  assert.equal(rg.stats().trimCount, 1);

  rg.markBusy();
  rssBytes = 420 * 1024 * 1024;
  assert.equal(rg.checkPressure(), null);

  rg.markIdle();
  const pressure = rg.checkPressure();
  assert.equal(pressure?.reason, "memory_pressure");
  assert.equal(trims.length, 2);
  rg.dispose();
});

test("mcp-controller resolves control leases and produces dryRun preview cleanly", async () => {
  const item = {
    role: "button",
    name: "OK",
    left: 100,
    top: 200,
    w: 50,
    h: 30,
    x: 125,
    y: 215,
    target: { window: "w1", control: { id: "c1", role: "button", name: "OK" } },
  };
  const controller = createMcpController({
    app: { getVersion: () => "0.9.0" },
    screen: {
      dipToScreenPoint: (p) => p,
      getAllDisplays: () => [],
      getPrimaryDisplay: () => null,
    },
    driver: { isElevated: () => false, active: () => "w1" },
    guard: {
      asks: () => false,
      bounds: () => ({ x: 0, y: 0, width: 1000, height: 1000 }),
      now: () => 0,
    },
    frameRing: { get: () => null, latest: () => null },
    controlLeases: {
      resolve: (id) =>
        id === "c1"
          ? { ok: true, item, lease: { items: [item] } }
          : { ok: false },
    },
    winCapture: { available: () => false },
    winHooks: { failed: () => false },
    visibility: { park: () => false, restore: () => {} },
    notes: null,
    mac: false,
    compositor: false,
    waylandOnly: false,
    config: { voice: true },
    whisper: null,
    tr: (t) => t,
    shared: () => ({
      id: 1,
      bounds: { x: 0, y: 0, width: 1000, height: 1000 },
      scaleFactor: 1,
    }),
    frontApp: () => ({ name: "TestApp" }),
    listWindows: () => [],
    followActiveScreen: () => {},
    desktopState: async () => ({
      activeApp: "TestApp",
      bounds: { x: 0, y: 0, width: 1000, height: 1000 },
    }),
    captureStill: async () => "data:image/jpeg;base64,AAA",
    releaseScreen: () => {},
    cacheDecodedImage: () => {},
    permissionState: () => ({}),
    reviewMode: () => "matters",
    reviewing: () => false,
    formatOcrLines: () => ({ items: [], truncated: false }),
    roundMs: (v) => Math.round(v * 10) / 10,
    delay: async () => {},
    unsure: () => null,
    getState: () => ({ ok: true }),
    runTask: async () => ({ ok: true }),
    stopTask: () => {},
    cancelTask: () => {},
    watchEscape: () => {},
    clearIdleTimer: () => {},
    beginDirect: () => ({ visible: () => false, bounds: () => null }),
    endDirect: () => true,
    getEpoch: () => 1,
    releaseKeys: async () => {},
    executeDirect: async () => "ok",
    finishDirect: () => {},
    getLastScrollAt: () => 0,
    getCooldownUntil: () => 0,
    isBusy: () => false,
    isVoice: () => false,
    isExecuting: () => null,
    userDataDir: ".",
  });
  const preview = await controller.previewSteps([
    { action: "click", controlId: "c1", effect: "none" },
  ]);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.executed, false);
  assert.equal(preview.steps[0].control.controlId, "c1");
  assert.equal(preview.steps[0].step.x, 125);
  assert.throws(
    () =>
      controller.resolveControlSteps([
        { action: "click", controlId: "c1", x: 900, y: 900, effect: "none" },
      ]),
    /Coordinates do not match/,
  );
});

test("mcp-controller observe with includeImage=false and includeOcrText=true parks before capture and restores before OCR", async (t) => {
  const origPlatform = process.platform;
  Object.defineProperty(process, "platform", { value: "win32" });
  t.after(() =>
    Object.defineProperty(process, "platform", { value: origPlatform }),
  );
  const events = [];
  const captureOpts = [];
  const controller = createMcpController({
    app: { getVersion: () => "0.9.0" },
    screen: {
      dipToScreenPoint: (p) => p,
      dipToScreenRect: (_w, b) => b,
      getAllDisplays: () => [],
      getPrimaryDisplay: () => null,
    },
    driver: {
      isElevated: () => false,
      active: () => "w1",
      monitorPixels: (b) => b,
    },
    guard: {
      access: {
        can: (cap) => cap === "ocr",
        ocr: async () => {
          events.push("ocr");
          return [
            {
              text: "100",
              rect: { left: 10, top: 20, right: 40, bottom: 50 },
              flags: 2,
            },
          ];
        },
      },
      asks: () => false,
      bounds: () => ({ x: 0, y: 0, width: 1000, height: 1000 }),
      now: () => 0,
    },
    frameRing: { get: () => null, latest: () => null },
    controlLeases: { resolve: () => ({ ok: false }), save: () => null },
    winCapture: {
      available: () => true,
      captureFrame: (_phys, opts) => {
        events.push("captureFrame");
        captureOpts.push(opts);
        return {
          dataUrl: null,
          image: null,
          bitmap: Buffer.alloc(16),
          width: 2,
          height: 2,
        };
      },
    },
    winHooks: { failed: () => false },
    visibility: {
      park: () => {
        events.push("park");
        return true;
      },
      restore: () => {
        events.push("restore");
      },
    },
    notes: null,
    mac: false,
    compositor: false,
    waylandOnly: false,
    config: { voice: true },
    whisper: null,
    tr: (t) => t,
    shared: () => ({
      id: 1,
      bounds: { x: 0, y: 0, width: 1000, height: 1000 },
      scaleFactor: 1,
    }),
    frontApp: () => ({ name: "CalculatorApp" }),
    listWindows: () => [],
    followActiveScreen: () => {},
    desktopState: async () => ({
      activeApp: "CalculatorApp",
      bounds: { x: 0, y: 0, width: 1000, height: 1000 },
      notes: ["Use scientific mode"],
    }),
    captureStill: async () => "data:image/jpeg;base64,AAA",
    releaseScreen: () => {},
    cacheDecodedImage: () => {},
    permissionState: () => ({}),
    reviewMode: () => "matters",
    reviewing: () => false,
    formatOcrLines: (words) => ({
      items: words.map((w) => ({ text: w.text, x: 10, y: 20 })),
      truncated: false,
    }),
    roundMs: (v) => Math.round(v * 10) / 10,
    delay: async () => {
      events.push("delay");
    },
    getState: () => ({ ok: true }),
    runTask: async () => ({ ok: true }),
    stopTask: () => {},
    cancelTask: () => {},
    watchEscape: () => {},
    clearIdleTimer: () => {},
    beginDirect: () => ({ visible: () => false, bounds: () => null }),
    endDirect: () => true,
    getEpoch: () => 1,
    releaseKeys: async () => {},
    executeDirect: async () => "ok",
    finishDirect: () => {},
    getLastScrollAt: () => 0,
    getCooldownUntil: () => 0,
    isBusy: () => false,
    isVoice: () => false,
    isExecuting: () => null,
    userDataDir: ".",
  });
  const res = await controller.observe({
    includeImage: false,
    includeOcrText: true,
  });
  assert.deepEqual(events, ["park", "delay", "captureFrame", "restore", "ocr"]);
  assert.deepEqual(captureOpts, [{ maxDim: 1440, encode: false }]);
  assert.deepEqual(res.ocrText, [{ text: "100", x: 10, y: 20 }]);
  assert.equal(res.timings.parkMs >= 0, true);
  assert.deepEqual(res.notes, ["Use scientific mode"]);
});
