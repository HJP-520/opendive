const test = require("node:test");
const assert = require("node:assert/strict");
const { cost, named, needsHand } = require("../app/controls/cost");
const { question, visible } = require("../app/controls/question");
const { Answer, spokenAnswer } = require("../app/controls/answer");
const { Guard } = require("../app/controls/guard");
const { translate } = require("../app/i18n");
const tr = (text, values) => translate("en", text, values);

const click = (effect) => ({ action: "click", x: 5, y: 5, effect });
const press = (text, effect) => ({ action: "press", text, effect });
const item = (name) => ({ name, role: "button" });
const browser = { id: "com.google.Chrome", name: "Google Chrome" };
const terminal = { id: "com.apple.Terminal", name: "Terminal" };
const chat = { id: "com.tinyspeck.slackmacgap", name: "Slack" };

test("buttons that pay, send or delete ask, whatever the model says", () => {
  for (const [name, kind] of [
    ["Pay $95.00", "pay"],
    ["Book now", "pay"],
    ["Place your order", "pay"],
    ["Subscribe", "pay"],
    ["Move to Trash", "delete"],
    ["Don’t Save", "delete"],
    ["Send", "send"],
    ["Post", "send"],
    ["Rename", "move"],
    ["Allow", "agree"],
    ["付款", "pay"],
    ["삭제", "delete"],
    ["Löschen", "delete"],
    ["Enviar", "send"],
    ["送信", "send"],
  ])
    assert.equal(cost(click("none"), { item: item(name) }), kind, name);
});

test("NFC normalization, Hebrew action verbs, and harmless cookie banners match upstream #965", () => {
  assert.equal(named("Lo\u0308schen"), "delete");
  for (const [label, kind] of [
    ["שלם", "pay"],
    ["מחק", "delete"],
    ["שלח", "send"],
    ["העבר", "move"],
    ["אפשר גישה", "agree"],
  ]) {
    assert.equal(cost(click("none"), { item: item(label) }), kind, label);
  }
  for (const benign of [
    "Allow all cookies",
    "允许所有 Cookie",
    "אפשר עוגיות",
  ]) {
    assert.equal(cost(click("none"), { item: item(benign) }), null, benign);
  }
});

test("listitem names are treated as content rather than commands in cost()", () => {
  const li = { name: "Delete notes.txt", role: "listitem" };
  assert.equal(cost(click("none"), { item: li }), null);
  assert.equal(needsHand(click("none"), null, li), true);
  assert.equal(
    cost(click("none"), { item: { name: "Delete", role: "button" } }),
    "delete",
  );
});

test("ordinary clicks and typing don’t ask", () => {
  for (const name of [
    "Search",
    "Next",
    "Bookmarks",
    "Order history",
    "Posts",
    "Reply",
    "Format",
    "Settings",
    "Close",
  ])
    assert.equal(cost(click(), { item: item(name) }), null, name);
  assert.equal(cost(click("none"), {}), null);
  for (const step of [
    { action: "type", text: "Buy in bulk" },
    { action: "right_click", x: 5, y: 5 },
    { action: "copy_region" },
    press("primary+c"),
    press("primary+shift+t"),
    press("backspace"),
    press("shift+enter"),
    press("enter", "none"),
  ])
    assert.equal(cost(step, { app: browser }), null, JSON.stringify(step));
});

test("a model can add a question but never remove one", () => {
  assert.equal(cost(click("pay"), { item: item("Continue") }), "pay");
  assert.equal(cost(click("none"), { item: item("Delete") }), "delete");
  // The more expensive of two readings wins.
  assert.equal(cost(click("send"), { item: item("Pay now") }), "pay");
  assert.equal(cost(click("made up"), { item: item("Continue") }), null);
});

test("anything Opensky can’t place asks first", () => {
  assert.equal(cost(click(), {}), "unknown");
  assert.equal(cost(press("enter"), { app: browser }), "unknown");
  assert.equal(cost(press("enter", "none"), { app: null }), "unknown");
  assert.equal(cost(press("primary+alt+shift+enter"), {}), "send");
  assert.equal(cost(press("meta+x"), { app: browser }), "unknown");
  assert.equal(
    cost(press("meta+x"), { app: browser, platform: "win32" }),
    "unknown",
  );
  assert.equal(
    cost(press("meta+r"), { app: browser, platform: "win32" }),
    "unknown",
  );
  assert.equal(
    cost(press("meta+s"), { app: browser, platform: "win32" }),
    null,
  );
  assert.equal(cost(press("meta"), { app: browser, platform: "win32" }), null);
  assert.equal(
    cost(press("meta+s"), { app: browser, platform: "darwin" }),
    "unknown",
  );
});

test("Return runs commands in a terminal and sends in a chat", () => {
  for (const id of [
    "com.apple.Terminal",
    "com.googlecode.iterm2",
    "com.microsoft.VSCode",
    "WindowsTerminal.exe",
    "powershell.exe",
    "cmd.exe",
    "Code.exe",
  ]) {
    const app = { id, name: id };
    assert.equal(cost(press("enter", "none"), { app }), "run", id);
    assert.equal(
      cost({ action: "type", text: "ls\n", effect: "none" }, { app }),
      "run",
      id,
    );
    assert.equal(cost(press("primary+v", "none"), { app }), "run", id);
  }
  assert.equal(cost(press("enter", "none"), { app: chat }), "send");
  assert.equal(
    cost(press("enter", "none"), { app: { id: "QQ.exe", name: "QQ" } }),
    "send",
  );
  assert.equal(
    cost({ action: "type", text: "hi\n", effect: "none" }, { app: chat }),
    "send",
  );
});

test("keys that delete files ask on each system", () => {
  const explorer = { id: "explorer.exe", name: "explorer" };
  assert.equal(cost(press("primary+backspace"), { app: browser }), "delete");
  assert.equal(cost(press("shift+delete"), { app: explorer }), "delete");
  for (const [platform, app, kind] of [
    ["win32", explorer, "delete"],
    ["win32", null, "delete"],
    ["win32", browser, null],
    ["darwin", browser, null],
  ])
    assert.equal(cost(press("delete"), { app, platform }), kind, platform);
});

test("paying, deleting, commands and unreadable buttons need a hand", () => {
  for (const kind of ["pay", "delete", "run", "unknown"])
    assert(needsHand(click(), kind, item("Continue")));
  assert(needsHand(click("none"), null, null));
  for (const kind of ["send", "move", "agree", null])
    assert(!needsHand(click(), kind, item("Continue")));
  assert(!needsHand({ action: "record" }, "record"));
});

test("the question names the action and shows the exact words", () => {
  const send = question(
    { step: click(), item: item("Send"), kind: "send", app: chat, words: "Hi" },
    tr,
    { voice: true, keys: "⌘ ⇧ Return", platform: "darwin" },
  );
  assert.equal(send.title, "Send this?");
  assert.match(send.details, /^“Hi”\nOpenDive will click “Send” in Slack\.$/);
  assert.equal(send.no, "Don’t send");
  assert.equal(send.how, "Say “Allow” or “Don’t send”");
  const pay = question(
    { step: click(), item: item("Pay $95"), kind: "pay", hand: true },
    tr,
    { voice: true, keys: "⌘ ⇧ Return" },
  );
  assert(!pay.spoken);
  assert.match(pay.how, /Voice can’t approve this/);
  assert.match(
    question({ step: click(), kind: "unknown", hand: true }, tr).details,
    /can’t read what this button does/,
  );
  assert.equal(
    question({ step: press("primary+shift+k"), kind: "unknown" }, tr, {
      platform: "win32",
    }).title,
    "Press Ctrl + Shift + K?",
  );
  assert.equal(
    question({ step: press("pagedown"), kind: "unknown" }, tr, {
      platform: "win32",
    }).title,
    "Press Page Down?",
  );
  assert.equal(
    question({ step: press("shift+pageup"), kind: "unknown" }, tr, {
      platform: "darwin",
    }).title,
    "Press ⇧ Page Up?",
  );
});

test("hidden characters and line breaks in text are visible", () => {
  assert.equal(visible("a\nb"), "a↵\nb");
  assert.equal(visible("pay‮tam"), "pay[U+202E]tam");
  assert.equal(visible("a​b\u0007"), "a[U+200B]b[U+0007]");
  assert.equal(visible("👩‍💻 ok"), "👩‍💻 ok");
});

test("only a whole “Allow” allows, and no is easy", () => {
  const words = { yes: "Allow", no: "Don’t send" };
  for (const text of ["Allow", "allow.", " ALLOW! "])
    assert.equal(spokenAnswer(text, words), true, text);
  for (const text of ["Don’t send", "dont send", "No", "Stop.", "cancel"])
    assert.equal(spokenAnswer(text, words), false, text);
  for (const text of [
    "",
    "allow it to run",
    "I would not allow that",
    "don't allow",
    "yes",
    "a loud",
  ])
    assert.notEqual(spokenAnswer(text, words), true, text);
  assert.equal(spokenAnswer("허용", { yes: "허용", no: "취소" }), true);
});

const block = (value) => {
  const samples = new Int16Array(320);
  samples.fill(value);
  return samples.buffer;
};
test("speech from before the question is never an answer to it", async () => {
  const answers = [];
  let clips = 0;
  const heard = new Answer({
    rate: 16000,
    words: { yes: "Allow", no: "Cancel" },
    answer: (yes) => answers.push(yes),
    transcribe: async () => (clips++, "Allow"),
  });
  const say = (loud, quiet) => {
    for (let i = 0; i < loud; i++) heard.audio(block(6000));
    for (let i = 0; i < quiet; i++) heard.audio(block(0));
  };
  say(30, 8); // Still finishing the earlier sentence.
  await new Promise(setImmediate);
  assert.equal(clips, 0);
  say(12, 30);
  await new Promise(setImmediate);
  assert.deepEqual(answers, [true]);
  heard.close();
  say(12, 30);
  await new Promise(setImmediate);
  assert.equal(clips, 1);
});

function setup({ name = "Search", mode = "matters", front, allow = true }) {
  const asked = [];
  const control = {
    id: "1",
    role: "button",
    name,
    x: 40,
    y: 40,
    width: 20,
    height: 20,
  };
  const guard = new Guard({
    bounds: () => ({ x: 0, y: 0, width: 100, height: 100 }),
    access: {
      close() {},
      run: async (method) =>
        method === "snapshot" ? { window: "w", controls: [control] } : true,
    },
    read: async () => "frame",
    patchMatches: () => true,
    approve: async (proposal) => (asked.push(proposal), allow),
    delay: async () => {},
    reviewMode: () => mode,
    front: front || (() => browser),
  });
  return { guard, asked };
}
const middle = { action: "click", x: 500, y: 500 };

test("the guard asks only for what could cost something", async () => {
  for (const [name, count] of [
    ["Search", 0],
    ["Send", 1],
  ]) {
    const { guard, asked } = setup({ name });
    await guard.observe("frame");
    await guard.before({ ...middle }, async () => {});
    assert.equal(asked.length, count, name);
  }
  const { guard, asked } = setup({ name: "Delete", allow: false });
  await guard.observe("frame");
  await assert.rejects(
    guard.before({ ...middle, effect: "none" }, async () => {}),
    /cancelled/,
  );
  assert.equal(asked[0].kind, "delete");
  assert(asked[0].hand);
});

test("a numbered choice and a saved workflow still ask every time", async () => {
  const { guard, asked } = setup({});
  guard.observation = {
    frame: "frame",
    map: [
      {
        number: 2,
        name: "Search",
        left: 0,
        top: 0,
        w: 1000,
        h: 1000,
        target: { window: "w", control: { id: "1" } },
      },
    ],
  };
  await guard.before({ ...middle }, async () => {});
  assert.equal(asked.length, 1);
  const saved = setup({});
  await saved.guard.observe("frame");
  await saved.guard.before({ ...middle }, async () => {}, {
    requireReview: true,
  });
  assert.equal(saved.asked.length, 1);
});

test("an answer about one app isn’t used in another", async () => {
  let app = chat;
  const { guard } = setup({ name: "Send", front: () => app });
  guard.approve = async () => {
    app = browser;
    return true;
  };
  await guard.observe("frame");
  await assert.rejects(
    guard.before({ ...middle }, async () => {}),
    /changed|moved|again/i,
  );
});

test("the words shown for Send are the ones typed in that app", async () => {
  let app = chat;
  const { guard, asked } = setup({ name: "Send", front: () => app });
  guard.wrote("See you at 6");
  await guard.observe("frame");
  await guard.before({ ...middle }, async () => {});
  assert.equal(asked[0].words, "See you at 6");
  app = browser;
  guard.reset();
  await guard.observe("frame");
  await guard.before({ ...middle }, async () => {});
  assert.equal(asked[1].words, "");
});

test("old words never appear in a question about something else", async () => {
  const send = async (change) => {
    let window = "one";
    const { guard, asked } = setup({ name: "Send", front: () => chat });
    const { run } = guard.access;
    guard.access.run = async (method, target) => {
      const result = await run(method, target);
      return method === "snapshot" ? { ...result, window } : result;
    };
    await guard.observe("frame");
    guard.wrote("See you at 6");
    await change?.(guard, (next) => (window = next));
    await guard.observe("frame");
    await guard.before({ ...middle }, async () => {});
    return asked.at(-1).words;
  };
  assert.equal(await send(), "See you at 6");
  // A new request in the same app and window.
  assert.equal(await send((guard) => guard.reset()), "");
  // Another window of the same app, or one that can't be identified.
  assert.equal(await send((_, open) => open("two")), "");
  assert.equal(await send((_, open) => open("")), "");
  // Another conversation in the same window.
  assert.equal(
    await send((guard) => guard.after({ action: "click", x: 9, y: 9 })),
    "",
  );
});

test("sending with a key shows words only from the same window", async () => {
  for (const [window, words] of [
    ["one", "See you at 6"],
    ["two", ""],
  ]) {
    const { guard, asked } = setup({ front: () => chat });
    let current = "one";
    guard.access.run = async (method) =>
      method === "snapshot" ? { window: current, controls: [] } : true;
    guard.wrote("See you at 6");
    await guard.map();
    current = window;
    await guard.observe("frame");
    await guard.before({ action: "press", text: "enter" }, async () => {}, {
      requireReview: true,
    });
    assert.equal(asked[0].words, words);
  }
});

test("a window opened after the last look never gets the old words or the key", async () => {
  const run = async ({ step, look, allowed }) => {
    let current = "one";
    const { guard, asked } = setup({ name: "Send", front: () => chat });
    const { run } = guard.access;
    guard.access.run = async (method, target) =>
      method === "snapshot"
        ? { ...(await run(method)), window: current }
        : target.window === current;
    const approve = guard.approve;
    guard.approve = async (proposal) => {
      current = allowed ?? current;
      return approve(proposal);
    };
    await guard.observe("frame");
    guard.wrote("See you at 6");
    await guard.observe("frame");
    await guard.observation.map;
    current = look ?? current;
    const done = guard.before(step, async () => {}, { requireReview: true });
    return { done, asked };
  };
  const enter = press("enter");
  for (const step of [enter, { ...middle }]) {
    const same = await run({ step });
    await same.done;
    assert.equal(same.asked[0].words, "See you at 6");
    for (const look of ["two", ""]) {
      const { done, asked } = await run({ step, look });
      await done.catch(() => {});
      assert.equal(asked[0].words, "", step.action + " " + look);
    }
  }
  // Another window came forward while the question was open.
  for (const allowed of ["two", ""]) {
    const { done } = await run({ step: enter, allowed });
    await assert.rejects(done, /target changed/);
  }
});

test("speech can't allow a numbered or saved step that pays, deletes or runs", async () => {
  const numbered = (name) => ({
    number: 2,
    name,
    left: 0,
    top: 0,
    w: 1000,
    h: 1000,
    target: { window: "w", control: { id: "1" } },
  });
  const heard = (proposal) => question(proposal, tr, { voice: true }).spoken;
  for (const [name, allowed] of [
    ["Search", true],
    ["Pay now", false],
    ["Delete", false],
  ]) {
    const { guard, asked } = setup({ name });
    guard.observation = { frame: "frame", map: [numbered(name)] };
    await guard.before({ ...middle }, async () => {});
    assert.equal(heard(asked[0]), allowed, name);
  }
  for (const [app, allowed] of [
    [chat, true],
    [terminal, false],
  ]) {
    const { guard, asked } = setup({ front: () => app, mode: "never" });
    await guard.observe("frame");
    await guard.before(press("enter"), async () => {}, { requireReview: true });
    assert.equal(heard(asked[0]), allowed, app.name);
  }
});

test("words typed in two steps are never quoted as the whole message", async () => {
  for (const step of [press("enter"), { ...middle }])
    for (const between of [
      null,
      { action: "scroll", dy: 1 },
      { ...middle, x: 9 },
    ]) {
      const { guard, asked } = setup({ name: "Send", front: () => chat });
      await guard.observe("frame");
      guard.wrote("Don’t ");
      if (between) await guard.after(between);
      await guard.observe("frame");
      guard.wrote("send the money");
      await guard.observe("frame");
      await guard.before(step, async () => {}, { requireReview: true });
      assert.equal(asked[0].words, "");
      // The next request starts over.
      guard.reset();
      await guard.observe("frame");
      guard.wrote("Hello");
      await guard.before(step, async () => {}, { requireReview: true });
      assert.equal(asked[1].words, "Hello");
    }
});

test("approval dialog ignores non-function listen options such as false when painted", async () => {
  const { EventEmitter } = require("node:events");
  const Module = require("node:module");
  const reviewPath = require.resolve("../app/controls/review");
  const ipcMain = new EventEmitter();
  const mainFrame = {};
  let activePanel;
  class FakeWindow extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
      mainFrame,
      setWindowOpenHandler() {},
      send() {},
    });
    constructor() {
      super();
      activePanel = this;
    }
    setContentProtection() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    loadFile() {
      return Promise.resolve();
    }
    getBounds() {
      return { x: 0, y: 0, width: 320, height: 200 };
    }
    setBounds() {}
    showInactive() {}
    isDestroyed() {
      return false;
    }
    destroy() {}
  }
  const fakeElectron = {
    BrowserWindow: FakeWindow,
    ipcMain,
    globalShortcut: { register: () => false, unregister() {} },
    screen: {
      getPrimaryDisplay: () => ({
        bounds: { x: 0, y: 0, width: 1280, height: 800 },
        workArea: { x: 0, y: 0, width: 1280, height: 760 },
      }),
    },
    nativeImage: {},
  };
  const origLoad = Module._load;
  delete require.cache[reviewPath];
  Module._load = (request, ...rest) =>
    request === "electron" ? fakeElectron : origLoad(request, ...rest);
  try {
    const { approve } = require("../app/controls/review");
    const controller = new AbortController();
    const pending = approve(
      {
        kind: "run",
        step: { action: "press", text: "win", effect: "none" },
        signal: controller.signal,
      },
      tr,
      {
        display: fakeElectron.screen.getPrimaryDisplay(),
        globalKeys: false,
        listen: false,
      },
    );
    await new Promise((r) => setImmediate(r));
    const event = { sender: activePanel.webContents, senderFrame: mainFrame };
    assert.doesNotThrow(() => ipcMain.emit("opensky:painted", event, 220));
    ipcMain.emit("opensky:review", event, false);
    assert.equal(await pending, false);
  } finally {
    Module._load = origLoad;
    delete require.cache[reviewPath];
  }
});

test("patchMatches ignores live-wallpaper full-screen drift on key steps while catching real click target swaps", () => {
  const Module = require("node:module");
  const reviewPath = require.resolve("../app/controls/review");
  const makeImage = (width, height, fill = 10, diffCount = 0) => {
    const buf = Buffer.alloc(width * height * 4, fill);
    for (let i = 0; i < diffCount * 4; i += 4) {
      buf[i] = 200;
      buf[i + 1] = 200;
      buf[i + 2] = 200;
    }
    return {
      isEmpty: () => width === 0 || height === 0,
      getSize: () => ({ width, height }),
      crop: ({ width: cw, height: ch }) =>
        makeImage(cw, ch, fill, Math.min(diffCount, cw * ch)),
      toBitmap: () => buf,
    };
  };
  const images = new Map([
    ["base", makeImage(100, 100, 10, 0)],
    ["shimmer", makeImage(100, 100, 10, 100)], // 1% changed -> within 2.5% click limit
    ["swapped", makeImage(100, 100, 10, 800)], // 8% changed -> swapped click target
    ["resized", makeImage(120, 100, 10, 0)],
  ]);
  const origLoad = Module._load;
  delete require.cache[reviewPath];
  Module._load = (request, ...rest) =>
    request === "electron"
      ? {
          BrowserWindow: function () {},
          ipcMain: {},
          globalShortcut: {},
          screen: {},
          nativeImage: { createFromDataURL: (key) => images.get(key) },
        }
      : origLoad(request, ...rest);
  try {
    const { patchMatches } = require("../app/controls/review");
    const stepClick = { action: "click", x: 500, y: 500 };
    assert.equal(patchMatches("base", "shimmer", stepClick), true);
    assert.equal(
      patchMatches("base", "shimmer", stepClick, { strict: true }),
      false,
    );
    assert.equal(patchMatches("base", "swapped", stepClick), false);
    assert.equal(patchMatches("base", "resized", stepClick), false);
    assert.equal(
      patchMatches("base", "swapped", { action: "type", text: "abc" }),
      true,
    );
    assert.equal(
      patchMatches("base", "resized", { action: "press", text: "enter" }),
      false,
    );
  } finally {
    Module._load = origLoad;
    delete require.cache[reviewPath];
  }
});

test("drag, hold, release, and middle_click follow approval cost and question formatting", () => {
  assert.equal(
    cost({ action: "middle_click", x: 10, y: 10, effect: "none" }, {}),
    null,
  );
  assert.equal(
    cost({ action: "drag", x: 1, y: 1, x2: 20, y2: 20, effect: "none" }, {}),
    null,
  );
  assert.equal(
    cost({ action: "drag", x: 1, y: 1, x2: 20, y2: 20, effect: "move" }, {}),
    "move",
  );
  assert.equal(
    cost({ action: "hold", text: "shift", effect: "none" }, {}),
    null,
  );
  assert.equal(
    cost(
      { action: "hold", text: "meta", effect: "none" },
      { platform: "darwin" },
    ),
    "unknown",
  );
  assert.equal(
    cost({ action: "release", text: "all", effect: "none" }, {}),
    null,
  );

  assert.equal(
    question(
      { step: { action: "drag", x: 1, y: 1, x2: 20, y2: 20 }, app: browser },
      tr,
    ).title,
    "Drag across the screen?",
  );
  assert.equal(
    question({ step: { action: "hold", text: "shift" }, app: browser }, tr)
      .title,
    "Hold shift?",
  );
  assert.equal(
    question({ step: { action: "release", text: "all" }, app: browser }, tr)
      .title,
    "Release all?",
  );
  assert.equal(
    question(
      {
        step: { action: "middle_click", x: 10, y: 10 },
        item: item("Tab"),
        app: browser,
      },
      tr,
    ).title,
    "Middle-click “Tab”?",
  );
});
