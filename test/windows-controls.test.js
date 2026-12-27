const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { spawnSync } = require("node:child_process");
const { createAdapter, windowsFocus } = require("../app/controls/windows");

const window = "a".repeat(64);
const control = {
  id: "b".repeat(64),
  role: "button",
  name: "Save '日本語' $(example)",
  x: -279.5,
  y: 50,
  width: 101,
  height: 37,
};
const target = { window, control };
const snapshot = { window, controls: [control] };

// No UI Automation calls. The test drives both sides of the helper handshake.
function bridge() {
  const child = new EventEmitter();
  child.exitCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.lines = [];
  child.stdin.on("data", (chunk) => child.lines.push(chunk.toString().trim()));
  child.kill = () => {
    child.killed = true;
  };
  child.close = (code = 0) => {
    child.exitCode = code;
    child.emit("close", code);
  };
  child.send = (value) => {
    const bytes = Buffer.from(JSON.stringify(value) + "\r\n");
    const split = Math.max(1, bytes.indexOf("日") + 1);
    child.stdout.write(bytes.subarray(0, split));
    child.stdout.write(bytes.subarray(split));
  };
  child.adapter = createAdapter((file, args, options) => {
    child.command = { file, args, options };
    return child;
  });
  return child;
}

test("Windows returns only visible control metadata and filters sensitive labels", async () => {
  const child = bridge();
  const result = child.adapter.snapshot();
  const { file, args, options } = child.command;
  assert.match(file, /\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
  assert.equal(options.windowsHide, true);
  assert.equal(options.shell, false);
  assert.ok(args.includes("-NoProfile"));
  assert.ok(args.includes("-NonInteractive"));
  assert.ok(!args.at(-1).includes("Add-Type -AssemblyName"));
  assert.match(options.env.PSModulePath, /WindowsPowerShell\\v1\.0\\Modules$/i);
  assert.equal(options.env.OPENAI_API_KEY, undefined);
  assert.equal(options.env.OPENSKY_CUSTOM_API_KEY, undefined);
  assert.ok(!args.join(" ").includes(control.name));
  assert.deepEqual(child.lines, [JSON.stringify({ self: process.pid })]);
  child.send({
    window,
    title: "Window title",
    controls: [
      { ...control, value: "private", help: "unneeded" },
      { ...control, role: "edit" },
      { ...control, name: "Password" },
      { ...control, name: "token: 123456" },
      { ...control, name: "person@example.com" },
      { ...control, name: "A".repeat(80) },
      { ...control, width: 0 },
      { ...control, x: "0" },
      { ...control, id: "" },
    ],
  });
  child.close();
  assert.deepEqual(await result, snapshot);
});

test("Windows compares the entire control before acknowledging a press", async () => {
  for (const method of ["matches", "press"]) {
    const child = bridge();
    const result = child.adapter[method]({
      ...target,
      check: async () => true,
    });
    assert.deepEqual(child.lines.map(JSON.parse), [
      {
        self: process.pid,
        window,
        controlId: control.id,
        x: -229,
        y: 68,
        press: method === "press",
      },
    ]);
    assert.ok(!child.command.args.join(" ").includes(control.name));
    child.send(snapshot);
    if (method === "press") {
      assert.equal(child.lines.length, 1);
      await new Promise(setImmediate);
      assert.deepEqual(child.lines.slice(1), ["invoke"]);
      child.send(true);
    } else assert.equal(child.lines.length, 1);
    child.close();
    assert.equal(await result, true);
  }
});

test("Windows rejects stale, missing and ambiguous hits before invoking", async () => {
  for (const response of [
    { ...snapshot, window: "f".repeat(64) },
    { window, controls: [] },
    { window, controls: [control, control] },
    ...[
      { id: "c".repeat(64) },
      { role: "link" },
      { name: "Save" },
      { x: 0 },
      { y: 0 },
      { width: 2 },
      { height: 2 },
    ].map((change) => ({ window, controls: [{ ...control, ...change }] })),
  ]) {
    const child = bridge();
    const result = child.adapter.press(target);
    child.send(response);
    child.close();
    assert.equal(await result, false);
    assert.equal(child.lines.length, 1);
  }
});

test("Windows never presses non-buttons or retries an uncertain invocation", async () => {
  for (const role of [
    "link",
    "tab",
    "menuitem",
    "radio",
    "switch",
    "checkbox",
    "edit",
  ]) {
    const child = bridge();
    assert.equal(
      await child.adapter.press({ window, control: { ...control, role } }),
      false,
    );
    assert.equal(child.command, undefined);
  }
  for (const [reply, code] of [
    [false, 0],
    ["true", 0],
    [true, 1],
    [undefined, 0],
  ]) {
    const child = bridge();
    const result = child.adapter.press(target);
    child.send(snapshot);
    if (reply !== undefined) child.send(reply);
    child.close(code);
    assert.equal(await result, false);
    assert.deepEqual(child.lines.slice(1), ["invoke"]);
  }
});

test("Windows suppresses malformed, oversized and duplicate snapshots", async () => {
  for (const payload of [
    "no JSON",
    "x".repeat(98_305),
    JSON.stringify({ window, controls: [control, control] }),
    JSON.stringify({ window, controls: Array(97).fill(null) }),
  ]) {
    const child = bridge();
    const result = child.adapter.snapshot();
    child.stdout.write(payload + "\n");
    child.close();
    assert.equal(await result, null);
  }
});

test("Windows kills a cancelled probe and ignores late data", async () => {
  const child = bridge();
  const controller = new AbortController();
  const result = child.adapter.press({ ...target, signal: controller.signal });
  controller.abort();
  child.send(snapshot);
  assert.equal(await result, false);
  assert.equal(child.killed, true);
  assert.equal(child.lines.length, 1);
  const fresh = bridge();
  assert.equal(
    await fresh.adapter.snapshot({ signal: controller.signal }),
    null,
  );
  assert.equal(fresh.command, undefined);
});

test("Windows bounds unresponsive helpers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = bridge();
  const result = child.adapter.matches(target);
  t.mock.timers.tick(1999);
  assert.equal(child.killed, true);
  assert.equal(await result, false);
});

// Send a real newline-delimited request. Stop just before the first desktop
// call so the test exercises the compiler and both directions of the pipe
// even on a runner with no active foreground window.
test(
  "Windows compiles the fixed UIA script offline",
  { skip: process.platform !== "win32" },
  async () => {
    const child = bridge();
    const pending = child.adapter.snapshot();
    child.close(1);
    await pending;
    const { file, args, options } = child.command;
    const line = child.lines[0];
    const source = args.at(-1);
    const firstDesktopCall = "$view = [ActiveWindow]::new($request.self)";
    assert.ok(source.includes(firstDesktopCall));
    const probe = source
      .replace(
        "$wpf =",
        "[Console]::Error.WriteLine('loading assemblies')\n$wpf =",
      )
      .replace(
        "Import-Module -Name",
        "[Console]::Error.WriteLine('loading utility module')\nImport-Module -Name",
      )
      .replace(
        "Add-Type -ReferencedAssemblies",
        "[Console]::Error.WriteLine('compiling')\nAdd-Type -ReferencedAssemblies",
      )
      .replace(
        "$line = [Console]::ReadLine()",
        "[Console]::Error.WriteLine('reading input')\n$line = [Console]::ReadLine()",
      )
      .replace(
        firstDesktopCall,
        `$writer.WriteLine([ActiveWindow].Name + ':' + $request.self)
exit 0`,
      );
    const result = spawnSync(file, [...args.slice(0, -1), probe], {
      ...options,
      stdio: "pipe",
      input: line + "\n",
      encoding: "utf8",
      timeout: process.env.CI ? 30_000 : 15_000,
    });
    assert.equal(
      result.status,
      0,
      [result.error?.code, result.stderr, result.stdout]
        .filter(Boolean)
        .join("\n"),
    );
    assert.equal(result.stdout.trim(), "ActiveWindow:" + process.pid);
  },
);

test("Windows checks for takeover after startup and before invocation", async () => {
  const child = bridge();
  let checks = 0;
  const result = child.adapter.press({
    ...target,
    async check() {
      checks++;
      throw Error("User moved the pointer");
    },
  });
  assert.equal(checks, 0);
  child.send(snapshot);
  assert.equal(await result, false);
  assert.equal(checks, 1);
  assert.equal(child.lines.length, 1);
});

test("Windows cannot proceed after cancellation during an async check", async () => {
  const child = bridge();
  const controller = new AbortController();
  const { promise, resolve } = Promise.withResolvers();
  const result = child.adapter.press({
    ...target,
    signal: controller.signal,
    check: () => promise,
  });
  child.send(snapshot);
  assert.equal(child.lines.length, 1);
  controller.abort();
  resolve(true);
  assert.equal(await result, false);
  assert.equal(child.lines.length, 1);
});

test("Windows accepts field, combobox, and listitem controls while rejecting edit", async () => {
  const child = bridge();
  const field = {
    ...control,
    id: "c".repeat(64),
    role: "field",
    name: "Search",
  };
  const combo = {
    ...control,
    id: "d".repeat(64),
    role: "combobox",
    name: "Country",
  };
  const itemRow = {
    ...control,
    id: "e".repeat(64),
    role: "listitem",
    name: "Tao",
  };
  const pending = child.adapter.snapshot();
  child.send({
    window,
    controls: [
      field,
      combo,
      itemRow,
      { ...control, id: "f".repeat(64), role: "edit", name: "Bad" },
    ],
  });
  child.close();
  assert.deepEqual(await pending, {
    window,
    controls: [field, combo, itemRow],
  });
});

test("persistent Windows worker reuses one helper process and respawns after timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const children = [];
  const adapter = createAdapter(
    () => {
      const child = new EventEmitter();
      child.exitCode = null;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.lines = [];
      child.stdin.on("data", (chunk) =>
        child.lines.push(chunk.toString().trim()),
      );
      child.kill = () => {
        child.killed = true;
        child.exitCode = 1;
        child.emit("close", 1);
      };
      child.send = (value) =>
        child.stdout.write(JSON.stringify(value) + "\r\n");
      children.push(child);
      return child;
    },
    { persistent: true },
  );

  // First snapshot + matching share the same spawned worker.
  const snap1 = adapter.snapshot();
  await new Promise(setImmediate);
  assert.equal(children.length, 1);
  children[0].send(snapshot);
  assert.deepEqual(await snap1, snapshot);

  const match1 = adapter.matches(target);
  await new Promise(setImmediate);
  assert.equal(children.length, 1);
  children[0].send(snapshot);
  assert.equal(await match1, true);

  // An inactive foreground returns null without killing the persistent worker.
  const snap2 = adapter.snapshot();
  await new Promise(setImmediate);
  assert.equal(children.length, 1);
  children[0].send(null);
  assert.equal(await snap2, null);

  // Timeout kills the hung worker, and a subsequent call respawns cleanly.
  const hung = adapter.matches(target);
  await new Promise(setImmediate);
  t.mock.timers.tick(1999);
  assert.equal(children[0].killed, true);
  assert.equal(await hung, false);

  const recovered = adapter.snapshot();
  await new Promise(setImmediate);
  assert.equal(children.length, 2);
  children[1].send(snapshot);
  assert.deepEqual(await recovered, snapshot);
  adapter.dispose();
  assert.equal(children[1].killed, true);
});

test("Windows adapter probe validates coordinates, queries single-point hits, and respects short warm timeouts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const children = [];
  const spawnMock = () => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.lines = [];
    child.stdin.on("data", (chunk) =>
      child.lines.push(chunk.toString().trim()),
    );
    child.kill = () => {
      child.killed = true;
      child.exitCode = 1;
      child.emit("close", 1);
    };
    child.send = (value) => child.stdout.write(JSON.stringify(value) + "\r\n");
    children.push(child);
    return child;
  };

  const single = createAdapter(spawnMock, { persistent: false });
  assert.equal(await single.probe({ x: NaN, y: 100 }), null);
  assert.equal(children.length, 0);

  const singleProbe = single.probe({ x: 500.4, y: 400.6 });
  await new Promise(setImmediate);
  assert.equal(children.length, 1);
  assert.deepEqual(JSON.parse(children[0].lines[0]), {
    self: process.pid,
    probe: true,
    x: 500,
    y: 401,
  });
  children[0].send(snapshot);
  children[0].exitCode = 0;
  children[0].emit("close", 0);
  assert.deepEqual(await singleProbe, snapshot);

  const warm = createAdapter(spawnMock, { persistent: true });
  t.after(() => warm.dispose());
  const first = warm.snapshot();
  await new Promise(setImmediate);
  children[1].send(snapshot);
  assert.deepEqual(await first, snapshot);

  const fastProbe = warm.probe({ x: 600, y: 400, timeoutMs: 100 });
  await new Promise(setImmediate);
  assert.equal(children.length, 2);
  assert.deepEqual(JSON.parse(children[1].lines[1]), {
    self: process.pid,
    probe: true,
    x: 600,
    y: 400,
  });
  children[1].send({ window, controls: [control] });
  assert.deepEqual(await fastProbe, { window, controls: [control] });

  const timedOut = warm.probe({ x: 600, y: 400, timeoutMs: 100 });
  await new Promise(setImmediate);
  t.mock.timers.tick(99);
  assert.equal(children[1].killed, undefined);
  t.mock.timers.tick(1);
  assert.equal(children[1].killed, true);
  assert.equal(await timedOut, null);
});

test("Windows press returns 'pointer' for pointerOnly buttons and preserves persistent worker", async (t) => {
  const children = [];
  const spawnMock = () => {
    const child = bridge();
    children.push(child);
    return child;
  };
  const single = createAdapter(spawnMock, { persistent: false });
  const singlePress = single.press(target);
  await new Promise(setImmediate);
  children[0].send({ window, controls: [control], pointerOnly: true });
  assert.equal(await singlePress, "pointer");
  assert.equal(
    children[0].lines.some((l) => l.includes("invoke")),
    false,
  );

  const warm = createAdapter(spawnMock, { persistent: true });
  t.after(() => warm.dispose());
  const warmPress = warm.press(target);
  await new Promise(setImmediate);
  children[1].send({ window, controls: [control], pointerOnly: true });
  assert.equal(await warmPress, "pointer");
  assert.equal(children[1].killed, undefined);
  assert.equal(
    children[1].lines.some((l) => l.includes("invoke")),
    false,
  );
});

test("windowsFocus trims maximized invisible borders when outer matches and visible encloses field", () => {
  const outer = { x: -8, y: -8, width: 1936, height: 1096 };
  const visible = { x: 0, y: 0, width: 1920, height: 1080 };
  const field = { id: "c".repeat(64), x: 100, y: 120, width: 200, height: 40 };

  const trimmed = windowsFocus({
    window,
    frame: { ...outer },
    outer,
    visible,
    field,
  });
  assert.deepEqual(trimmed.frame, visible);
  assert.deepEqual(trimmed.field, { ...field });

  const mismatch = windowsFocus({
    window,
    frame: { x: 0, y: 0, width: 800, height: 600 },
    outer,
    visible,
    field,
  });
  assert.deepEqual(mismatch.frame, { x: 0, y: 0, width: 800, height: 600 });

  const fieldOutside = windowsFocus({
    window,
    frame: { ...outer },
    outer,
    visible: { x: 500, y: 500, width: 400, height: 400 },
    field,
  });
  assert.deepEqual(fieldOutside.frame, outer);
});

test("persistent Windows worker supports warm handshake, close({ keepWarm }), ime, skeleton containers, and headless activation", async (t) => {
  const children = [];
  const spawnMock = () => {
    const child = bridge();
    children.push(child);
    return child;
  };
  const adapter = createAdapter(spawnMock, { persistent: true });
  t.after(() => adapter.dispose());

  // warm() handshake returns true and sets stats().ready
  const warmP = adapter.warm();
  await new Promise(setImmediate);
  assert.equal(JSON.parse(children[0].lines[0]).warm, true);
  children[0].send(true);
  assert.equal(await warmP, true);
  assert.equal(adapter.stats().ready, true);

  // close({ keepWarm: true }) keeps worker alive
  adapter.close({ keepWarm: true });
  assert.equal(children[0].killed, undefined);

  // ime() query returns boolean
  const imeP = adapter.ime();
  await new Promise(setImmediate);
  assert.equal(JSON.parse(children[0].lines[1]).ime, true);
  children[0].send(true);
  assert.equal(await imeP, true);

  // snapshot with mode="skeleton" includes container roles and childCount
  const skelP = adapter.snapshot({ mode: "skeleton" });
  await new Promise(setImmediate);
  const skelReq = JSON.parse(children[0].lines[2]);
  assert.equal(skelReq.mode, "skeleton");
  children[0].send({
    window,
    controls: [
      {
        id: "d".repeat(64),
        role: "panel",
        name: "Inspector",
        childCount: 5,
        x: 10,
        y: 10,
        width: 300,
        height: 400,
      },
    ],
  });
  const skel = await skelP;
  assert.equal(skel.controls[0].role, "panel");
  assert.equal(skel.controls[0].childCount, 5);

  // headless press permits checkbox/toggle and forwards headless:true
  const checkbox = {
    id: "e".repeat(64),
    role: "checkbox",
    name: "Auto Save",
    state: false,
    x: 40,
    y: 40,
    width: 24,
    height: 24,
  };
  const pressP = adapter.press({ window, control: checkbox, headless: true });
  await new Promise(setImmediate);
  const pressReq = JSON.parse(children[0].lines[3]);
  assert.equal(pressReq.headless, true);
  children[0].send({ window, controls: [checkbox] });
  await new Promise(setImmediate);
  children[0].send(true);
  assert.equal(await pressP, true);

  // close() without keepWarm terminates worker
  adapter.close();
  assert.equal(children[0].killed, true);
  assert.equal(adapter.stats().ready, false);
});

test("Windows UIA script penetrates UWP CoreWindow hosts and skips stale nodes", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const source = fs.readFileSync(
    path.join(__dirname, "../app/controls/windows.js"),
    "utf8",
  );
  const csharp = fs.readFileSync(
    path.join(__dirname, "../app/controls/windows-helper.cs"),
    "utf8",
  );
  assert.match(csharp, /req\.Add\(AutomationElement\.ClassNameProperty\)/);
  assert.match(csharp, /Windows\.UI\.Core\.CoreWindow/);
  assert.match(csharp, /bool CoreHost\(AutomationElement element\)/);
  assert.match(csharp, /!Allowed\(ancestor\) && !CoreHost\(ancestor\)/);
  assert.match(csharp, /catch \(ElementNotAvailableException\)/);
  assert.match(csharp, /Math\.Abs\(width - other\.width\) <= 1\.5/);
  assert.match(source, /if \(worker !== child\) return;/);
});

test("Windows accepts sub-pixel UWP DPI rect jitter while rejecting >= 2px drift", async () => {
  for (const method of ["matches", "press"]) {
    const child = bridge();
    const jittered = {
      ...control,
      x: control.x - 0.5,
      y: control.y + 0.25,
      width: control.width + 0.999939,
      height: control.height - 0.75,
    };
    const res = child.adapter[method]({
      ...target,
      check: async () => true,
    });
    child.send({ window, controls: [jittered] });
    if (method === "press") {
      await new Promise(setImmediate);
      assert.deepEqual(child.lines.slice(1), ["invoke"]);
      child.send(true);
    }
    child.close();
    assert.equal(await res, true);
  }
  for (const drift of [
    { x: control.x + 2 },
    { width: control.width + 2 },
    { y: control.y - 2 },
    { height: control.height + 2 },
  ]) {
    const child = bridge();
    const res = child.adapter.press(target);
    child.send({ window, controls: [{ ...control, ...drift }] });
    child.close();
    assert.equal(await res, false);
    assert.equal(child.lines.length, 1);
  }
});

test("stale close event from a killed worker never fails a newer worker request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const children = [];
  const adapter = createAdapter(
    () => {
      const child = new EventEmitter();
      child.exitCode = null;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.lines = [];
      child.stdin.on("data", (chunk) =>
        child.lines.push(chunk.toString().trim()),
      );
      // Simulate delayed OS close arriving after the next worker is already spawned.
      child.kill = () => {
        child.killed = true;
      };
      child.send = (value) =>
        child.stdout.write(JSON.stringify(value) + "\r\n");
      children.push(child);
      return child;
    },
    { persistent: true },
  );
  t.after(() => adapter.dispose());

  const first = adapter.snapshot();
  await new Promise(setImmediate);
  assert.equal(children.length, 1);
  t.mock.timers.tick(4800);
  assert.equal(children[0].killed, true);
  assert.equal(await first, null);

  const second = adapter.snapshot();
  await new Promise(setImmediate);
  assert.equal(children.length, 2);

  // Delayed close from killed child1 must be ignored by child2.
  children[0].exitCode = 1;
  children[0].emit("close", 1);
  await new Promise(setImmediate);
  assert.equal(children[1].killed, undefined);

  children[1].send(snapshot);
  assert.deepEqual(await second, snapshot);
});

test("cold persistent snapshot waits up to 4800ms before timing out", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const children = [];
  const adapter = createAdapter(
    () => {
      const child = new EventEmitter();
      child.exitCode = null;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.kill = () => {
        child.killed = true;
        child.exitCode = 1;
        child.emit("close", 1);
      };
      child.send = (value) =>
        child.stdout.write(JSON.stringify(value) + "\r\n");
      children.push(child);
      return child;
    },
    { persistent: true },
  );
  t.after(() => adapter.dispose());

  const slowCold = adapter.snapshot();
  await new Promise(setImmediate);
  t.mock.timers.tick(2200);
  assert.equal(children[0].killed, undefined);
  children[0].send(snapshot);
  assert.deepEqual(await slowCold, snapshot);

  // Cold timeout after drop still fires at 4800ms.
  adapter.dispose();
  const hungCold = adapter.snapshot();
  await new Promise(setImmediate);
  t.mock.timers.tick(4799);
  assert.equal(children[1].killed, undefined);
  t.mock.timers.tick(1);
  assert.equal(children[1].killed, true);
  assert.equal(await hungCold, null);
});

test("native OpenskyHelper.exe adapter launches directly without secrets and accepts large capture payloads", async (t) => {
  let command;
  const child = new EventEmitter();
  child.exitCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.lines = [];
  child.stdin.on("data", (chunk) => child.lines.push(chunk.toString().trim()));
  child.kill = () => {
    child.killed = true;
    child.exitCode = 1;
    child.emit("close", 1);
  };
  const helperPath = "C:\\fake\\helper\\OpenskyHelper.exe";
  const adapter = createAdapter(
    (file, args, options) => {
      command = { file, args, options };
      return child;
    },
    { persistent: true, helperPath },
  );
  t.after(() => adapter.dispose());

  assert.equal(adapter.stats().native, true);
  const bigImage = "data:image/jpeg;base64," + "A".repeat(128 * 1024);
  const shotPromise = adapter.capture({
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    maxDim: 1440,
    quality: 78,
    format: "jpeg",
  });
  await new Promise(setImmediate);
  assert.equal(command.file, helperPath);
  assert.deepEqual(command.args, []);
  assert.equal(command.options.env.OPENAI_API_KEY, undefined);
  assert.equal(command.options.env.OPENSKY_CUSTOM_API_KEY, undefined);
  assert.deepEqual(JSON.parse(child.lines[0]), {
    self: process.pid,
    capture: true,
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    maxDim: 1440,
    quality: 78,
    format: "jpeg",
  });
  child.stdout.write(
    JSON.stringify({ image: bigImage, width: 1440, height: 810 }) + "\n",
  );
  assert.deepEqual(await shotPromise, {
    image: bigImage,
    width: 1440,
    height: 810,
  });

  // Malformed capture payloads are rejected.
  const badPromise = adapter.capture({ x: 0, y: 0, width: 100, height: 100 });
  await new Promise(setImmediate);
  child.stdout.write(
    JSON.stringify({ image: "http://evil", width: 100, height: 100 }) + "\n",
  );
  assert.equal(await badPromise, null);
});

test(
  "real OpenskyHelper.exe warms quickly and captures screen frames",
  { skip: process.platform !== "win32" },
  async (t) => {
    const { resolveHelperExe } = require("../app/controls/windows");
    const helperPath = resolveHelperExe();
    if (!helperPath) return t.skip("OpenskyHelper.exe not built yet");
    const adapter = createAdapter(undefined, { persistent: true, helperPath });
    t.after(() => adapter.dispose());
    const warmLimit = process.env.CI ? 12000 : 1500;
    const start = performance.now();
    let warmed = await adapter.warm(undefined, { timeoutMs: warmLimit });
    if (!warmed && process.env.CI) {
      await new Promise((r) => setTimeout(r, 200));
      warmed = await adapter.warm(undefined, { timeoutMs: warmLimit });
    }
    const warmMs = performance.now() - start;
    assert.equal(warmed, true);
    assert.ok(
      warmMs < warmLimit,
      `Expected warm < ${warmLimit}ms, got ${warmMs}ms`,
    );
    // Guard against headless/CI sessions with no interactive desktop.
    const shot = await adapter.capture({
      x: 0,
      y: 0,
      width: 64,
      height: 64,
      format: "jpeg",
    });
    if (shot !== null) {
      assert.match(shot.image, /^data:image\/jpeg;base64,/);
      assert.equal(shot.width, 64);
      assert.equal(shot.height, 64);
    }
  },
);

test("windows-helper.cs guards elevated PIDs, invalid rects, non-maximized DWM bounds, and caches RuntimeId", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const csharp = fs.readFileSync(
    path.join(__dirname, "../app/controls/windows-helper.cs"),
    "utf8",
  );
  assert.match(csharp, /PROCESS_QUERY_LIMITED_INFORMATION/);
  assert.match(csharp, /GetProcessTimes/);
  assert.match(
    csharp,
    /Double\.IsNaN\(value\) && !Double\.IsInfinity\(value\)/,
  );
  assert.match(csharp, /public static bool VisibleBounds\(/);
  assert.doesNotMatch(csharp, /IsZoomed\(/);
  assert.match(csharp, /req\.Add\(AutomationElement\.RuntimeIdProperty\)/);
  assert.match(
    csharp,
    /GetCachedPropertyValue\(AutomationElement\.RuntimeIdProperty, true\)/,
  );
  assert.match(csharp, /LargeObjectHeapCompactionMode\.CompactOnce/);
  assert.match(csharp, /static byte\[\] CropBgra\(/);
  assert.match(csharp, /static byte\[\] UpscaleBgra2x\(/);
  assert.match(csharp, /InterpolationMode\.HighQualityBicubic/);
  assert.match(csharp, /static void MergeTileWords\(/);
  assert.match(csharp, /static SHA256 sharedSha;/);
  assert.match(csharp, /static string ToHexLower\(/);
  assert.match(
    csharp,
    /static readonly CacheRequest SharedCache = BuildCacheRequest\(\);/,
  );
});

test("adapter.ocr validates WinRT OCR word boxes cleanly", async (t) => {
  const child = new EventEmitter();
  child.exitCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.lines = [];
  child.stdin.on("data", (chunk) => child.lines.push(chunk.toString().trim()));
  child.kill = () => {
    child.killed = true;
    child.exitCode = 1;
    child.emit("close", 1);
  };
  const adapter = createAdapter(() => child, {
    persistent: true,
    helperPath: "C:\\fake\\helper\\OpenskyHelper.exe",
  });
  t.after(() => adapter.dispose());
  const p = adapter.ocr({ width: 100, height: 40, bgra: "AAAA" });
  await new Promise(setImmediate);
  assert.deepEqual(JSON.parse(child.lines[0]), {
    self: process.pid,
    ocr: true,
    width: 100,
    height: 40,
    bgra: "AAAA",
  });
  child.stdout.write(
    JSON.stringify([
      {
        text: "Save",
        confidence: 0.95,
        rect: { left: 10, top: 5, right: 50, bottom: 25 },
        flags: 2,
      },
      { text: "bad", rect: { left: 20, top: 5, right: 10, bottom: 25 } },
    ]) + "\n",
  );
  assert.deepEqual(await p, [
    {
      text: "Save",
      confidence: 0.95,
      rect: { left: 10, top: 5, right: 50, bottom: 25 },
      flags: 2,
    },
  ]);
});

test("Windows setValue handshakes cleanly in single and persistent modes and rejects non-fields", async (t) => {
  const field = {
    ...control,
    id: "c".repeat(64),
    role: "field",
    name: "Address",
  };
  const fieldSnap = { window, controls: [field] };

  // Non-field roles are rejected without spawning.
  const rejected = bridge();
  assert.equal(
    await rejected.adapter.setValue({
      window,
      control,
      text: "hello",
    }),
    false,
  );
  assert.equal(rejected.command, undefined);

  // Single mode happy path.
  const single = bridge();
  let checks = 0;
  const singleResult = single.adapter.setValue({
    window,
    control: field,
    text: "hello",
    check: async () => {
      checks++;
      return true;
    },
  });
  assert.deepEqual(single.lines.map(JSON.parse), [
    {
      self: process.pid,
      window,
      controlId: field.id,
      x: -229,
      y: 68,
      press: false,
      setValue: true,
      headless: true,
    },
  ]);
  single.send(fieldSnap);
  await new Promise(setImmediate);
  assert.equal(checks, 1);
  assert.deepEqual(JSON.parse(single.lines[1]), {
    cmd: "setvalue",
    text: "hello",
  });
  single.send(true);
  single.close();
  assert.equal(await singleResult, true);

  // Persistent mode happy path.
  const child = new EventEmitter();
  child.exitCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.lines = [];
  child.stdin.on("data", (chunk) => child.lines.push(chunk.toString().trim()));
  child.kill = () => {
    child.killed = true;
    child.exitCode = 1;
    child.emit("close", 1);
  };
  const adapter = createAdapter(() => child, {
    persistent: true,
    helperPath: "C:\\fake\\helper\\OpenskyHelper.exe",
  });
  t.after(() => adapter.dispose());
  const persistentResult = adapter.setValue({
    window,
    control: field,
    text: "world",
    check: async () => true,
  });
  await new Promise(setImmediate);
  child.stdout.write(JSON.stringify(fieldSnap) + "\n");
  await new Promise(setImmediate);
  assert.deepEqual(JSON.parse(child.lines[1]), {
    cmd: "setvalue",
    text: "world",
  });
  child.stdout.write("true\n");
  assert.equal(await persistentResult, true);
  assert.equal(child.killed, undefined);
});

test("Windows persistent worker keeps pipe healthy after pointerOnly reply for setValue and press", async (t) => {
  const field = {
    ...control,
    id: "d".repeat(64),
    role: "field",
    name: "Search",
  };
  const spawns = [];
  const child = new EventEmitter();
  child.exitCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.lines = [];
  child.stdin.on("data", (chunk) => child.lines.push(chunk.toString().trim()));
  child.kill = () => {
    child.killed = true;
    child.exitCode = 1;
    child.emit("close", 1);
  };
  const adapter = createAdapter(
    () => {
      spawns.push(child);
      return child;
    },
    {
      persistent: true,
      helperPath: "C:\\fake\\helper\\OpenskyHelper.exe",
    },
  );
  t.after(() => adapter.dispose());

  // 1. setValue returns pointerOnly: no ack written, worker stays alive.
  const sv = adapter.setValue({
    window,
    control: field,
    text: "abc",
    check: async () => true,
  });
  await new Promise(setImmediate);
  child.stdout.write(
    JSON.stringify({ window, controls: [field], pointerOnly: true }) + "\n",
  );
  assert.equal(await sv, "pointer");
  assert.equal(child.lines.length, 1);

  // 2. press returns pointerOnly: no ack written, worker stays alive.
  const pr = adapter.press({
    window,
    control,
    headless: true,
    check: async () => true,
  });
  await new Promise(setImmediate);
  child.stdout.write(
    JSON.stringify({ window, controls: [control], pointerOnly: true }) + "\n",
  );
  assert.equal(await pr, "pointer");
  assert.equal(child.lines.length, 2);

  // 3. Follow-up snapshot reuses the exact same healthy worker process.
  const snap = adapter.snapshot();
  await new Promise(setImmediate);
  child.stdout.write(JSON.stringify({ window, controls: [control] }) + "\n");
  assert.deepEqual(await snap, { window, controls: [control] });
  assert.equal(spawns.length, 1);
  assert.equal(child.killed, undefined);
});

test("Windows adapter trim skips cold spawn and sends trim request to warm worker", async (t) => {
  let spawns = 0;
  const child = new EventEmitter();
  child.exitCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.lines = [];
  child.stdin.on("data", (chunk) => child.lines.push(chunk.toString().trim()));
  child.kill = () => {
    child.killed = true;
    child.exitCode = 1;
    child.emit("close", 1);
  };
  const adapter = createAdapter(
    () => {
      spawns++;
      return child;
    },
    {
      persistent: true,
      helperPath: "C:\\fake\\helper\\OpenskyHelper.exe",
    },
  );
  t.after(() => adapter.dispose());

  // Cold worker: trim does nothing and does not spawn a process.
  assert.equal(await adapter.trim(), false);
  assert.equal(spawns, 0);

  // Warm worker first.
  const wp = adapter.warm();
  await new Promise(setImmediate);
  child.stdout.write("true\n");
  assert.equal(await wp, true);
  assert.equal(spawns, 1);

  // Now trim sends { self, trim: true } to the live worker.
  const tp = adapter.trim();
  await new Promise(setImmediate);
  assert.deepEqual(JSON.parse(child.lines[1]), {
    self: process.pid,
    trim: true,
  });
  child.stdout.write("true\n");
  assert.equal(await tp, true);
  assert.equal(spawns, 1);
});
