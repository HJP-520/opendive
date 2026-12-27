const test = require("node:test");
const assert = require("node:assert/strict");
const {
  computerCheck,
  desktopCommand,
  machineDiagnostics,
} = require("../app/diagnostics");

test("desktopCommand matches built-in check and window commands cleanly", () => {
  assert.equal(desktopCommand("Check my computer."), "check");
  assert.equal(desktopCommand("use this window!"), "window");
  assert.equal(desktopCommand("check my computer now"), "invalid");
  assert.equal(desktopCommand("scroll down"), undefined);
});

test("computerCheck reports readiness probes without leaking errors", async () => {
  const rows = await computerCheck({
    platform: "win32",
    permissions: { screen: "ready", input: "ready", mic: "ready" },
    restricted: false,
    capture: async () => true,
    display: async () => ({
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      scaleFactor: 1.5,
    }),
    focus: async () => true,
    pointer: async () => ({ x: 400, y: 300 }),
    voice: "local",
    speech: async () => true,
  });
  assert.equal(rows.length, 5);
  assert.ok(rows.every((r) => r.ok));
  assert.match(rows[1].detail, /1920 × 1080 · 150%/);

  const failed = await computerCheck({
    platform: "win32",
    permissions: { screen: "ready", input: "ready", mic: "denied" },
    restricted: true,
    capture: async () => {
      throw Error("secret internal error");
    },
    display: async () => ({
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      scaleFactor: 1,
    }),
    focus: async () => false,
    pointer: async () => ({ x: 5000, y: 10 }),
    voice: "local",
    speech: async () => false,
  });
  assert.equal(failed[0].skipped, true);
  assert.equal(failed[2].ok, false);
  assert.equal(failed[3].ok, false);
  assert.equal(failed[4].ok, false);
  assert.ok(!JSON.stringify(failed).includes("secret internal error"));
});

test("machineDiagnostics emits privacy-safe structured fields", () => {
  const diag = machineDiagnostics({
    platform: "win32",
    version: "0.9.0",
    elevated: true,
    displays: [
      {
        id: 1,
        primary: true,
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        physicalBounds: { x: 0, y: 0, width: 2880, height: 1620 },
        scaleFactor: 1.5,
      },
    ],
    selectedDisplayId: 1,
    uia: { persistent: true, ready: true, lastLatencyMs: 28.4 },
    inputMonitor: { enabled: true, failed: false },
    permissions: { screen: "ready", input: "ready", mic: "ready" },
    voice: { enabled: true, packaged: true, active: false },
    workflows: [
      {
        name: "find-text",
        steps: ["find on page", "type {{q}}"],
        fields: ["q"],
      },
    ],
    nativeC2: {
      binaryAvailable: true,
      daemonRunning: false,
      daemonVersion: "0.1.0",
      token: "must-not-leak",
      path: "C:/secret/path",
    },
    capabilities: {
      shortcutFamilies: 5,
      playbooksTotal: 3,
      playbooksVerified: 2,
    },
  });
  assert.equal(diag.elevated, true);
  assert.equal(diag.displays[0].selected, true);
  assert.equal(diag.displays[0].physicalBounds.width, 2880);
  assert.deepEqual(diag.savedWorkflows, [
    { name: "find-text", steps: 2, fields: ["q"] },
  ]);
  assert.deepEqual(diag.nativeC2, {
    binaryAvailable: true,
    daemonRunning: false,
    daemonVersion: "0.1.0",
  });
  assert.deepEqual(diag.capabilities, {
    shortcutFamilies: 5,
    playbooksTotal: 3,
    playbooksVerified: 2,
  });
  assert.equal(JSON.stringify(diag).includes("must-not-leak"), false);
  assert.equal(JSON.stringify(diag).includes("C:/secret"), false);
});
