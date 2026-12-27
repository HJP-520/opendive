const test = require("node:test");
const assert = require("node:assert/strict");
const {
  pointerMode,
  movedDuringAction,
  watchMovement,
  alignWindowsPointer,
  windowsTyping,
  typeWindowsText,
  waitForApprovalRelease,
  waitForEnterRelease,
} = require("../app/input-guard");

const point = (x, y = 0) => ({ x, y });

test("Windows gamepad state cannot masquerade as typing or mask real keys", () => {
  const held = new Set();
  const state = (vk) => (held.has(vk) ? -32768 : 0);
  for (let vk = 0xc3; vk <= 0xda; vk++) held.add(vk);
  assert.equal(windowsTyping(state), false);
  for (const key of [8, 13, 16, 27, 65, 0xc0, 0xdb, 0xde]) {
    held.add(key);
    assert.equal(windowsTyping(state), true);
    held.delete(key);
  }
  assert.equal(
    windowsTyping(() => 1),
    false,
  );
});

test("Windows types one Unicode code point per turn with a fresh check", async () => {
  const text = "hello 123\n你好🌐!";
  const events = [];
  await typeWindowsText(
    text,
    { active: () => 1n, type: (value) => events.push(value) },
    () => events.push("check"),
    (ms) => events.push(ms),
    1n,
  );
  assert.deepEqual(
    events,
    [...text].flatMap((c) => ["check", c, 15]),
  );
});

test("typeWindowsText normalizes CRLF to a single LF before typing", async () => {
  const typed = [];
  await typeWindowsText(
    "a\r\nb",
    { active: () => 1n, type: (value) => typed.push(value) },
    () => {},
    () => {},
    1n,
  );
  assert.deepEqual(typed, ["a", "\n", "b"]);
});

test("Stop or takeover during a Windows typing pause prevents further input", async () => {
  for (const reason of ["Cancelled", "You took control"]) {
    const typed = [];
    const driver = { active: () => 1n, type: (value) => typed.push(value) };
    let stopped = false;
    const check = async () => {
      if (stopped) throw Error(reason);
    };
    await assert.rejects(
      typeWindowsText(
        "abc",
        driver,
        check,
        async () => {
          await Promise.resolve();
          stopped = true;
        },
        1n,
      ),
      { message: reason },
    );
    assert.deepEqual(typed, ["a"]);
  }
});

test("Windows never sends the rest of a string to another window", async () => {
  for (const next of [2n, null]) {
    const typed = [];
    let active = 1n;
    const driver = { active: () => active, type: (value) => typed.push(value) };
    await assert.rejects(
      typeWindowsText(
        "abc",
        driver,
        () => {},
        () => {
          active = next;
        },
        1n,
      ),
      /target changed/,
    );
    assert.deepEqual(typed, ["a"]);
  }
  for (const target of [null, undefined, 1n]) {
    const driver = { active: () => 2n, type: assert.fail };
    await assert.rejects(
      typeWindowsText("abc", driver, () => {}, assert.fail, target),
      /target changed/,
    );
  }
});

function keySamples(waitForRelease, samples, { interruptAt, stopAt } = {}) {
  const controller = new AbortController();
  let index = 0,
    elapsed = 0;
  const held = (key) =>
    samples[Math.min(index, samples.length - 1)].includes(key) ? -32768 : 0;
  return {
    held,
    elapsed: () => elapsed,
    run: () =>
      waitForRelease(held, {
        signal: controller.signal,
        interrupted: () => index === interruptAt,
        now: () => elapsed,
        delay: async (ms) => {
          elapsed += ms;
          if (++index === stopAt) controller.abort();
        },
      }),
  };
}

const approvalKeys = (samples, options) =>
  keySamples(waitForApprovalRelease, samples, options);
const enterKeys = (samples, options) =>
  keySamples(waitForEnterRelease, samples, options);

test("Windows waits for the approval keys to lift before allowing input", async () => {
  const chord = [13, 16, 17, 0xa0, 0xa3];
  const keys = approvalKeys([...Array(12).fill(chord), [17, 0xa3], []]);
  assert(windowsTyping(keys.held));
  await keys.run();
  assert(keys.elapsed() > 85);
  assert(!windowsTyping(keys.held));
  const released = approvalKeys([[]]);
  await released.run();
  assert.equal(released.elapsed(), 0);
});

test("Windows rejects other input, a fresh modifier or re-pressed Enter during approval", async () => {
  for (const key of [1, 2, 4, 5, 6, 13, 18, 27, 65, 0xa1, 0xa3]) {
    const keys = approvalKeys([[13, 16, 17], [16, 17], [16, 17, key], []]);
    await assert.rejects(keys.run(), /You took control/);
  }
  const changed = approvalKeys([[16], [16], []], { interruptAt: 1 });
  await assert.rejects(changed.run(), /You took control/);
});

test("Windows fails closed on a stuck approval shortcut or Stop", async () => {
  const stuck = approvalKeys([[13, 16, 17]]);
  await assert.rejects(stuck.run(), /You took control/);
  assert.equal(stuck.elapsed(), 600);
  const stopped = approvalKeys([[13], []], { stopAt: 1 });
  await assert.rejects(stopped.run(), { name: "AbortError" });
});

test("Windows waits for the submitting Enter to lift alone", async () => {
  const keys = enterKeys([[13], [13], [13], []]);
  await keys.run();
  assert(keys.elapsed() > 0);
  const released = enterKeys([[]]);
  await released.run();
  assert.equal(released.elapsed(), 0);
});

test("Windows pauses typed commands on another key, focus change, pointer input, Stop or a stuck Enter", async () => {
  for (const key of [1, 2, 4, 5, 6, 16, 17, 18, 27, 65]) {
    const keys = enterKeys([[13], [13, key], []]);
    await assert.rejects(keys.run(), /You took control/);
  }
  const focus = enterKeys([[13], [13], []], { interruptAt: 2 });
  await assert.rejects(focus.run(), /You took control/);
  const stopped = enterKeys([[13], [13], []], { stopAt: 1 });
  await assert.rejects(stopped.run(), { name: "AbortError" });
  const stuck = enterKeys([[13]]);
  await assert.rejects(stuck.run(), /You took control/);
  assert.equal(stuck.elapsed(), 600);
});

test("pointer modes have bounded defaults even with malformed preferences", () => {
  for (const mode of [
    null,
    undefined,
    "",
    "off",
    "constructor",
    ["controller"],
    999,
  ]) {
    assert.equal(pointerMode(mode, "win32"), "standard");
    assert.equal(pointerMode(mode, "darwin"), "sensitive");
    assert.equal(pointerMode(mode, "linux"), "sensitive");
  }
  assert.equal(pointerMode("controller", "win32"), "controller");
});

test("action drift is relative to the target, including diagonal movement", () => {
  for (const [mode, limit] of [
    ["sensitive", 5],
    ["standard", 10],
    ["controller", 16],
  ]) {
    const target = point(-20, 80);
    for (let x = 0; x <= limit; x++)
      assert.equal(movedDuringAction(mode, target, point(x - 20, 80)), false);
    assert.equal(movedDuringAction(mode, target, point(limit - 20, 81)), true);
    assert.equal(movedDuringAction(mode, target, point(-20, 79 - limit)), true);
  }
});

test("standard and sensitive ignore brief bumps and require 1s of continuous movement", () => {
  for (const [mode, limit] of [
    ["standard", 10],
    ["sensitive", 6],
  ]) {
    const moved = watchMovement(mode);
    assert.equal(moved(point(0), 0), false);
    // Small moves within tolerance do not start the takeover timer.
    for (let i = 1; i <= limit; i++)
      assert.equal(moved(point(i), 45 * i), false);
    // Exceeding tolerance starts the streak, which resets if the pointer pauses >250ms.
    assert.equal(moved(point(limit + 20), 600), false);
    assert.equal(moved(point(limit + 20), 800), false);
    assert.equal(moved(point(limit + 20), 900), false);
    // Continuous movement for >=1000ms triggers takeover.
    let x = limit + 40;
    assert.equal(moved(point(x), 1000), false);
    for (let t = 1045; t < 2000; t += 45) {
      x += 5;
      assert.equal(moved(point(x), t), false);
    }
    assert.equal(moved(point(x + 5), 2000), true);
  }
});

test("pauses in the middle reset the 1s continuous-movement takeover timer", () => {
  const moved = watchMovement("standard");
  moved(point(0), 0);
  let x = 25;
  for (let t = 45; t <= 600; t += 45) {
    x += 5;
    assert.equal(moved(point(x), t), false);
  }
  // Idle for 300ms breaks the streak.
  assert.equal(moved(point(x), 900), false);
  // Resuming from x requires a fresh 1000ms continuous streak.
  assert.equal(moved(point(x + 20), 945), false);
  for (let t = 990; t <= 1900; t += 45) {
    x += 5;
    assert.equal(moved(point(x + 20), t), false);
  }
  assert.equal(moved(point(x + 25), 1945), true);
});

test("Controller tolerates slow drift while waiting but stops at the outer limit", () => {
  const moved = watchMovement("controller");
  for (let i = 0; i <= 64; i++) assert.equal(moved(point(i), 45 * i), false);
  assert.equal(moved(point(65), 45 * 65), true);
});

test("Controller ignores brief jumps and catches 1s continuous movement", () => {
  const jump = watchMovement("controller");
  jump(point(0), 0);
  assert.equal(jump(point(17), 10000), false);
  assert.equal(jump(point(17), 10300), false);

  const sustained = watchMovement("controller");
  sustained(point(0), 0);
  let y = 25;
  for (let t = 45; t < 1045; t += 45) {
    y += 5;
    assert.equal(sustained(point(y), t), false);
  }
  assert.equal(sustained(point(y + 5), 1045), true);
});

test("Windows realigns tolerated drift in physical coordinates and fails closed on a miss", () => {
  const target = point(-500, 300);
  const screen = {
    dipToScreenPoint: ({ x, y }) => point(x * 2, y * 2),
    getCursorScreenPoint: () => target,
  };
  const moves = [];
  const move = (p) => moves.push(p);
  alignWindowsPointer(target, { ...target }, screen, move);
  assert.deepEqual(moves, []);
  alignWindowsPointer(target, point(-494, 300), screen, move);
  assert.deepEqual(moves, [point(-1000, 600)]);
  screen.getCursorScreenPoint = () => point(-493, 300);
  assert.throws(
    () => alignWindowsPointer(target, point(-494, 300), screen, move),
    /off target/,
  );
});

test("Windows retries transient stick drift once and requires an exact final cursor position", () => {
  const target = point(-500, 300);
  for (const [mode, offset, finalOffset, attempts, ok] of [
    ["controller", 1, 0, 2, true],
    ["controller", 16, 0, 2, true],
    ["controller", 16, 1, 2, false],
    ["controller", 17, 0, 1, false],
    ["standard", 10, 0, 2, true],
    ["standard", 11, 0, 1, false],
    ["sensitive", 6, 0, 1, false],
  ]) {
    const moves = [];
    const screen = {
      dipToScreenPoint: ({ x, y }) => point(2 * x, 2 * y),
      getCursorScreenPoint: () =>
        point(target.x + (moves.length === 1 ? offset : finalOffset), target.y),
    };
    const click = () =>
      alignWindowsPointer(
        target,
        point(-499, 300),
        screen,
        (p) => moves.push(p),
        mode,
      );
    if (ok) assert.doesNotThrow(click);
    else assert.throws(click, /off target/);
    assert.deepEqual(moves, Array(attempts).fill(point(-1000, 600)));
  }
});

test("Windows ISO/OEM character keys (0xdf, 0xe2) trigger typing while 0xe0/0xe1 do not", () => {
  assert.equal(
    windowsTyping((vk) => (vk === 0xdf ? -32768 : 0)),
    true,
  );
  assert.equal(
    windowsTyping((vk) => (vk === 0xe2 ? -32768 : 0)),
    true,
  );
  assert.equal(
    windowsTyping((vk) => (vk === 0xe0 ? -32768 : 0)),
    false,
  );
  assert.equal(
    windowsTyping((vk) => (vk === 0xe1 ? -32768 : 0)),
    false,
  );
});
