const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  SLOT,
  classifyKeyboard,
  classifyMouse,
  isDoubleEscape,
  createHookMonitor,
} = require("../app/win-hooks");

test("classifyKeyboard and classifyMouse ignore agent EVENT_TAG and exclude mouse moves from userInput", () => {
  const tag = 0x123456789abcdef0n;

  assert.equal(classifyKeyboard(0x0100, 0x1b, tag, tag), null);
  assert.equal(classifyMouse(0x0201, tag, tag), null);

  assert.deepEqual(classifyKeyboard(0x0100, 0x1b, 0n, tag), {
    userInput: true,
    escape: true,
  });
  assert.deepEqual(classifyKeyboard(0x0104, 0x41, 0n, tag), {
    userInput: true,
    escape: false,
  });
  assert.equal(classifyKeyboard(0x0101, 0x1b, 0n, tag), null);

  assert.deepEqual(classifyMouse(0x0200, 0n, tag), {
    userInput: false,
    mouseMove: true,
  });
  assert.deepEqual(classifyMouse(0x0201, 0n, tag), {
    userInput: true,
    mouseMove: false,
  });
  assert.deepEqual(classifyMouse(0x020a, 0n, tag), {
    userInput: true,
    mouseMove: false,
  });
});

test("isDoubleEscape triggers within 1000ms and exposes fixed slot indices", () => {
  assert.equal(isDoubleEscape(100, 1099), true);
  assert.equal(isDoubleEscape(100, 1101), false);
  assert.equal(isDoubleEscape(-Infinity, 100), false);
  assert.equal(typeof SLOT.userInputSeq, "number");
  assert.equal(typeof SLOT.escapeDoubleSeq, "number");
});

test("31-bit tags are ignored by classifiers while native driver tag fits positive 31 bits", () => {
  const tag31 = 0x4f50534bn;
  assert.equal(classifyKeyboard(0x0100, 0x41, tag31, tag31), null);
  assert.equal(classifyMouse(0x0201, tag31, tag31), null);
  assert.equal(classifyMouse(0x0201, 0n, tag31)?.userInput, true);
  assert.equal(
    classifyMouse(0x0201, 0x100000000n + tag31, tag31)?.userInput,
    true,
  );
  if (process.platform === "win32") {
    const driver = require("../app/native");
    assert.equal(typeof driver.eventTag, "bigint");
    assert.ok(driver.eventTag > 0n && driver.eventTag <= 0x7fffffffn);
    const elev = driver.isElevated();
    assert.ok(typeof elev === "boolean" || elev === null);
  }
});

test("createHookMonitor tracks ready state, failure state, and rapid stop/start", async (t) => {
  const disabled = createHookMonitor({ enabled: false });
  assert.equal(await disabled.waitReady(50), true);
  assert.equal(disabled.ready(), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-hook-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const readyWorker = path.join(dir, "ready-worker.js");
  fs.writeFileSync(
    readyWorker,
    [
      "const { workerData } = require('node:worker_threads');",
      "const slots = new Int32Array(workerData.sab);",
      "setTimeout(() => { Atomics.store(slots, 1, 1); }, 20);",
      "setTimeout(() => {}, 5000);",
    ].join("\n"),
  );
  const monitor = createHookMonitor({
    enabled: true,
    workerPath: readyWorker,
  });
  t.after(() => monitor.stop());
  monitor.start();
  monitor.stop();
  monitor.start();
  assert.equal(await monitor.waitReady(1500), true);
  assert.equal(monitor.ready(), true);
  assert.equal(monitor.failed(), false);
  monitor.stop();

  const failWorker = path.join(dir, "fail-worker.js");
  fs.writeFileSync(
    failWorker,
    [
      "const { workerData } = require('node:worker_threads');",
      "const slots = new Int32Array(workerData.sab);",
      "Atomics.store(slots, 1, -1);",
      "process.exit(1);",
    ].join("\n"),
  );
  let failCalls = 0;
  const failing = createHookMonitor({
    enabled: true,
    workerPath: failWorker,
    onFailed: () => failCalls++,
  });
  t.after(() => failing.stop());
  failing.start();
  assert.equal(await failing.waitReady(1000), false);
  assert.equal(failing.failed(), true);
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(failCalls >= 1);
});

test("createHookMonitor tracks shared atomic epochSeq across bumpEpoch and worker increments", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-epoch-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const epochWorker = path.join(dir, "epoch-worker.js");
  fs.writeFileSync(
    epochWorker,
    [
      "const { workerData } = require('node:worker_threads');",
      "const slots = new Int32Array(workerData.sab);",
      "Atomics.store(slots, 1, 1);",
      "setTimeout(() => { Atomics.add(slots, 6, 1); }, 30);",
      "setTimeout(() => {}, 5000);",
    ].join("\n"),
  );
  const monitor = createHookMonitor({
    enabled: true,
    workerPath: epochWorker,
  });
  t.after(() => monitor.stop());
  monitor.start();
  assert.equal(await monitor.waitReady(1000), true);

  const snap = monitor.snapshot();
  assert.equal(typeof snap.epochSeq, "number");
  assert.equal(monitor.epochMatches(snap), true);

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(monitor.epochMatches(snap), false);

  const snap2 = monitor.snapshot();
  assert.equal(monitor.epochMatches(snap2), true);
  monitor.bumpEpoch();
  assert.equal(monitor.epochMatches(snap2), false);
});
