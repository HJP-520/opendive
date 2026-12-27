const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const {
  annotateSomBgra,
  parseControlIndex,
} = require("../app/controls/som-annotator");
const { createMcpController } = require("../app/runtime/mcp-controller");
const { createMcpBridge } = require("../app/mcp-bridge");
const {
  createFrameRing,
  createControlLeaseStore,
} = require("../app/frame-ring");

function makeBlankBgra(width, height, fill = 24) {
  const buf = Buffer.alloc(width * height * 4, fill);
  for (let i = 3; i < buf.length; i += 4) buf[i] = 255;
  return buf;
}

function makeFakeController(overrides = {}) {
  let epoch = 1;
  let activeApp = "Editor";
  let controlCalls = 0;
  let observedFrame = null;
  let captureCounter = 0;
  const frameRing = createFrameRing({ capacity: 8 });
  const controlLeases = createControlLeaseStore({ capacity: 4 });
  const cleanBitmap = makeBlankBgra(200, 120, 16);
  const annotatedCalls = [];

  const nativeImage = {
    createFromBitmap(buf, size) {
      annotatedCalls.push({ buf: Buffer.from(buf), size });
      return {
        isEmpty: () => false,
        toJPEG: () =>
          Buffer.from(
            buf.equals(cleanBitmap) ? "CLEAN_JPEG_BYTES" : "ANNOTATED_JPEG",
          ),
      };
    },
  };

  const controller = createMcpController({
    app: { getVersion: () => "0.0.0-test" },
    screen: {
      getAllDisplays: () => [],
      getPrimaryDisplay: () => null,
      dipToScreenRect: (_, b) => b,
    },
    driver: { active: () => "win-1" },
    guard: {
      now: () => Date.now(),
      bounds: () => ({ x: 0, y: 0, width: 1000, height: 600 }),
      observe: async (frame) => {
        observedFrame = frame;
      },
      access: {
        can: () => false,
        run: async () => {
          controlCalls++;
          return overrides.getRawControls
            ? overrides.getRawControls(controlCalls)
            : {
                window: "win-1",
                controls: [
                  {
                    id: "u1",
                    role: "button",
                    name: "Save",
                    x: 100,
                    y: 100,
                    width: 120,
                    height: 60,
                  },
                ],
              };
        },
        ocr: async () => [],
      },
    },
    frameRing,
    controlLeases,
    winCapture: {
      available: () => true,
      captureFrame: () => {
        captureCounter++;
        const bmp = overrides.getBitmap
          ? overrides.getBitmap(captureCounter)
          : Buffer.from(cleanBitmap);
        return {
          dataUrl: `data:image/jpeg;base64,CLEAN_${captureCounter}`,
          image: {},
          bitmap: bmp,
          width: 200,
          height: 120,
        };
      },
      captureCrop: () => null,
    },
    winHooks: { failed: () => false },
    visibility: null,
    notes: null,
    mac: false,
    compositor: false,
    waylandOnly: false,
    config: {},
    whisper: null,
    tr: (s) => s,
    shared: () => ({
      id: 1,
      bounds: { x: 0, y: 0, width: 1000, height: 600 },
      scaleFactor: 1,
    }),
    frontApp: () => ({ name: activeApp }),
    listWindows: () => [],
    displayState: () => ({}),
    followActiveScreen: () => {},
    desktopState: async () => ({
      activeApp: overrides.getApp ? overrides.getApp() : activeApp,
      bounds: { x: 0, y: 0, width: 1000, height: 600 },
      cursor: { x: 0, y: 0 },
    }),
    captureStill: async () => "data:image/jpeg;base64,FALLBACK",
    releaseScreen: () => {},
    cacheDecodedImage: () => {},
    permissionState: () => ({}),
    reviewMode: () => "strict",
    reviewing: () => false,
    formatOcrLines: () => ({ items: [], truncated: false }),
    roundMs: (n) => Math.round(n * 10) / 10,
    delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    getState: () => ({ busy: false, paused: false, version: "0.0.0-test" }),
    runTask: async () => {},
    stopTask: () => {
      epoch++;
    },
    cancelTask: () => {},
    watchEscape: () => {},
    clearIdleTimer: () => {},
    beginDirect: () => ({ visible: () => false, bounds: () => null }),
    endDirect: () => true,
    getEpoch: () => epoch,
    releaseKeys: async () => {},
    executeDirect: async () => "done",
    finishDirect: () => {},
    getLastScrollAt: () => 0,
    getCooldownUntil: () => 0,
    isBusy: () => false,
    isVoice: () => false,
    isExecuting: () => 0,
    sessionBus: null,
    resourceGuard: null,
    nativeImage,
    userDataDir: "",
    busStats: null,
  });

  return {
    controller,
    frameRing,
    annotatedCalls,
    getObservedFrame: () => observedFrame,
    setActiveApp: (name) => {
      activeApp = name;
    },
    bumpEpoch: () => {
      epoch++;
    },
  };
}

function httpJson(port, token, method, route, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: route,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(payload
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            data: JSON.parse(Buffer.concat(chunks).toString("utf8")),
          });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test("parseControlIndex parses cN handles and falls back cleanly", () => {
  assert.equal(parseControlIndex("c1", 99), 1);
  assert.equal(parseControlIndex("c42", 99), 42);
  assert.equal(parseControlIndex("C7", 99), 7);
  assert.equal(parseControlIndex("bad", 5), 5);
  assert.equal(parseControlIndex(null, 3), 3);
});

test("annotateSomBgra draws outlines and badges without mutating input", () => {
  const src = makeBlankBgra(240, 140, 20);
  const copyBefore = Buffer.from(src);
  const boxes = [
    { labelNum: 1, left: 100, top: 200, w: 300, h: 250 },
    { labelNum: 2, left: -50, top: -20, w: 200, h: 200 },
    { labelNum: 3, left: 500, top: 500, w: 1, h: 1 }, // degenerate, skipped
  ];
  const out = annotateSomBgra(src, 240, 140, boxes);

  // Source buffer must stay completely untouched.
  assert.equal(src.equals(copyBefore), true);
  // Output buffer must contain teal stroke pixels (#19B39E -> BGRA 9e b3 19 ff).
  assert.equal(out.equals(src), false);
  let tealPixels = 0;
  for (let i = 0; i < out.length; i += 4) {
    if (out[i] === 0x9e && out[i + 1] === 0xb3 && out[i + 2] === 0x19) {
      tealPixels++;
    }
  }
  assert.ok(tealPixels > 20, `expected teal outline pixels, got ${tealPixels}`);

  // Cap at 64 boxes without throwing.
  const many = Array.from({ length: 80 }, (_, i) => ({
    labelNum: i + 1,
    left: (i % 10) * 90,
    top: Math.floor(i / 10) * 90,
    w: 60,
    h: 60,
  }));
  const manyOut = annotateSomBgra(src, 240, 140, many);
  assert.equal(manyOut.length, src.length);
});

test(
  "mcp-controller + mcp-bridge preserve clean frame while returning annotated SoM JPEG",
  { skip: process.platform !== "win32" },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opendive-som-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const fake = makeFakeController();
    const bridge = createMcpBridge({
      userDataDir: dir,
      ...fake.controller,
    });
    await bridge.start();
    t.after(() => bridge.close());
    const info = JSON.parse(fs.readFileSync(bridge.filePath, "utf8"));

    const res = await httpJson(
      info.port,
      info.token,
      "GET",
      "/observe?image=true&controls=true&annotate=true",
    );
    assert.equal(res.status, 200);
    assert.equal(res.data.ok, true);
    assert.equal(res.data.annotated, true);
    assert.equal(
      res.data.imageDataUrl,
      `data:image/jpeg;base64,${Buffer.from("ANNOTATED_JPEG").toString("base64")}`,
    );
    // Guard and frameRing MUST retain the clean unannotated frame.
    assert.equal(fake.getObservedFrame(), "data:image/jpeg;base64,CLEAN_1");
    assert.equal(
      fake.frameRing.latest().frame,
      "data:image/jpeg;base64,CLEAN_1",
    );
  },
);

test("POST /wait_for supports match, multi-poll, timeout, epoch stop, and validation", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opendive-wf-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let appChecks = 0;
  const fake = makeFakeController({
    getApp: () => {
      appChecks++;
      return appChecks >= 3 ? "TargetApp" : "BootingApp";
    },
  });
  const bridge = createMcpBridge({
    userDataDir: dir,
    ...fake.controller,
  });
  await bridge.start();
  t.after(() => bridge.close());
  const info = JSON.parse(fs.readFileSync(bridge.filePath, "utf8"));

  // Validation rejects empty condition.
  const bad = await httpJson(info.port, info.token, "POST", "/wait_for", {
    waitFor: {},
    includeImage: false,
  });
  assert.equal(bad.status, 400);

  // Multi-poll match on activeApp.
  const matched = await httpJson(info.port, info.token, "POST", "/wait_for", {
    waitFor: { activeApp: "target", timeoutMs: 1500, pollMs: 50 },
    includeImage: false,
  });
  assert.equal(matched.status, 200);
  assert.equal(matched.data.ok, true);
  assert.equal(matched.data.waitFor.matched, true);
  assert.equal(matched.data.waitFor.reason, "matched");
  assert.ok(matched.data.waitFor.attempts >= 3);

  // Timeout when condition never matches.
  const timedOut = await httpJson(info.port, info.token, "POST", "/wait_for", {
    waitFor: { activeApp: "nonexistent-xyz", timeoutMs: 120, pollMs: 50 },
    includeImage: false,
  });
  assert.equal(timedOut.status, 200);
  assert.equal(timedOut.data.waitFor.matched, false);
  assert.equal(timedOut.data.waitFor.reason, "timeout");

  // Epoch bump aborts waitFor cleanly with reason="stopped".
  const stopFake = makeFakeController({
    getApp: () => "StillWaiting",
  });
  const stopPromise = stopFake.controller.waitFor({
    waitFor: { activeApp: "NeverHere", timeoutMs: 2000, pollMs: 50 },
    includeImage: false,
  });
  setTimeout(() => stopFake.bumpEpoch(), 40);
  const stopped = await stopPromise;
  assert.equal(stopped.ok, false);
  assert.equal(stopped.kind, "stopped");
  assert.equal(stopped.waitFor.matched, false);
  assert.equal(stopped.waitFor.reason, "stopped");

  // State-aware waitFor.controlQuery polls until checkbox flips to checked.
  let statePolls = 0;
  const qFake = makeFakeController({
    getRawControls: () => {
      statePolls++;
      return {
        window: "win-1",
        controls: [
          {
            id: "chk1",
            role: "checkbox",
            name: "Auto Save",
            state: statePolls >= 2,
            x: 100,
            y: 100,
            width: 120,
            height: 30,
          },
        ],
      };
    },
  });
  const qRes = await qFake.controller.waitFor({
    waitFor: {
      controlQuery: "role:chk state:checked auto",
      timeoutMs: 1200,
      pollMs: 50,
    },
    includeImage: false,
    includeControls: true,
  });
  assert.equal(qRes.waitFor.matched, true);
  assert.equal(qRes.waitFor.reason, "matched");
  assert.ok(qRes.waitFor.attempts >= 2);
  assert.equal(qRes.controls[0].state, true);
});

test("redactSecrets and publicControls scrub cloud keys, PEM headers, labeled secrets, and OTPs", () => {
  const { redactSecrets, publicControls } = require("../app/frame-ring");
  assert.equal(
    redactSecrets("AIzaSyB1234567890abcdefghijklmnop"),
    "[redacted]",
  );
  assert.equal(redactSecrets("AQ.1234567890abcdef1234"), "[redacted]");
  assert.equal(redactSecrets("vck_1234567890abcdef1234"), "[redacted]");
  assert.equal(redactSecrets("AKIAIOSFODNN7EXAMPLE"), "[redacted]");
  assert.equal(redactSecrets("gsk_1234567890abcdef1234"), "[redacted]");
  assert.equal(redactSecrets("-----BEGIN RSA PRIVATE KEY-----"), "[redacted]");
  assert.equal(redactSecrets("密码：mySecret99"), "[redacted]");
  assert.equal(redactSecrets("验证码 482910"), "[redacted]");

  const pub = publicControls([
    {
      role: "button",
      name: "Key AIzaSyB1234567890abcdefghijklmnop",
      x: 100,
      y: 100,
      left: 80,
      top: 90,
      w: 40,
      h: 20,
    },
  ]);
  assert.equal(pub.list[0].name, "Key [redacted]");
});
