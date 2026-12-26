const { quickCommand } = require("./languages");
const { shortcut, isBrowserApp } = require("./shortcuts");
const { windowsApps } = require("./windows-apps");
const folders = ["desktop", "downloads", "documents", "pictures", "videos"];
const programs = {
  calendar: ["Calendar", "outlookcal:"],
  mail: ["Mail", "mailto:"],
  calculator: ["Calculator", "calc.exe"],
  notes: ["Notes", "notepad.exe"],
  files: ["Finder", "explorer.exe"],
  browser: ["Safari", "https://www.google.com"],
  settings: ["System Settings", "ms-settings:"],
  music: ["Music", "spotify:"],
  camera: ["Photo Booth", "microsoft.windows.camera:"],
  spotify: ["Spotify", "spotify:"],
  chrome: ["Google Chrome", "chrome.exe"],
  slack: ["Slack", "slack:"],
  textedit: ["TextEdit", "notepad.exe"],
  notepad: ["TextEdit", "notepad.exe"],
};
const appNames = [...Object.keys(programs), ...folders];
if (process.platform === "win32") appNames.push(...windowsApps);
// Names models often use for the same programs.
const aliases = {
  safari: "browser",
  "web browser": "browser",
  "default browser": "browser",
  "google chrome": "chrome",
  "microsoft edge": "edge",
  "microsoft word": "word",
  "microsoft excel": "excel",
  "microsoft teams": "teams",
  "visual studio code": "vscode",
  "vs code": "vscode",
  finder: "files",
  "file explorer": "files",
  "system settings": "settings",
  "system preferences": "settings",
  "photo booth": "camera",
  "apple music": "music",
  "tencent qq": "qq",
};
// "Chrome", "Google Chrome.app" and "Safari" mean listed programs.
function appName(text) {
  const name = text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\.app$/, "");
  return Object.hasOwn(aliases, name) ? aliases[name] : name;
}
// Every desktop driver accepts these chords.
const chordPattern =
  "(?:(?:(?:primary|ctrl|alt|shift|meta)\\s*\\+\\s*){0,4}(?:[a-z0-9,./=[\\]-]|f(?:1[0-2]|[1-9])|space|enter|tab|escape|backspace|delete|home|end|left|right|up|down|pageup|pagedown)|meta)";
const chordOnly = new RegExp("^" + chordPattern + "$", "i");
// Models and people spell the same keys many ways. Map every alias onto a
// canonical chord the drivers and chordPattern already accept.
const aliasKeys = {
  control: "ctrl",
  ctl: "ctrl",
  cmd: "primary",
  command: "primary",
  win: "meta",
  windows: "meta",
  super: "meta",
  os: "meta",
  gui: "meta",
  option: "alt",
  opt: "alt",
  return: "enter",
  cr: "enter",
  esc: "escape",
  del: "delete",
  bs: "backspace",
  spacebar: "space",
  "space bar": "space",
  arrowup: "up",
  arrow_up: "up",
  "arrow up": "up",
  arrowdown: "down",
  arrow_down: "down",
  "arrow down": "down",
  arrowleft: "left",
  arrow_left: "left",
  "arrow left": "left",
  arrowright: "right",
  arrow_right: "right",
  "arrow right": "right",
  pgup: "pageup",
  page_up: "pageup",
  "page up": "pageup",
  prior: "pageup",
  pgdn: "pagedown",
  page_down: "pagedown",
  "page down": "pagedown",
  next: "pagedown",
  equal: "=",
  equals: "=",
  minus: "-",
  dash: "-",
  hyphen: "-",
  comma: ",",
  period: ".",
  dot: ".",
  slash: "/",
  forwardslash: "/",
  bracketleft: "[",
  leftbracket: "[",
  bracketright: "]",
  rightbracket: "]",
};
// Empty components stay in the result so chordOnly and the drivers reject
// "+delete", "ctrl++a" and "ctrl+enter+" instead of dropping them. A literal
// plus stays unsupported: unshifted "=" types "=" on a US layout.
function normalizeShortcut(value) {
  return value
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\s*\+\s*/g, "+")
    .split("+")
    .map((part) => (Object.hasOwn(aliasKeys, part) ? aliasKeys[part] : part))
    .join("+");
}

// Workflows also accept these prefixes but their values are case-sensitive.
// Whisper can write the greeting as a sentence, such as “Hey OpenDive. Scroll down.”
function withoutCommandPrefix(input) {
  return input
    .replace(/^(?:hey,?\s+)?open\s*(?:dive|sky)[,.!]?\s+/i, "")
    .replace(/^(?:please,?\s+)?(?:can|could)\s+you\s+/i, "")
    .replace(/^please,?\s+/i, "");
}
function spoken(input) {
  const text = input
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/, "")
    .trim()
    .replace(/\s+/g, " ");
  return withoutCommandPrefix(text).replace(/,? please$/, "");
}
const chineseCommands = (language = "auto") =>
  ["auto", "zh", "zh-Hans", "zh-Hant"].includes(language);
const arrows = { 左: "left", 右: "right", 上: "up", 下: "down" };

function isCancelCommand(input, language = "auto") {
  if (typeof input !== "string" || !input.trim()) return false;
  const text = spoken(input);
  if (
    /^(?:cancel(?: (?:task|request))?|stop(?: (?:task|request))?)$/.test(text)
  )
    return true;
  if (
    chineseCommands(language) &&
    /^(?:取消(?:任务|任務)?|停止(?:任务|任務)?|中止(?:任务|任務)?)[。！？.!?]?$/.test(
      input.trim(),
    )
  )
    return true;
  if (spokenStop(input)) return true;
  return false;
}

function local(input, language, platform = process.platform, activeApp) {
  const typed = /^type ([\s\S]+)$/i.exec(input.trimStart());
  if (typed && typed[1].trim()) return { action: "type", text: typed[1] };
  const label = /^label ([\s\S]+)$/i.exec(input.trim());
  if (label) return { action: "label", text: label[1], x: 500, y: 400 };
  if (chineseCommands(language)) {
    const trimmed = input.trim();
    if (
      /^(?:打开|打開|开启|開啟) *(?:Google +)?Chrome[。！.!]?$/i.test(trimmed)
    )
      return { action: "open", text: "chrome" };
    if (
      platform === "win32" &&
      /^(?:打开|打開|开启|開啟) *(?:腾讯|騰訊)? *qq[。！.!]?$/i.test(trimmed)
    )
      return { action: "open", text: "qq" };
    if (
      isBrowserApp(activeApp) &&
      /^(?:刷新(?:页面|頁面|网页|網頁)?|重新(?:加载|載入))[。！.!]?$/.test(
        trimmed,
      )
    )
      return { action: "press", text: "primary+r" };
    if (/^(?:撤销|撤銷)[。！.!]?$/.test(trimmed))
      return { action: "press", text: "primary+z" };
    if (/^(?:下一页|下一頁|向下翻页|向下翻頁)[。！.!]?$/.test(trimmed))
      return { action: "scroll", dy: 850 };
    if (/^(?:上一页|上一頁|向上翻页|向上翻頁)[。！.!]?$/.test(trimmed))
      return { action: "scroll", dy: -850 };
    const arrow = /^按下?向([左右上下])[键鍵][。！.!]?$/.exec(trimmed);
    if (arrow) return { action: "press", text: arrows[arrow[1]] };
  }
  const text = spoken(input);
  // "Open up Safari", "open the calculator app" and "open my pictures folder".
  const open =
    /^open (?:up )?(?:(?:my|the) )?([a-z ]+?)(?: (app|folder))?$/.exec(text);
  if (open) {
    const name = appName(open[1]);
    const kind = open[2];
    if (
      (kind !== "app" && folders.includes(name)) ||
      (kind !== "folder" &&
        (Object.hasOwn(programs, name) ||
          (platform === "win32" && windowsApps.includes(name))))
    )
      return { action: "open", text: name };
  }
  const step = shortcut(text, platform, activeApp);
  if (step) return step;
  // Keep punctuation keys (press primary+.) intact and accept key aliases.
  // Normalize and validate each candidate in order: the raw text, then
  // prefixes stripped with the literal period kept, then the spoken form.
  // An invalid candidate falls through, so negations and added actions that
  // merely contain "press ..." stay rejected.
  const key = /^press ([\s\S]+)$/i;
  const spaced = input.trim().replace(/\s+/g, " ");
  for (const candidate of [input.trim(), withoutCommandPrefix(spaced), text]) {
    const chord = key.exec(candidate);
    if (!chord) continue;
    const press = normalizeShortcut(chord[1]);
    if (chordOnly.test(press)) return { action: "press", text: press };
  }
  if (text === "click") return { action: "click" };
  const record = /^record (\d+)(?: seconds?)?$/.exec(text);
  if (record) return { action: "record", seconds: +record[1] };
  return quickCommand(input, language);
}

// Only exact, single navigation commands can bypass a ChatGPT turn.
function navigation(step) {
  return (
    step?.action === "scroll" ||
    step?.action === "open" ||
    (step?.action === "press" &&
      /^(?:primary\+[0-9tfl=-]|ctrl\+(?:shift\+)?tab|pageup|pagedown|left|right|up|down)$/.test(
        step.text,
      ))
  );
}

// Resolve a short follow-up only after a successful local scroll. Never infer
// clicks, target coordinates, or a direction from a model's previous actions.
class LocalCommands {
  constructor(now = () => performance.now()) {
    this.now = now;
  }
  reset() {
    this.previous = null;
  }
  match(input, language = "auto", activeApp) {
    const step = this.peek(input, language, activeApp);
    this.reset();
    return step;
  }
  // The same answer, without using up the follow-up.
  peek(input, language = "auto", activeApp) {
    const { previous } = this;
    if (previous && this.now() - previous.at < 15000) {
      const normalized = spoken(input);
      if (
        /^(?:a little more|a bit more|scroll a little more)$/.test(
          normalized,
        ) ||
        (chineseCommands(language) &&
          /^(?:再滚动一点|再滾動一點|再捲動一點)[。！？.!?]?$/.test(
            input.trim(),
          ))
      )
        return { action: "scroll", dy: previous.direction * 200 };
      if (
        /^(?:another|one more)(?: full)? page$/.test(normalized) ||
        (chineseCommands(language) &&
          /^(?:再来一页|再來一頁)[。！？.!?]?$/.test(input.trim()))
      )
        return { action: "scroll", dy: previous.direction * 850 };
    }
    return local(input, language, process.platform, activeApp);
  }
  completed(step) {
    if (step.action === "scroll" && step.dy)
      this.previous = { at: this.now(), direction: Math.sign(step.dy) };
  }
}
const actions = [
  "open",
  "move",
  "click",
  "double_click",
  "right_click",
  "middle_click",
  "drag",
  "hold",
  "release",
  "scroll",
  "press",
  "type",
  "label",
  "box",
  "line",
  "copy_region",
  "inspect",
  "record",
  "wait",
];
const holdTargets = new Set([
  "ctrl",
  "shift",
  "alt",
  "meta",
  "primary",
  "mouse_left",
  "mouse_right",
  "mouse_middle",
]);
const holdAliases = {
  control: "ctrl",
  ctl: "ctrl",
  cmd: "primary",
  command: "primary",
  win: "meta",
  windows: "meta",
  super: "meta",
  gui: "meta",
  os: "meta",
  option: "alt",
  opt: "alt",
  mouse: "mouse_left",
  "mouse left": "mouse_left",
  "left mouse": "mouse_left",
  "mouse right": "mouse_right",
  "right mouse": "mouse_right",
  "mouse middle": "mouse_middle",
  "middle mouse": "mouse_middle",
};
function normalizeHoldTarget(value) {
  const key = String(value).toLowerCase().replace(/\s+/g, " ").trim();
  return Object.hasOwn(holdAliases, key) ? holdAliases[key] : key;
}
const { effects } = require("./controls/cost");
const number = { type: "number", minimum: 0, maximum: 1000 };
const { spokenStop } = require("./languages");
const maxSteps = 8;
// An AI that never finishes would click and cost money forever. Each request
// gets this many rounds. Then the person decides if it should go on.
const maxRounds = 20;
const longPause =
  "Paused · This is taking a while. Check the screen, then carry on if it’s going well.";
// A close-up only reads the screen, so asking again is safe.
class InvalidCloseup extends Error {
  constructor(hint) {
    super("Invalid region");
    this.hint = hint;
  }
}
const tool = {
  type: "function",
  name: "desktop",
  description: `Perform 1–${maxSteps} ordered actions per call, including waits. All positions and dimensions use 0 to 1000 on each axis. Inspect the new screen before the next batch.`,
  parameters: {
    type: "object",
    required: ["steps"],
    properties: {
      steps: {
        type: "array",
        minItems: 1,
        maxItems: maxSteps,
        items: {
          type: "object",
          required: ["action", "effect"],
          properties: {
            action: { type: "string", enum: actions },
            x: number,
            y: number,
            x2: number,
            y2: number,
            w: number,
            h: number,
            button: {
              type: "string",
              enum: ["left", "right", "middle"],
              description: "Mouse button for drag (default left).",
            },
            text: {
              type: "string",
              description:
                "Literal typing, label, shortcut, hold/release target (ctrl, shift, alt, meta, primary, mouse_left, mouse_right, mouse_middle, or all for release), or app name: " +
                appNames.join(", "),
            },
            dx: {
              type: "integer",
              description: "Horizontal scroll amount. Positive right.",
            },
            dy: {
              type: "integer",
              description: "Scroll amount. Positive down.",
            },
            seconds: {
              type: "number",
              description: "Recording length, 1–15 seconds",
            },
            controlId: {
              type: "string",
              description:
                "Optional control handle (e.g. 'c1') returned by opensky_observe(includeControls=true) for click or type actions. Coordinates x and y may be omitted when controlId is provided.",
            },
            headless: {
              type: "boolean",
              description:
                "Optional for click/type actions with controlId: prefer direct UIA pattern invocation (or ValuePattern.SetValue on editable fields) without moving the physical mouse, falling back to pointer interaction if unsupported.",
            },
            effect: {
              type: "string",
              enum: effects,
              // Small models picked “pay” for a pause button and “agree” for a
              // tab until none came first, with examples of its own. Larger ones
              // then missed a “Yes, continue” until they were told to go by the
              // request. Measure both before changing this.
              description:
                "What this step itself causes. Go by what the user asked for and what the screen says, not only by the name of the button. none: nothing from this list, such as opening, playing, choosing or typing. pay: spends money, such as buying, booking, ordering or subscribing. delete: removes anything. send: sends, posts, publishes or shares. move: moves or renames files. run: runs a command or a script. agree: accepts terms, installs something or gives access. Opensky asks the person first, except for none.",
            },
          },
        },
      },
    },
  },
};
function validate(steps, { requireEffect = false } = {}) {
  if (!Array.isArray(steps) || !steps.length || steps.length > maxSteps)
    throw Error(`Expected 1–${maxSteps} actions`);
  for (const s of steps) {
    if (!s || !actions.includes(s.action)) throw Error("Unsupported action");
    if (
      requireEffect
        ? typeof s.effect !== "string" || !effects.includes(s.effect)
        : s.effect !== undefined &&
          (typeof s.effect !== "string" || !effects.includes(s.effect))
    )
      throw Error("Invalid effect");
    const { action: a, x, y, w, h } = s;
    if (s.controlId !== undefined) {
      if (
        typeof s.controlId !== "string" ||
        !/^c[1-9]\d{0,3}$/.test(s.controlId)
      )
        throw Error("Invalid controlId");
      if (!a.includes("click") && a !== "type")
        throw Error("controlId is only valid on click or type actions");
    }
    if (s.headless !== undefined) {
      if (typeof s.headless !== "boolean") throw Error("Invalid headless flag");
      if (
        s.headless &&
        ((!a.includes("click") && a !== "type") || s.controlId == null)
      )
        throw Error("headless requires controlId on click or type actions");
    }
    if (
      ["open", "type", "press", "label", "hold", "release"].includes(a) &&
      (typeof s.text !== "string" || !s.text || s.text.length > 5000)
    )
      throw Error("Invalid text");
    if (a === "open") {
      const name = appName(s.text);
      if (!appNames.includes(name)) throw Error("Unsupported app");
      s.text = name;
    }
    if (a === "press") {
      s.text = normalizeShortcut(s.text);
      if (!chordOnly.test(s.text))
        throw Error("Unsupported shortcut: " + s.text.slice(0, 40));
    }
    if (a === "hold" || a === "release") {
      const target = normalizeHoldTarget(s.text);
      if (!(a === "release" && target === "all") && !holdTargets.has(target))
        throw Error("Unsupported hold target: " + s.text.slice(0, 40));
      s.text = target;
    }
    if (a === "scroll") {
      if (s.dx == null && s.dy == null) throw Error("Invalid scroll amount");
      for (const delta of [s.dx, s.dy]) {
        if (
          delta != null &&
          (!Number.isInteger(delta) || Math.abs(delta) > 3000)
        )
          throw Error("Invalid scroll amount");
      }
    }
    if (
      a === "record" &&
      (!Number.isInteger(s.seconds) || s.seconds < 1 || s.seconds > 15)
    )
      throw Error("Record 1–15 seconds");
    if (
      [
        "move",
        "drag",
        "label",
        "line",
        "box",
        "copy_region",
        "inspect",
      ].includes(a) ||
      x != null ||
      y != null
    ) {
      if (![x, y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1000))
        throw Error("Invalid position");
    }
    if (a === "drag") {
      if (![s.x2, s.y2].every((n) => Number.isFinite(n) && n >= 0 && n <= 1000))
        throw Error("Invalid position");
      if (s.button != null && !["left", "right", "middle"].includes(s.button))
        throw Error("Invalid mouse button");
    }
    if (
      ["box", "line", "copy_region", "inspect"].includes(a) &&
      (![w, h].every((n) => Number.isFinite(n) && n > 0) ||
        x + w > 1000 ||
        y + h > 1000)
    ) {
      if (a === "inspect") {
        throw new InvalidCloseup(
          "Use inspect with positive w and h and keep x + w and y + h at most 1000 on the 0–1000 full screen. To enlarge something inside the app, use the app's own button or shortcut.",
        );
      }
      throw Error("Invalid region");
    }
  }
  return steps;
}
// The same actions in nearly the same places.
const repeats = (before, now) =>
  before.length === now.length &&
  now.every((step, i) => {
    const old = before[i];
    return (
      step.action === old.action &&
      step.ref === old.ref &&
      step.text === old.text &&
      step.dy === old.dy &&
      Math.abs((step.x ?? 0) - (old.x ?? 0)) <= 25 &&
      Math.abs((step.y ?? 0) - (old.y ?? 0)) <= 25
    );
  });
// Only model tool calls must declare an effect. Opensky's own commands
// are checked locally without a model supplying their consequences.
function validateModel(steps) {
  const checked = validate(steps, { requireEffect: true });
  // A click without coordinates lands wherever the pointer rests. Reject it
  // if it names a target without a preceding move step in the same batch.
  let moved = false;
  for (const { action, x, text } of checked) {
    const named = typeof text === "string" && text.trim();
    if (action.includes("click") && x == null && named && !moved)
      throw Error("Invalid position");
    moved ||= action === "move";
  }
  return checked;
}
module.exports = {
  chineseCommands,
  spoken,
  withoutCommandPrefix,
  isCancelCommand,
  local,
  navigation,
  normalizeShortcut,
  normalizeHoldTarget,
  repeats,
  LocalCommands,
  programs,
  folders,
  validate,
  validateModel,
  tool,
  maxSteps,
  maxRounds,
  longPause,
  InvalidCloseup,
};
