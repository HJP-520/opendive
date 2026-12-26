const test = require("node:test");
const assert = require("node:assert/strict");
const { validate } = require("../app/commands");
const { Guard, needsReview } = require("../app/controls/guard");
const { controlMap, hints, hit, cleanName } = require("../app/controls/map");
const { Access } = require("../app/controls/platform");
const { saveConfig, reviewModes } = require("../app/providers");
const bounds = { x: 0, y: 0, width: 1200, height: 800 };
const click = { action: "click", x: 500, y: 500 };
const button = {
  id: "local-only-id",
  role: "button",
  name: "Search",
  x: 550,
  y: 380,
  width: 100,
  height: 40,
};
const view = (...controls) => ({ window: "private-window", controls });
const noop = async () => {};
function setup({
  snapshot = () => view(button),
  screen = [],
  allow = true,
  press = () => true,
  matches = () => true,
  reviewMode,
} = {}) {
  const events = [];
  const guard = new Guard({
    bounds: () => bounds,
    access: new Access(
      {
        snapshot,
        press: (arg) => {
          events.push("press");
          return press(arg);
        },
        matches: (arg) => {
          events.push("matches");
          return matches(arg);
        },
      },
      120,
    ),
    read: async () => screen.shift() ?? "before",
    patchMatches: (a, b) => a === b,
    approve: async (proposal) => {
      events.push("ask");
      return typeof allow === "function" ? allow(proposal) : allow;
    },
    showLabel: (s) => events.push(s),
    delay: noop,
    reviewMode,
  });
  return { guard, events };
}

test("only named, in-bounds controls are eligible and native identities stay private", () => {
  const list = controlMap(
    view(
      button,
      { ...button, role: "input" },
      { ...button, x: -2 },
      { ...button, height: Infinity },
      { ...button, name: "hello@example.net" },
    ),
    bounds,
  );
  assert.equal(list.length, 1);
  assert.equal(hit(list, 500, 500).target.control, button);
  assert.equal(hit([...list, ...list], 500, 500), null);
  assert.match(hints(list), /\["button","Search",500,500\]/);
  assert.doesNotMatch(hints(list), /private-window|local-only-id|example/);
  for (const s of [
    "user@test.org",
    "secret",
    "sk-private",
    "Bearer abc",
    "otp code",
    "a\nDelete",
    "123 456 789",
    "https://example.org",
    "\u202Etxt",
    "x".repeat(97),
  ])
    assert.equal(cleanName(s), "");
  assert.equal(cleanName("  검색  "), "검색");
});
test("sharing is explicit, and changing a custom destination revokes it", () => {
  const prefs = {
    provider: "custom",
    model: "vision",
    baseUrl: "https://one.example/v1",
    key: "",
    preferences: "",
  };
  const initial = saveConfig({}, prefs, {}, {});
  assert.equal(initial.shareControls, false);
  const consent = saveConfig(
    initial,
    { ...prefs, shareControls: true },
    {},
    {},
  );
  assert.equal(consent.shareControls, true);
  assert.equal(
    saveConfig(
      consent,
      { ...prefs, baseUrl: "https://two.example/v1", shareControls: true },
      {},
      {},
    ).shareControls,
    false,
  );
  assert.equal(
    saveConfig(
      consent,
      { ...prefs, provider: "chatgpt", model: "vision" },
      {},
      {},
    ).shareControls,
    false,
  );
});
test("local detection starts with no wait for the helper, labels are optional", async () => {
  let release;
  const { guard } = setup({
    snapshot: () => new Promise((resolve) => (release = resolve)),
  });
  assert.equal(await guard.observe("before"), "");
  release(view(button));
  const hint = guard.observe("before", true);
  release(view(button));
  assert.match(await hint, /Search/);
  const stale = guard.observe("before", true);
  guard.reset();
  release(view(button));
  assert.equal(await stale, "");
});
test("exact local pointing rechecks identity and never presses a button", async () => {
  const { guard, events } = setup();
  assert.equal(await guard.point("Point to the search button."), true);
  assert.deepEqual(events, [
    "matches",
    { action: "label", x: 500, y: 500, text: "search button" },
  ]);
  for (const args of [
    { snapshot: () => view(button, button) },
    { matches: () => false },
    { snapshot: () => null },
  ]) {
    const { guard, events } = setup(args);
    assert.equal(await guard.point("Highlight search"), false);
    assert(!events.includes("press"));
  }
});
test("Chinese pointing marks a unique button locally and checks its identity", async () => {
  for (const [language, input, name, label] of [
    ["auto", "指出静音按钮", "静音", "静音按钮"],
    ["zh", "請指出靜音按鈕。", "靜音", "靜音按鈕"],
    ["zh-Hans", "指出搜尋按鈕", "搜尋", "搜尋按鈕"],
    ["zh-Hant", "请指出 Search 按钮！", "Search", "Search按钮"],
  ]) {
    const { guard, events } = setup({
      snapshot: () => view({ ...button, name }),
    });
    assert.equal(await guard.point(input, language), true);
    assert.deepEqual(events, [
      "matches",
      { action: "label", x: 500, y: 500, text: label },
    ]);
  }
});
test("Chinese pointing leaves ambiguous, stale and compound requests alone", async () => {
  const mute = { ...button, name: "静音" };
  for (const args of [
    { snapshot: () => view(mute, { ...mute, id: "other" }) },
    { snapshot: () => view(mute, { ...button, name: "静音按钮" }) },
    { snapshot: () => view({ ...mute, role: "link" }) },
    { snapshot: () => view({ ...mute, name: "取消静音" }) },
    { snapshot: () => view(mute), matches: () => false },
  ]) {
    const { guard, events } = setup(args);
    assert.equal(await guard.point("指出静音按钮"), false);
    assert(events.every((event) => event === "matches"));
  }
  let reads = 0;
  const { guard } = setup({
    snapshot: () => {
      reads++;
      return view(mute);
    },
  });
  for (const input of [
    "指出按钮",
    "指出静音按钮，然后点击",
    "指出静音按钮再指出取消按钮",
    "指出靜音然後點擊退出按鈕",
    "指出" + "名".repeat(95) + "按钮",
    "点击静音按钮",
  ])
    assert.equal(await guard.point(input), false);
  assert.equal(await guard.point("指出静音按钮", "fr"), false);
  assert.equal(reads, 0);
});
test("centered navigation buttons require approval before native activation", async () => {
  const { guard, events } = setup({ screen: ["before", "after"] });
  await guard.observe("before");
  assert.deepEqual(await guard.before(click, noop), {
    pressed: true,
    hands: { clicks: null, strokes: null },
  });
  assert.deepEqual(events, ["ask", "press"]);
  assert.match(await guard.after(click, false), /screen changed/);
  assert.equal(guard.takeFrame(), "after");
  assert.equal(guard.takeFrame(), null);
  for (const step of [
    click,
    { ...click, x: 509 },
    { ...click, action: "double_click" },
  ]) {
    const { guard, events } = setup({ allow: false });
    await guard.observe("before");
    await assert.rejects(guard.before(step, noop), /cancelled/);
    assert.deepEqual(events, ["ask"]);
  }
});
test("an approval applies once to the original target and cannot come from model text", async () => {
  const { guard, events } = setup({
    snapshot: () => view({ ...button, name: "Send" }),
    allow: false,
  });
  await guard.observe("before");
  await assert.rejects(
    guard.before({ ...click, confirmed: true, text: "approved" }, noop),
    /cancelled/,
  );
  assert.deepEqual(events, ["ask"]);
  for (const name of ["Send", "Buy now", "Delete", "Confirm", "Post", "전송"])
    assert(needsReview(click, { ...button, name, x: 500, y: 500 }));
  for (const step of [
    { action: "press", text: "enter" },
    { action: "press", text: "primary+shift+enter" },
    { action: "type", text: "text" },
    { action: "copy_region" },
    { action: "record" },
    click,
  ])
    assert(needsReview(step));
  assert(!needsReview({ action: "scroll", dy: 100 }));
});
test("action approval level is saved and never loosens by itself", () => {
  const prefs = { provider: "chatgpt", model: "vision", preferences: "" };
  assert.equal(saveConfig({}, prefs, {}, {}).reviewMode, "matters");
  // Someone who set up an earlier version keeps being asked every time.
  assert.equal(
    saveConfig({ onboarded: true }, prefs, {}, {}).reviewMode,
    "all",
  );
  for (const mode of reviewModes)
    assert.equal(
      saveConfig({}, { ...prefs, reviewMode: mode }, {}, {}).reviewMode,
      mode,
    );
  const clicks = saveConfig({}, { ...prefs, reviewMode: "clicks" }, {}, {});
  for (const value of [undefined, "bogus", 1, null])
    assert.equal(
      saveConfig(clicks, { ...prefs, reviewMode: value }, {}, {}).reviewMode,
      "clicks",
    );
});
test("a new connection or custom API root resets action approval", () => {
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(text),
    decryptString: (secret) => secret.toString(),
  };
  const chatgpt = {
    provider: "chatgpt",
    model: "mock",
    preferences: "",
    reviewMode: "never",
  };
  let saved = saveConfig({}, chatgpt, storage, {});
  assert.equal(saved.reviewMode, "never");
  assert.equal(
    saveConfig(saved, { ...chatgpt, slow: true }, storage, {}).reviewMode,
    "never",
  );
  const custom = {
    provider: "custom",
    baseUrl: "https://gateway.example.com/v1/",
    key: "key",
    model: "vision/model",
    preferences: "",
    reviewMode: "never",
  };
  saved = saveConfig(saved, custom, storage, {});
  assert.equal(saved.reviewMode, "matters");
  saved = saveConfig(saved, { ...custom, reviewMode: "never" }, storage, {});
  assert.equal(saved.reviewMode, "never");
  assert.equal(
    saveConfig(saved, { ...custom, slow: true }, storage, {}).reviewMode,
    "never",
  );
  saved = saveConfig(
    saved,
    { ...custom, baseUrl: "https://gateway.example.com/team/v1/" },
    storage,
    {},
  );
  assert.equal(saved.reviewMode, "matters");
  saved = saveConfig(saved, { ...chatgpt, reviewMode: "never" }, storage, {});
  assert.equal(saved.reviewMode, "matters");
  saved = saveConfig(saved, { ...chatgpt, reviewMode: "never" }, storage, {});
  assert.equal(saved.reviewMode, "never");
  saved = saveConfig(saved, custom, storage, {});
  assert.equal(saved.reviewMode, "matters");
  // Moving to another AI never turns off questions someone asked for.
  saved = saveConfig(saved, { ...chatgpt, reviewMode: "all" }, storage, {});
  assert.equal(saved.reviewMode, "all");
});
test("action approval levels ask for the selected subset of actions", async () => {
  const others = [
    { action: "press", text: "enter" },
    { action: "type", text: "text" },
    { action: "copy_region" },
    { action: "record" },
  ];
  for (const [mode, askClicks, askOthers] of [
    ["all", true, true],
    ["clicks", true, false],
    ["never", false, false],
  ]) {
    const first = setup({ reviewMode: () => mode });
    await first.guard.observe("before");
    await first.guard.before(click, noop);
    assert.equal(first.events.includes("ask"), askClicks, mode);
    for (const step of others) {
      const { guard, events } = setup({ reviewMode: () => mode });
      await guard.observe("before");
      await guard.before(step, noop);
      assert.equal(events.includes("ask"), askOthers, mode);
    }
  }
  for (const reviewMode of [undefined, () => "bogus"]) {
    const { guard, events } = setup({ reviewMode });
    await guard.observe("before");
    await guard.before(click, noop);
    assert(events.includes("ask"));
  }
});
test("reducing model prompts never waives sensitive workflow approvals", async () => {
  for (const step of [
    click,
    { action: "press", text: "enter" },
    { action: "type", text: "test" },
    { action: "record", seconds: 1 },
    { action: "copy_region" },
  ]) {
    const { guard, events } = setup({
      reviewMode: () => "never",
      allow: false,
    });
    await guard.observe("before");
    await assert.rejects(
      guard.before(step, noop, { requireReview: true }),
      /cancelled/,
    );
    assert(events.includes("ask"));
    assert(!events.includes("press"));
  }
});

test("if an approved target changes, or a native press fails, never retry with the pointer", async () => {
  for (const options of [
    { screen: ["changed", "changed", "changed", "changed"] },
    { press: () => false },
    {
      press: () => {
        throw Error("unavailable");
      },
    },
  ]) {
    const { guard, events } = setup({
      ...options,
      snapshot: () => view({ ...button, name: "Delete" }),
    });
    await guard.observe("before");
    await assert.rejects(guard.before(click, noop), /Paused/);
    assert.deepEqual(events, options.screen ? ["ask"] : ["ask", "press"]);
  }
});
test("a fresh patch is checked at the raw click even if the app lacks controls", async () => {
  const { guard, events } = setup({
    snapshot: () => null,
    screen: ["before", "moved"],
  });
  await guard.observe("before");
  const result = await guard.before(click, noop);
  await assert.rejects(guard.recheck(result, click), /changed/);
  assert.deepEqual(events, ["ask"]);
});
test("no progress stops a dependent batch and blocks even a slightly shifted repeat of a native press", async () => {
  const { guard, events } = setup();
  await guard.observe("before");
  await guard.before(click, noop);
  assert.match(
    await guard.after(click, true),
    /Remaining actions were skipped/,
  );
  assert(guard.unverified);
  await assert.rejects(
    guard.before({ action: "press", text: "enter" }, noop),
    /Waiting/,
  );
  await guard.observe("before");
  await assert.rejects(
    guard.before({ ...click, x: 501 }, noop),
    /no visible effect/,
  );
  assert.deepEqual(events, ["ask", "press"]);
  guard.reset();
  assert.equal(guard.unverified, false);
});
test("an unverified coordinate click cannot cross a rounding boundary to retry", async () => {
  const { guard, events } = setup({ snapshot: () => view() });
  const first = { ...click, x: 502, y: 502 };
  await guard.observe("before");
  await guard.before(first, noop);
  await guard.after(first, false);
  await guard.observe("before");
  for (const point of [
    { x: 503, y: 502 },
    { x: 502, y: 503 },
    { x: 498, y: 498 },
  ]) {
    await assert.rejects(
      guard.before({ ...click, ...point }, noop),
      /no visible effect/,
    );
  }
  assert.deepEqual(events, ["ask"]);
  await guard.before({ ...first, x: 507 }, noop);
  assert.deepEqual(events, ["ask", "ask"]);
});
test("coordinate retry protection respects the gesture and ends with the command", async () => {
  const { guard, events } = setup({ snapshot: () => view() });
  await guard.observe("before");
  await guard.before(click, noop);
  await guard.after(click, false);
  await guard.observe("before");
  await guard.before({ ...click, action: "right_click" }, noop);
  guard.reset();
  await guard.observe("before");
  await guard.before(click, noop);
  assert.deepEqual(events, ["ask", "ask", "ask"]);
});
test("an unverified positionless click cannot repeat while the screen is unchanged", async () => {
  const { guard, events } = setup({ snapshot: () => view() });
  const bare = { action: "click" };
  await guard.observe("before");
  await guard.before(bare, noop);
  await guard.after(bare, false);
  await guard.observe("before");
  await assert.rejects(guard.before(bare, noop), /no visible effect/);
  assert.deepEqual(events, ["ask"]);
  // A different gesture or a positioned click is still allowed.
  await guard.before({ action: "right_click" }, noop);
  assert.deepEqual(events, ["ask", "ask"]);
});
test("aborted or empty reads in before() never overwrite observation", async () => {
  const { guard } = setup();
  let release;
  guard.read = () => new Promise((resolve) => (release = resolve));
  const pending = guard.before({ action: "type", text: "hi" }, noop);
  guard.reset();
  await guard.observe("fresh-turn-2");
  const turn2 = guard.observation;
  release("stale-turn-1");
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(guard.observation, turn2);

  const empty = setup().guard;
  empty.read = async () => null;
  await assert.rejects(
    empty.before({ action: "type", text: "hi" }, noop),
    /target changed/,
  );
  assert.equal(empty.observation, null);
});
test("a late screen update is sampled once without sending more input", async () => {
  const { guard, events } = setup({
    screen: ["before", "before", "after", "after", "next"],
  });
  await guard.observe("before");
  await guard.before(click, noop);
  assert.match(await guard.after(click, false), /screen changed/);
  await guard.before(click, noop);
  assert.match(await guard.after(click, false), /screen changed/);
  assert.deepEqual(events, ["ask", "press", "ask", "press"]);
});
test("unrelated motion cannot confirm a click or unlock dependent input", async () => {
  const { guard } = setup({ screen: ["before", "clock1", "clock2"] });
  await guard.observe("before");
  await guard.before(click, noop);
  const samples = [];
  guard.patchMatches = (baseline, current, step) => {
    assert.equal(baseline, "before");
    assert.equal(step, click);
    samples.push(current);
    return true;
  };
  assert.match(
    await guard.after(click, true),
    /near the click.*Remaining actions were skipped/,
  );
  assert.deepEqual(samples, ["clock1", "clock2"]);
  assert.equal(guard.takeFrame(), "clock2");
  assert.equal(guard.unverifiedClick, true);
  await assert.rejects(
    guard.before({ action: "press", text: "enter" }, noop),
    /Waiting/,
  );
  guard.reset();
  assert.equal(guard.unverifiedClick, false);
});
test("delayed local feedback counts and unrelated actions keep whole-frame checks", async () => {
  const { guard } = setup({ screen: ["clock", "local", "scrolled"] });
  guard.patchMatches = (baseline, current, step) => {
    assert.equal(step, click);
    return current === "clock";
  };
  await guard.observe("before");
  assert.match(await guard.after(click, false), /screen changed/);
  assert.equal(guard.takeFrame(), "local");
  assert.equal(guard.unverified, false);
  assert.match(
    await guard.after({ action: "scroll", dy: 3 }, false),
    /screen changed/,
  );
  assert.equal(guard.takeFrame(), "scrolled");
});
test("cancellation discards pending approval and verification", async () => {
  const { guard, events } = setup({
    snapshot: () => view({ ...button, name: "Pay" }),
    allow: () => {
      guard.reset();
      return true;
    },
  });
  await guard.observe("before");
  await assert.rejects(guard.before(click, noop), { name: "AbortError" });
  assert.deepEqual(events, ["ask"]);
  await guard.observe("before");
  guard.read = () => {
    guard.reset();
    return "after";
  };
  await assert.rejects(guard.after(click, false), { name: "AbortError" });
  assert.equal(guard.takeFrame(), null);
});
test("timeouts cancel a slow native request and discard its late result", async () => {
  const access = new Access(
    {
      snapshot: ({ signal }) =>
        new Promise((resolve) =>
          signal.addEventListener("abort", () => resolve(view(button))),
        ),
    },
    10,
  );
  assert.equal(await access.run("snapshot"), null);
});

test("open aliases resolve to listed programs and still run without review", () => {
  for (const text of ["Safari", "Google Chrome", "Finder", "System Settings"]) {
    const [step] = validate([{ action: "open", text }]);
    assert.equal(needsReview(step), false, text);
  }
});

test("unreviewed non-center clicks defer frame verification to recheck and fresh observe clears unverifiedClick", async () => {
  let reads = 0;
  const { guard, events } = setup({
    reviewMode: () => "never",
    snapshot: () => view(button),
  });
  guard.read = async () => {
    reads++;
    return "before";
  };
  await guard.observe("before");
  const rawClick = { action: "click", x: 480, y: 500 };
  const result = await guard.before(rawClick, noop);
  assert.equal(reads, 0);
  await guard.recheck(result, rawClick);
  assert.equal(reads, 1);

  assert.match(await guard.after(rawClick, false), /near the click/);
  assert.equal(guard.unverifiedClick, true);
  assert.equal(guard.takeFrame(), "before");
  await guard.observe("next-turn");
  assert.equal(guard.unverifiedClick, false);
  assert.equal(guard.unverified, false);
  assert.deepEqual(events, ["matches"]);
});

test("controlMap prioritizes non-listitem hints inside the 48-control budget while supporting field/combobox/listitem", () => {
  const { controlMap, hints } = require("../app/controls/map");
  const listItems = Array.from({ length: 50 }, (_, idx) => ({
    id: `item-${idx}`,
    role: "listitem",
    name: `Chat ${idx}`,
    x: 10,
    y: 20 + idx * 10,
    width: 120,
    height: 20,
  }));
  const search = {
    id: "search-1",
    role: "field",
    name: "Search",
    x: 20,
    y: 5,
    width: 100,
    height: 24,
  };
  const sendBtn = {
    id: "btn-1",
    role: "button",
    name: "Send",
    x: 200,
    y: 5,
    width: 60,
    height: 24,
  };
  const mapped = controlMap(
    { window: "w".repeat(64), controls: [...listItems, search, sendBtn] },
    { x: 0, y: 0, width: 1000, height: 1000 },
  );
  assert.equal(mapped.length, 52);
  const hintText = hints(mapped);
  assert.match(hintText, /\["field","Search"/);
  assert.match(hintText, /\["button","Send"/);
});

test("after() retries unchanged click frames with tightened 65ms settle delay", async () => {
  const delays = [];
  const guard = new Guard({
    bounds: () => bounds,
    access: new Access({ snapshot: () => view() }, 120),
    read: async () => "before",
    patchMatches: (a, b) => a === b,
    approve: async () => true,
    delay: async (ms) => {
      delays.push(ms);
    },
    reviewMode: () => "never",
  });
  await guard.observe("before");
  await guard.before(click, noop);
  await guard.after(click, false);
  assert.deepEqual(delays, [65]);
  assert.equal(guard.unverifiedClick, true);
});

test("recheck() skips duplicate frame read within freshMs window and re-reads after expiry", async () => {
  let clock = 1000;
  let reads = 0;
  const guard = new Guard({
    bounds: () => bounds,
    access: new Access({ snapshot: () => view() }, 120),
    read: async () => {
      reads++;
      return "before";
    },
    patchMatches: (a, b) => a === b,
    approve: async () => true,
    delay: noop,
    reviewMode: () => "never",
    now: () => clock,
  });
  await guard.observe("before");
  const first = await guard.before({ action: "click", x: 100, y: 100 }, noop);
  await guard.recheck(
    first,
    { action: "click", x: 100, y: 100 },
    { freshMs: 300 },
  );
  assert.equal(reads, 0);

  await guard.recheck(first, { action: "click", x: 100, y: 100 });
  assert.equal(reads, 1);

  clock += 350;
  await guard.recheck(
    first,
    { action: "click", x: 100, y: 100 },
    { freshMs: 300 },
  );
  assert.equal(reads, 2);
});

test("drag, hold, release, and middle_click count as mutating and reviewed", () => {
  const { needsReview, mutates } = require("../app/controls/guard");
  for (const step of [
    { action: "middle_click", x: 10, y: 20 },
    { action: "drag", x: 10, y: 20, x2: 30, y2: 40 },
    { action: "hold", text: "shift" },
    { action: "release", text: "shift" },
  ]) {
    assert.equal(mutates(step), true);
    assert.equal(needsReview(step), true);
  }
});

test("after with arrived lets an unchanged click proceed to typing while blocking an identical retry", async () => {
  const { guard } = setup({
    snapshot: () => view(),
    screen: ["before", "before", "before"],
    reviewMode: reviewModes.none,
  });
  await guard.observe("before");
  await guard.before(click, noop);
  const feedback = await guard.after(click, true, { arrived: true });
  assert.match(feedback, /No visible change/);
  assert.equal(guard.unverified, false);
  assert.equal(guard.unverifiedClick, false);
  await assert.rejects(
    guard.before(click, noop),
    /That action had no visible effect/,
  );
  await guard.before({ action: "type", text: "hello" }, noop);
});

test("after with settle waits for click animation convergence using strict patch check on the clicked step", async () => {
  const frames = [
    "before",
    "before",
    "before",
    "ring-1:w1",
    "ring-final:w2",
    "ring-final:w3",
  ];
  const delays = [];
  const patchCalls = [];
  const guard = new Guard({
    bounds: () => bounds,
    access: new Access(
      {
        snapshot: () => view(),
        press: () => true,
        matches: () => true,
      },
      120,
    ),
    read: async () => frames.shift() ?? "ring-final:w3",
    patchMatches: (a, b, step, opts) => {
      patchCalls.push({ a, b, action: step?.action, strict: opts?.strict });
      return a.split(":")[0] === b.split(":")[0];
    },
    approve: async () => true,
    delay: async (ms) => delays.push(ms),
    reviewMode: reviewModes.none,
  });
  await guard.observe("before");
  await guard.before(click, noop);
  delays.length = 0;
  patchCalls.length = 0;
  const feedback = await guard.after(click, false, {
    arrived: true,
    settle: true,
  });
  assert.match(feedback, /screen changed/);
  assert.equal(guard.unverified, false);
  assert.equal(guard.takeFrame(), "ring-final:w3");
  assert.deepEqual(delays, [65, 100, 100, 100, 100]);
  assert.ok(
    patchCalls.some(
      (c) =>
        c.a === "ring-final:w2" &&
        c.b === "ring-final:w3" &&
        c.action === "click" &&
        c.strict === true,
    ),
  );
});

test("Guard uses lazy single-point probe when share is false and adapter supports probe", async () => {
  let snapshotCalls = 0;
  const probeCalls = [];
  const events = [];
  let probeResult = view(button);
  const guard = new Guard({
    bounds: () => bounds,
    access: new Access(
      {
        snapshot: async () => {
          snapshotCalls++;
          return view(button);
        },
        probe: async (arg) => {
          probeCalls.push({ x: arg.x, y: arg.y, timeoutMs: arg.timeoutMs });
          return probeResult;
        },
        press: () => {
          events.push("press");
          return true;
        },
        matches: () => true,
      },
      120,
    ),
    read: async () => "before",
    patchMatches: (a, b) => a === b,
    approve: async () => {
      events.push("ask");
      return true;
    },
    delay: noop,
  });

  await guard.observe("before", false);
  assert.equal(snapshotCalls, 0);

  const beforeHit = await guard.before(click, noop);
  assert.equal(snapshotCalls, 0);
  assert.equal(probeCalls.length, 1);
  assert.deepEqual(probeCalls[0], { x: 600, y: 400, timeoutMs: 150 });
  assert.deepEqual(beforeHit, {
    pressed: true,
    hands: { clicks: null, strokes: null },
  });
  assert.deepEqual(events, ["ask", "press"]);

  events.length = 0;
  probeResult = null;
  await guard.observe("before", false);
  const fallback = await guard.before(click, noop);
  assert.equal(snapshotCalls, 0);
  assert.equal(probeCalls.length, 2);
  assert.equal(fallback.pressed, undefined);
  assert.deepEqual(events, ["ask"]);
});

test("Guard falls back to watched pointer recheck on 'pointer' response and supports bind() modes", async () => {
  const clicks = () => 1;
  const strokes = () => 2;
  const inFront = () => button.window || "win-1";
  const guard = new Guard({
    bounds: () => bounds,
    clicks,
    strokes,
    inFront,
    access: new Access(
      {
        snapshot: async () => view(button),
        press: async () => "pointer",
        matches: async () => true,
      },
      120,
    ),
    read: async () => "before",
    patchMatches: (a, b) => a === b,
    approve: async () => true,
    delay: noop,
  });

  await guard.observe("before");
  const beforeResult = await guard.before(click, noop);
  assert.equal(typeof beforeResult.verify, "function");
  await guard.recheck(beforeResult, click);

  // Strict bind (default allowMultiClick=false) rejects duplicate dispatch & post-mutating clicks.
  await guard.observe("obs-1");
  const strictDispatch = guard.bind("obs-1", async (steps) => steps.length);
  await assert.rejects(
    strictDispatch([click, click]),
    /Waiting for a new screen/,
  );

  await guard.observe("obs-2");
  const single = guard.bind("obs-2", async (steps) => steps.length);
  assert.equal(await single([click]), 1);
  await assert.rejects(single([click]), /target changed/);

  // Multi-click bind (MCP allowMultiClick=true) allows batch clicks but still rejects stale/reused captures.
  await guard.observe("obs-3");
  const mcpDispatch = guard.bind("obs-3", async (steps) => steps.length, {
    allowMultiClick: true,
  });
  assert.equal(await mcpDispatch([click, click]), 2);
  await assert.rejects(mcpDispatch([click]), /target changed/);

  await guard.observe("obs-4");
  const staleDispatch = guard.bind("obs-4", async (steps) => steps.length, {
    allowMultiClick: true,
  });
  await guard.observe("obs-5");
  await assert.rejects(staleDispatch([click]), /target changed/);

  await guard.observe("obs-6");
  const abortedDispatch = guard.bind("obs-6", async (steps) => steps.length, {
    allowMultiClick: true,
  });
  guard.reset();
  await assert.rejects(abortedDispatch([click]), { name: "AbortError" });
});

test("Access.focus() invalidates queued focus reads on close()", async () => {
  let reads = 0;
  const keys = new Access(
    {
      focus({ signal }) {
        if (++reads > 1) return { window: "new" };
        return new Promise((resolve) =>
          signal.addEventListener("abort", () => resolve({ window: "old" })),
        );
      },
    },
    500,
  );
  const access = new Access(null, 500, keys);
  const first = access.focus();
  const queued = access.focus();
  await new Promise(setImmediate);
  assert.equal(reads, 1);
  access.close();
  assert.deepEqual(await Promise.all([first, queued]), [null, null]);
  assert.equal(reads, 1);
  assert.deepEqual(await access.focus(), { window: "new" });
  assert.equal(reads, 2);
});

test("Guard reports IME pending composition, scrollChanged outcome, and blocks repeated stalled inputs", async () => {
  let imeState = true;
  const guard = new Guard({
    bounds: () => bounds,
    access: new Access(
      {
        snapshot: async () => view(button),
        ime: async () => imeState,
      },
      120,
    ),
    read: async () => "same-frame",
    patchMatches: (a, b) => a === b,
    scrollChanged: () => false,
    approve: async () => true,
    delay: noop,
  });

  await guard.observe("same-frame");
  const typeStep = { action: "type", text: "nihao" };
  await guard.before(typeStep, noop);
  const msg = await guard.after(typeStep, null, { settle: false });
  assert.match(msg, /IME composition is still pending/);
  assert.equal(guard.lastOutcome.status, "unverified");
  assert.equal(guard.lastOutcome.reason, "ime");
  assert.equal(guard.lastOutcome.verification.imeComposing, true);

  // Repeat typing while stalled (even after a fresh observation) is blocked before executing
  await guard.observe("same-frame");
  await assert.rejects(guard.before(typeStep, noop), /no visible effect/);
  assert.equal(guard.blocked, true);

  // Scroll without motion records scrollMoved: false
  guard.reset();
  imeState = false;
  await guard.observe("same-frame");
  await guard.after({ action: "scroll", dy: 240 }, null, {
    settle: false,
    hand: { scroll: { x: 500, y: 500 } },
  });
  assert.equal(guard.lastOutcome.status, "unverified");
  assert.equal(guard.lastOutcome.verification.scrollMoved, false);
});

test("Guard headless click passes headless flag and falls back to watchClick on 'pointer'", async () => {
  const seenPress = [];
  const checkbox = {
    ...button,
    role: "checkbox",
    name: "Enable",
    state: false,
  };
  const guard = new Guard({
    bounds: () => bounds,
    clicks: () => 1,
    strokes: () => 2,
    inFront: () => "win-1",
    access: new Access(
      {
        snapshot: async () => view(checkbox),
        press: async (opts) => {
          seenPress.push(opts);
          return "pointer";
        },
        matches: async () => true,
      },
      120,
    ),
    read: async () => "before",
    patchMatches: (a, b) => a === b,
    approve: async () => true,
    delay: noop,
  });
  await guard.observe("before");
  const res = await guard.before(
    { action: "click", x: click.x, y: click.y, headless: true },
    noop,
  );
  assert.equal(seenPress[0].headless, true);
  assert.equal(typeof res.verify, "function");
});

test("Guard marks sent click without visible change as unverified outcome without halting", async () => {
  const { guard } = setup({
    snapshot: () => view(),
    screen: ["same-frame", "same-frame", "same-frame"],
    reviewMode: reviewModes.none,
  });
  await guard.observe("same-frame");
  await guard.before(click, noop);
  const msg = await guard.after(click, null, { arrived: true, settle: false });
  assert.match(msg, /No visible change near the click/);
  assert.equal(guard.unverified, false);
  assert.equal(guard.lastOutcome.status, "unverified");
  assert.equal(guard.lastOutcome.reason, "no_visible_change");
  assert.equal(guard.lastOutcome.verification.visibleChange, false);
});

test("Guard lookAgain retries redrawn frames at most twice and refuses after approval", async () => {
  let frame = "f1";
  let focusCalls = 0;
  const guard = new Guard({
    bounds: () => bounds,
    access: new Access(
      {
        snapshot: async () => view(button),
        focus: async () => ({
          window: "w1",
          frame: { x: 0, y: 0, width: 1000, height: 1000 },
          field: { id: "f1", x: 10, y: 10, width: 200, height: 40 },
        }),
      },
      120,
    ),
    read: async () => frame,
    patchMatches: (a, b) => a === b,
    approve: async () => true,
    clicks: () => 0,
    strokes: () => 0,
    delay: noop,
  });
  guard.saw("f1");
  await guard.observe("f1");
  focusCalls++;
  frame = "f2";
  const err = Object.assign(Error("Paused · The target changed. Ask again."), {
    redrawn: {
      step: { action: "click", x: 100, y: 100 },
      area: null,
      lively: false,
    },
  });
  const first = await guard.lookAgain(err, []);
  assert.match(first, /screen changed before the next step/i);
  assert.equal(guard.looks, 1);
  assert.equal(guard.skipped, true);
  assert.equal(guard.unfinished, true);

  guard.saw("f2");
  await guard.observe("f2");
  const second = await guard.lookAgain(err, []);
  assert.match(second, /screen changed before the next step/i);
  assert.equal(guard.looks, 2);

  // Third consecutive retry is refused.
  guard.saw("f2");
  await guard.observe("f2");
  assert.equal(await guard.lookAgain(err, []), null);

  // After user approval, lookAgain refuses as well.
  guard.reset();
  guard.saw("f1");
  await guard.observe("f1");
  guard.answered = true;
  assert.equal(await guard.lookAgain(err, []), null);
  assert.equal(focusCalls, 1);
});

test("Guard late() clears unverifiedClick when a delayed frame arrives and respects Stop", async () => {
  let frames = ["same", "same", "changed"];
  let clock = 0;
  const guard = new Guard({
    bounds: () => bounds,
    access: new Access({ snapshot: async () => view(button) }, 120),
    read: async () => frames.shift() ?? "changed",
    patchMatches: (a, b) => a === b,
    approve: async () => true,
    delay: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });
  await guard.observe("same");
  guard.unverifiedClick = true;
  guard.unverified = false;
  assert.equal(guard.uncertain, true);
  await guard.late();
  assert.equal(guard.unverifiedClick, false);
  assert.equal(guard.uncertain, false);

  // Abort cancels late() immediately without clearing unverifiedClick.
  frames = ["same", "same", "changed"];
  await guard.observe("same");
  guard.unverifiedClick = true;
  guard.unverified = false;
  guard.controller.abort();
  await guard.late();
  assert.equal(guard.unverifiedClick, true);
});

test("Guard expands tiny cursor-only field area to window frame and allows lively steady clicks", async () => {
  const checkedAreas = [];
  const guard = new Guard({
    bounds: () => bounds,
    access: new Access(
      {
        snapshot: async () => view(button),
        focus: async () => ({
          window: "w1",
          frame: { x: 0, y: 0, width: 1000, height: 1000 },
          field: { id: "caret", x: 100, y: 100, width: 2, height: 4 },
        }),
      },
      120,
    ),
    read: async () => "after",
    patchMatches: (a, b) => a === b,
    leftText: (_a, _b, area) => {
      checkedAreas.push(area);
      return true;
    },
    approve: async () => true,
    clicks: () => 0,
    strokes: () => 0,
    delay: noop,
  });
  guard.saw("before");
  await guard.observe("before");
  guard.aimed = {
    window: "w1",
    frame: { x: 0, y: 0, w: 1000, h: 1000 },
    field: { id: "caret", x: 100, y: 100, w: 2, h: 4 },
  };
  await guard.after({ action: "type", text: "abc" }, null, { settle: false });
  assert.equal(checkedAreas[0].w, 1000);
  assert.equal(checkedAreas[0].h, 1000);

  // Lively page: steady spot lets click pass without redrawn pause.
  const livelyGuard = new Guard({
    bounds: () => bounds,
    access: new Access(
      {
        snapshot: async () => view(button),
        matches: async () => true,
      },
      120,
    ),
    read: async () => "moving",
    patchMatches: () => false,
    movement: () => () => ({
      itself: false,
      spot: () => true,
      rest: () => true,
    }),
    approve: async () => true,
    reviewMode: () => "never",
    clicks: () => 0,
    strokes: () => 0,
    delay: noop,
  });
  await livelyGuard.observe("before");
  const before = {
    frame: "before",
    target: { window: "w1", control: button },
    place: {
      check: noop,
      box: { x: 10, y: 10, w: 50, h: 30 },
      ordinary: true,
      background: false,
    },
  };
  await livelyGuard.recheck(before, click);
});

test("Guard confirms native pressed UIA click when window updates outside button patch, keeps no-op non-halting, and keeps coordinate clicks strict", async () => {
  const checkedAreas = [];
  const winFrame = { x: 100, y: 100, width: 400, height: 600 };
  const makeGuard = (nextFrame) =>
    new Guard({
      bounds: () => bounds,
      access: new Access(
        {
          snapshot: async () => view(button),
          focus: async () => ({ window: "w1", frame: winFrame, field: null }),
        },
        120,
      ),
      read: async () => nextFrame,
      patchMatches: (a, b, step, opts) => {
        if (step?.action === "wait" && opts && typeof opts.x === "number") {
          checkedAreas.push(opts);
          // Simulate Calculator display changing outside the clicked button patch.
          return a === b || nextFrame === "noop";
        }
        // Button's own 240x108 patch never changes.
        return true;
      },
      approve: async () => true,
      delay: noop,
    });

  // 1. Native pressed click with window change outside button patch confirms cleanly.
  const pressedGuard = makeGuard("display-updated");
  await pressedGuard.observe("before");
  await pressedGuard.after(click, null, { pressed: true, settle: false });
  assert.equal(pressedGuard.unverified, false);
  assert.equal(pressedGuard.unverifiedClick, false);
  assert.equal(pressedGuard.lastOutcome.status, "confirmed");
  assert.equal(pressedGuard.lastOutcome.verification.visibleChange, true);
  assert.deepEqual(checkedAreas[0], {
    x: (winFrame.x * 1000) / bounds.width,
    y: (winFrame.y * 1000) / bounds.height,
    w: (winFrame.width * 1000) / bounds.width,
    h: (winFrame.height * 1000) / bounds.height,
  });

  // 2. Native pressed click with zero window change stays non-halting and unverified.
  const noopGuard = makeGuard("noop");
  await noopGuard.observe("before");
  await noopGuard.after(click, null, { pressed: true, settle: false });
  assert.equal(noopGuard.unverified, false);
  assert.equal(noopGuard.lastOutcome.status, "unverified");
  assert.equal(noopGuard.lastOutcome.reason, "no_visible_change");
  assert.equal(noopGuard.lastOutcome.verification.visibleChange, false);

  // 3. Regular coordinate click (pressed=false, arrived=false) stays unverified.
  const coordGuard = makeGuard("display-updated");
  await coordGuard.observe("before");
  await coordGuard.after(click, null, {
    pressed: false,
    arrived: false,
    settle: false,
  });
  assert.equal(coordGuard.unverified, true);
  assert.equal(coordGuard.lastOutcome.status, "unverified");
});

test("after() fast-settles native pressed clicks within 25ms and skips redundant focus COM calls", async () => {
  const delays = [];
  let focusCalls = 0;
  let frameIndex = 0;
  const frames = ["f0", "f1", "f1", "f1"];
  const winFrame = { x: 100, y: 100, width: 400, height: 400 };
  const guard = new Guard({
    bounds: () => bounds,
    inFront: () => "win-1",
    access: {
      can: () => false,
      focus: async () => {
        focusCalls++;
        return { window: "win-1", frame: winFrame };
      },
      run: async () => true,
      close() {},
    },
    read: async () => frames[Math.min(frameIndex++, frames.length - 1)],
    patchMatches: (a, b, step, opts) => {
      if (a === b) return true;
      // Only allow window-scoped calm comparison to treat f1/f1 as quiet.
      return Boolean(opts && typeof opts.x === "number") ? false : true;
    },
    approve: async () => true,
    delay: async (ms) => delays.push(ms),
    reviewMode: () => "never",
  });
  await guard.observe("f0");
  await guard.after(click, null, {
    pressed: true,
    settle: true,
    hand: { window: "win-1", own: {} },
  });
  assert.equal(guard.lastOutcome.status, "confirmed");
  assert.equal(guard.lastOutcome.verification.visibleChange, true);
  // Uses fast 25ms retry + 25ms settle poll (instead of 65ms + 100ms) and reuses pressedFocus.
  assert.deepEqual(delays, [25, 25]);
  assert.equal(focusCalls, 1);
});

test("after() retries unchanged native pressed frames with 25ms delay", async () => {
  const delays = [];
  const guard = new Guard({
    bounds: () => bounds,
    access: new Access({ snapshot: () => view() }, 120),
    read: async () => "same",
    patchMatches: (a, b) => a === b,
    approve: async () => true,
    delay: async (ms) => delays.push(ms),
    reviewMode: () => "never",
  });
  await guard.observe("same");
  await guard.after(click, null, { pressed: true, settle: false });
  assert.deepEqual(delays, [25]);
  assert.equal(guard.lastOutcome.status, "unverified");
});

test("before() routes headless type on field control through setValue and falls back on pointer", async () => {
  const field = {
    id: "field-1",
    role: "field",
    name: "Address",
    x: 540,
    y: 380,
    width: 120,
    height: 40,
  };
  const makeGuard = (setValueImpl) => {
    const calls = [];
    const guard = new Guard({
      bounds: () => bounds,
      inFront: () => "private-window",
      clicks: () => 0,
      strokes: () => 0,
      access: new Access(
        {
          snapshot: async () => view(field),
          setValue: async (arg) => {
            calls.push(arg);
            return setValueImpl(arg);
          },
        },
        120,
      ),
      read: async () => "before",
      patchMatches: (a, b) => a === b,
      approve: async () => true,
      delay: noop,
      reviewMode: () => "never",
    });
    return { guard, calls };
  };

  // Direct ValuePattern.SetValue success path.
  const okRun = makeGuard(async () => true);
  await okRun.guard.observe("before");
  okRun.guard.unplaced = true;
  const okRes = await okRun.guard.before(
    {
      action: "type",
      x: 500,
      y: 500,
      text: "hello",
      headless: true,
      effect: "none",
    },
    noop,
  );
  assert.equal(okRes.typed, true);
  assert.deepEqual(okRes.target, { window: "private-window", control: field });
  assert.deepEqual(okRes.box, { x: 450, y: 475, w: 100, h: 50 });
  assert.equal(okRun.calls.length, 1);
  assert.equal(okRun.calls[0].text, "hello");
  assert.equal(okRun.calls[0].control, field);
  assert.equal(okRun.calls[0].window, "private-window");
  assert.equal(typeof okRun.calls[0].check, "function");

  // Pointer fallback path when helper reports pointerOnly.
  const fbRun = makeGuard(async () => "pointer");
  await fbRun.guard.observe("before");
  const fbRes = await fbRun.guard.before(
    {
      action: "type",
      x: 500,
      y: 500,
      text: "hello",
      headless: true,
      effect: "none",
    },
    noop,
  );
  assert.equal(fbRes.typed, undefined);
  assert.equal(typeof fbRes.verify, "function");
  assert.equal(fbRun.calls.length, 1);

  // Overlapping combobox + field: explicit resolvedItem avoids coordinate ambiguity.
  const combo = {
    id: "combo-1",
    role: "combobox",
    name: "Address",
    x: 530,
    y: 375,
    width: 140,
    height: 50,
  };
  const overlapRun = makeGuard(async () => true);
  await overlapRun.guard.observe("before");
  const [comboItem, fieldItem] = controlMap(view(combo, field), bounds);
  overlapRun.guard.observation.map = Promise.resolve([comboItem, fieldItem]);
  const overlapRes = await overlapRun.guard.before(
    {
      action: "type",
      x: fieldItem.x,
      y: fieldItem.y,
      text: "overlap",
      headless: true,
      effect: "none",
    },
    noop,
    { resolvedItem: fieldItem },
  );
  assert.equal(overlapRes.typed, true);
  assert.equal(overlapRun.calls.length, 1);
  assert.equal(overlapRun.calls[0].control, field);
  assert.equal(overlapRun.calls[0].text, "overlap");
});

test("after() wires diffRect from Guard constructor into lastOutcome.verification.changedRect", async () => {
  let frameIdx = 0;
  const frames = ["before", "after"];
  const rect = { x: 100, y: 200, w: 300, h: 150 };
  const make = (diffResult) =>
    new Guard({
      bounds: () => bounds,
      access: new Access({ snapshot: () => view() }, 120),
      read: async () => frames[Math.min(frameIdx++, frames.length - 1)],
      patchMatches: (a, b) => a === b,
      diffRect: () => diffResult,
      approve: async () => true,
      delay: noop,
      reviewMode: () => "never",
    });

  const changed = make({
    changed: true,
    caretOnly: false,
    changedPixels: 120,
    rect,
  });
  await changed.observe("before");
  await changed.after(click, null, { settle: false });
  assert.deepEqual(changed.lastOutcome.verification.changedRect, rect);

  frameIdx = 0;
  const unchanged = make({
    changed: false,
    caretOnly: false,
    changedPixels: 0,
    rect: null,
  });
  await unchanged.observe("before");
  await unchanged.after(click, null, { settle: false });
  assert.equal(unchanged.lastOutcome.verification.changedRect, undefined);
});
