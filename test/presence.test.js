const test = require("node:test");
const assert = require("node:assert/strict");
const { Presence, entries, beside } = require("../app/presence");

const tr = (text) => text;
const ids = (state) =>
  entries({
    tr,
    keys: ["Ctrl", "Space"],
    updates: true,
    settings: true,
    listening: false,
    ...state,
  })
    .filter((item) => !item.line)
    .map((item) => item.id);

test("the menu offers what makes sense now, and always a way out", () => {
  assert.deepEqual(ids(), ["show", "listen", "settings", "updates", "quit"]);
  // Stop comes first while something happens, and once.
  assert.deepEqual(ids({ busy: true }), [
    "stop",
    "show",
    "settings",
    "updates",
    "quit",
  ]);
  assert.deepEqual(ids({ listening: true }).slice(0, 2), ["show", "stop"]);
  // Without voice there's nothing to start. A fix leads.
  assert.deepEqual(
    ids({ listening: undefined, fix: { id: "mic", label: "Turn on" } }),
    ["mic", "show", "settings", "updates", "quit"],
  );
  assert.deepEqual(
    ids({ listening: undefined, updates: false, settings: false }),
    ["show", "quit"],
  );
});

test("the menu page can only pick something it was offered", () => {
  const chosen = [];
  const menu = {
    state: () => ({ tr, keys: [] }),
    choose: (id) => chosen.push(id),
  };
  for (const id of ["listen", "stop", "constructor", "quit"])
    Presence.prototype.pick.call(menu, id);
  assert.deepEqual(chosen, ["quit"]);
});

test("the menu opens next to its icon and stays on that screen", () => {
  const size = { width: 250, height: 300 };
  const screen = (x, workY, workHeight) => () => ({
    bounds: { x, y: 0, width: 1440, height: 900 },
    workArea: { x, y: workY, width: 1440, height: workHeight },
  });
  // Under the menu bar on a Mac, also in the corner of a second display.
  assert.deepEqual(
    beside({ x: 700, y: 0, width: 30, height: 24 }, size, screen(0, 25, 875)),
    { x: 590, y: 30, ...size },
  );
  assert.equal(
    beside(
      { x: 2850, y: 0, width: 30, height: 24 },
      size,
      screen(1440, 25, 875),
    ).x,
    2880 - 250 - 10,
  );
  // Above the taskbar on Windows.
  const above = beside(
    { x: 1300, y: 860, width: 24, height: 40 },
    size,
    screen(0, 0, 852),
  );
  assert(above.y + size.height <= 852 - 10);
});

test("beside falls back to cursor anchor when Windows 11 overflow tray icon bounds are empty", () => {
  const size = { width: 250, height: 300 };
  const screen = () => ({
    bounds: { x: 0, y: 0, width: 1440, height: 900 },
    workArea: { x: 0, y: 0, width: 1440, height: 852 },
  });
  const placed = beside({ x: 0, y: 0, width: 0, height: 0 }, size, screen, {
    x: 1200,
    y: 840,
  });
  assert.equal(placed.x, 1200 - 125);
  assert.equal(placed.y, 840 - 300 - 10);
});

test("Presence.open routes through choose('show')", () => {
  const chosen = [];
  const p = { choose: (id) => chosen.push(id) };
  Presence.prototype.open.call(p);
  assert.deepEqual(chosen, ["show"]);
});

test("Presence uses setTaskbar callback in 'both' mode without keeping an extra anchor window", () => {
  const calls = [];
  let destroyed = false;
  const ctx = {
    setTaskbar: (on) => calls.push(on),
    anchor: { destroy: () => (destroyed = true) },
    tray: {},
    taskbar: () => calls.push("anchor"),
    tasks: () => calls.push("tasks"),
    refresh: () => {},
  };
  if (process.platform === "win32") {
    Presence.prototype.apply.call(ctx, "both");
    assert.deepEqual(calls, [true, "tasks"]);
    assert.equal(destroyed, true);
    assert.equal(ctx.anchor, null);
  }
});
