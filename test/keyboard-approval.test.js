const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { compileFunction } = require("node:vm");
const { EventEmitter } = require("node:events");
const { linux } = require("../app/linux");

// Run the real batch dispatcher and Guard on a desktop with two windows.
// The screen image is identical when only the keyboard focus changes.
function desktop(platform) {
  const state = {
    focus: "editor",
    frame: 1,
    keys: [],
    approvals: [],
    x: 500,
    y: 500,
    delays: [],
  };
  const driver = {
    typing: () => false,
    move() {},
    mouseDown() {},
    mouseUp() {},
    click() {
      state.focus = "editor";
      state.frame++;
    },
    press: (key) => state.keys.push([state.focus, key]),
    type: (text) => state.keys.push([state.focus, text]),
    ...(platform === "win32"
      ? { active: () => state.focus }
      : { keyboardTarget: async () => state.focus }),
  };
  const ipcMain = new EventEmitter();
  ipcMain.handle = () => {};
  const bounds = { x: 0, y: 0, width: 1000, height: 1000 };
  const mocks = {
    electron: {
      app: { requestSingleInstanceLock: () => false, quit() {}, on() {} },
      ipcMain,
      globalShortcut: { unregister() {} },
      screen: {
        getPrimaryDisplay: () => ({ bounds }),
        getCursorScreenPoint: () => ({ x: state.x, y: state.y }),
        dipToScreenPoint: (point) => point,
        dipToScreenRect: (_win, rect) => rect,
      },
    },
    "./native": driver,
    "./linux": { linux: () => driver },
    "./acting-lock": { acquireActingLock: () => ({ release() {} }) },
    "./win-hooks": {
      createHookMonitor: () => ({
        start() {},
        stop() {},
        snapshot: () => ({ userInputSeq: 0, escapeDoubleSeq: 0 }),
        userInputSince: () => false,
        failed: () => false,
      }),
    },
    "./updates": { Updates: class {} },
    "./controls/platform": {
      platformAccess: () => ({ close() {}, run: async () => null }),
    },
    "./controls/win-capture": {
      available: () => false,
      captureFrame: () => null,
      captureCrop: () => null,
      capturePatchBgra: () => null,
      patchesDiffer: () => false,
    },
    "./controls/front": { frontApp: () => null },
    "./controls/review": {
      reviewing: () => false,
      patchMatches: (a, b) => a === b,
      async approve({ step }) {
        state.approvals.push(step.action);
        if (step.action !== "click") await state.onReview?.();
        return true;
      },
    },
    "node:timers/promises": {
      setTimeout: async (ms) => {
        state.delays.push(ms);
        await state.onDelay?.(ms);
      },
    },
  };
  const filename = require.resolve("../app/main");
  const load = createRequire(filename);
  // Skip native startup and replace only the display, timing and input.
  const boot = compileFunction(
    readFileSync(filename, "utf8") +
      `\nconfig = { reviewMode: "all" };
      bar = { isDestroyed: () => false, isFocused: () => false, webContents: { send() {} } };
      visibility = { park: () => false, restore() {} };
      guard.read = async () => String(state.frame);
      guard.delay = async () => {};
      return { act, cancel, stop: () => ipcMain.emit("stop", { sender: bar.webContents }), guard, config };`,
    ["require", "process", "state"],
    { filename },
  );
  const api = boot(
    (name) => mocks[name] ?? load(name),
    { platform, env: {}, argv: [] },
    state,
  );
  return Object.assign(state, api, { driver });
}

const click = { action: "click", x: 500, y: 500 };
const type = { action: "type", text: "hello" };
const press = { action: "press", text: "enter" };
for (const platform of ["win32", "linux"]) {
  for (const step of [type, press]) {
    test(
      platform + " blocks " + step.action + " if focus moves during approval",
      async () => {
        const desk = desktop(platform);
        desk.onReview = () => (desk.focus = "chat");
        const error = await desk.act([click, step]).catch((e) => e);
        assert.deepEqual(desk.approvals, ["click", step.action]);
        assert.deepEqual(desk.keys, []);
        assert.match(error.message, /target changed/);
      },
    );
    test(
      platform +
        " allows " +
        step.action +
        " in the window selected by a prior click",
      async () => {
        const desk = desktop(platform);
        desk.focus = "chat";
        await desk.act([click, step]);
        assert.deepEqual(desk.approvals, ["click", step.action]);
        assert(desk.keys.every(([window]) => window === "editor"));
        assert.equal(desk.keys.map(([, text]) => text).join(""), step.text);
      },
    );
  }
  test(platform + " rejects missing or lost keyboard focus", async () => {
    for (const before of [true, false]) {
      const desk = desktop(platform);
      if (before) desk.focus = null;
      else desk.onReview = () => (desk.focus = null);
      await assert.rejects(desk.act([press]), /target changed/);
      assert.deepEqual(desk.approvals, before ? [] : ["press"]);
      assert.deepEqual(desk.keys, []);
    }
  });
  test(
    platform + " still requires an unchanged screen and a live approval",
    async () => {
      for (const stop of [false, true]) {
        const desk = desktop(platform);
        desk.onReview = () => (stop ? desk.cancel() : desk.frame++);
        await assert.rejects(
          desk.act([type]),
          stop ? /aborted|Cancelled/ : /target changed/,
        );
        assert.deepEqual(desk.keys, []);
      }
    },
  );
}

test("Stop interrupts an X11 shortcut and releases its keys before the batch ends", async () => {
  const desk = desktop("linux");
  const started = Promise.withResolvers();
  const pendingKey = Promise.withResolvers();
  const held = new Set();
  const calls = [];
  desk.driver.press = linux({}, async (file, args, input, signal) => {
    assert.equal(file, "xdotool");
    calls.push(args);
    if (args[0] === "keyup") {
      assert.equal(signal, undefined);
      for (const key of args.slice(1)) held.delete(key);
      return;
    }
    for (const key of args.at(-1).split("+")) held.add(key);
    started.resolve();
    await pendingKey.promise;
    signal?.throwIfAborted();
    desk.keys.push(args.at(-1));
    held.clear();
  }).press;
  const pending = desk.act([
    { action: "press", text: "primary+shift+v" },
    type,
  ]);
  await Promise.race([started.promise, pending]);
  desk.stop();
  pendingKey.resolve();
  await assert.rejects(pending, /aborted|Cancelled/);
  assert.deepEqual(desk.keys, []);
  assert.deepEqual([...held], []);
  assert.deepEqual(desk.approvals, ["press"]);
  assert.deepEqual(calls, [
    ["key", "--clearmodifiers", "ctrl+shift+v"],
    ["keyup", "v", "shift", "ctrl"],
  ]);
});

test("Stop aborts a running X11 typing helper before any later step", async () => {
  const desk = desktop("linux");
  const started = Promise.withResolvers();
  const helper = Promise.withResolvers();
  desk.driver.type = (_text, signal) => {
    started.resolve(signal);
    return helper.promise;
  };
  const pending = desk.act([type, press]);
  const signal = await Promise.race([started.promise, pending]);
  desk.cancel();
  helper.resolve();
  await assert.rejects(pending, /aborted|Cancelled/);
  assert.equal(signal?.aborted, true);
  assert.deepEqual(desk.keys, []);
});

test("Stop and pointer takeover during a pending focus lookup prevent dispatch", async () => {
  for (const stop of [true, false]) {
    const desk = desktop("linux");
    const lookup = Promise.withResolvers();
    const waiting = Promise.withResolvers();
    desk.onReview = () => {
      desk.driver.keyboardTarget = async () => {
        waiting.resolve();
        return lookup.promise;
      };
    };
    const pending = desk.act([press]);
    await Promise.race([waiting.promise, pending]);
    if (stop) desk.cancel();
    else desk.x += 100;
    lookup.resolve("editor");
    await assert.rejects(pending, stop ? /aborted|Cancelled/ : /took control/);
    assert.deepEqual(desk.keys, []);
  }
});

test("wait clears cached frame and defers guard.after until wait finishes", async () => {
  const desk = desktop("win32");
  desk.config.reviewMode = "never";
  desk.driver.press = () => {};
  desk.onDelay = (ms) => {
    if (ms === 400) desk.frame++;
  };
  desk.driver.type = (t) => {
    desk.keys.push([desk.focus, t]);
    desk.frame++;
  };
  await desk.guard.observe(String(desk.frame), false);
  await desk.act([
    { action: "press", text: "alt+1", effect: "none" },
    { action: "wait", effect: "none" },
    { action: "type", text: "7", effect: "none" },
  ]);
  assert.equal(desk.guard.unverified, false);
  assert.deepEqual(desk.keys, [["editor", "7"]]);
  assert.ok(desk.delays.includes(400));
  assert.equal(desk.delays[0], 400);

  desk.guard.cached = { frame: "stale", at: performance.now() };
  await desk.act([{ action: "wait", effect: "none" }]);
  assert.equal(desk.guard.takeFrame(), null);
});

test("click to drag or type uses 140ms settle without coalescing, while drag to drag coalesces at 18ms", async () => {
  const desk = desktop("win32");
  desk.config.reviewMode = "never";
  desk.driver.move = (p) => {
    desk.x = p.x;
    desk.y = p.y;
  };
  desk.driver.mouseUp = () => {
    desk.frame++;
  };
  let reads = 0;
  desk.guard.read = async () => {
    reads++;
    return String(desk.frame);
  };
  desk.guard.patchMatches = (a, b, s, opts) =>
    !opts?.strict && !s?.action?.includes("click") ? true : a === b;
  await desk.guard.observe("1", false);
  await desk.act([
    { action: "click", x: 100, y: 500, effect: "none" },
    { action: "drag", x: 300, y: 500, x2: 400, y2: 500, effect: "none" },
    { action: "drag", x: 600, y: 500, x2: 700, y2: 500, effect: "none" },
  ]);
  assert.ok(desk.delays.includes(140));
  assert.ok(desk.delays.includes(18));
  assert.ok(desk.delays.indexOf(140) < desk.delays.indexOf(18));

  const desk2 = desktop("win32");
  desk2.config.reviewMode = "never";
  desk2.driver.move = (p) => {
    desk2.x = p.x;
    desk2.y = p.y;
  };
  desk2.driver.type = (t) => {
    desk2.keys.push([desk2.focus, t]);
    desk2.frame++;
  };
  await desk2.guard.observe("1", false);
  await desk2.act([
    { action: "click", x: 100, y: 500, effect: "none" },
    { action: "type", text: "a", effect: "none" },
  ]);
  assert.ok(desk2.delays.includes(140));
});
