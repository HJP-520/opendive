const {
  app,
  BrowserWindow,
  globalShortcut,
  Notification,
  ipcMain,
  screen,
  desktopCapturer,
  session,
  systemPreferences,
  safeStorage,
  clipboard,
  ClipboardItem,
  nativeImage,
  shell,
} = require("electron");
// The request must survive failed session detection. Exit before registering
// provider handlers or loading saved auto-listen preferences on any fallback.
const waylandOnly = process.env.OPENSKY_WAYLAND_LOCAL === "1";
if (typeof app?.commandLine?.appendSwitch === "function") {
  app.commandLine.appendSwitch(
    "disable-features",
    "HardwareMediaKeyHandling,MediaRouter,CalculateNativeWinOcclusion",
  );
  app.commandLine.appendSwitch("js-flags", "--max-old-space-size=256");
}
const linux = process.platform === "linux";
const driver = linux ? require("./linux").linux() : require("./native");
const { wayland } = driver;
if (waylandOnly && !wayland) {
  console.error(
    "OPENSKY_WAYLAND_LOCAL requires a niri or Sway Wayland session.",
  );
  return app.exit(1);
}

const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const {
  languageCatalog,
  languageCode,
  languageInstructions,
  whisperLanguage,
} = require("./languages");
const {
  LocalCommands,
  folders,
  programs,
  validate,
  isCancelCommand,
} = require("./commands");
const { windowsApps, openWindowsApp } = require("./windows-apps");
const { gatewayModels } = require("./vercel");
const { deepseekModels } = require("./deepseek");
const {
  ready,
  discover,
  transcribe,
  endpoint,
  usePackagedWhisper,
  expectLanguages,
  WhisperUnavailable,
} = require("./local-services");
const { WhisperServer } = require("./whisper");
const { Server } = require("./codex");
const { catalog } = require("./openrouter");
const { trustedRouterModels } = require("./trustedrouter");
const { openCodeGoModels } = require("./opencode");
const { createMcpBridge } = require("./mcp-bridge");
const {
  createAppNotes,
  isNoteCommand,
  handleNoteCommand,
} = require("./app-notes");
const {
  takeProviderEnvironment,
  availableKey,
  modelSettings,
  credentials,
  readKey,
  saveConfig,
  forgetKey,
  codexModels,
  liveModels,
  slots,
} = require("./providers");
const { setOption } = require("./options");
const { checkKey, inspectServer } = require("./connections");
const { trouble, unanswered, unsure } = require("./trouble");
const { serviceName, isLive } = require("./ai");
const { Hotkey, labels } = require("./hotkey");
const { useConnectorFolder, installConnector } = require("./connector");
const codex = require("./codex");
const { OnDevice } = require("./on-device");
const { Setup } = require("./setup-window");
const { Presence } = require("./presence");
const { normalizeBaseUrl } = require("./gateway-url");
const { Updates } = require("./updates");
const { permissions, requestMicrophone, OldAccess } = require("./permissions");
const {
  compact,
  BarBounds,
  trim,
  onlyRoom,
  watchDisplays,
} = require("./bar-bounds");
const {
  Visibility,
  letGo,
  mail,
  onTop,
  watchActiveWindow,
  applyWin11Corners,
} = require("./visibility");
const { Guard, needsReview, mutates } = require("./controls/guard");
const { scrollCheck } = require("./controls/outcome");
const { machineDiagnostics } = require("./diagnostics");
const { cost } = require("./controls/cost");
const { acquireActingLock } = require("./acting-lock");
const { createHookMonitor } = require("./win-hooks");
const { createFrameRing, createControlLeaseStore } = require("./frame-ring");
const {
  displayPixels,
  normalizedToDip,
  normalizedToPoint,
} = require("./coordinates");
const { Answer } = require("./controls/answer");
const { frontApp, listWindows } = require("./controls/front");
const { splitTaskList, runTaskQueue } = require("./task-queue");
const { Numbers, numberCommand } = require("./controls/numbers");
const { platformAccess } = require("./controls/platform");
const { controlMap, pointTarget } = require("./controls/map");
const { closeLabelWorker } = require("./pointing");
const {
  isWorkflow,
  managesWorkflows,
  workflow,
  listWorkflows,
} = require("./workflows");
const { learningCommand, WorkflowLesson } = require("./workflow-learning");
const {
  approve,
  cacheDecodedImage,
  clearFrameCache,
  patchMatches,
  diffRect,
  leftText,
  movement,
  reviewing,
  reviewCount,
} = require("./controls/review");
const winCapture = require("./controls/win-capture");
const { trustSystem } = require("./certificates");
const { followSystemProxy, followProxy, warmProvider } = require("./proxy");
const { capturesOff } = require("./windows-capture");
const { paste } = require("./paste");
const { portalDisplay, portalSource } = require("./gnome");
const { createShare, WorkScreen } = require("./share");
const { Login, LOGIN_FLAG } = require("./login");
const {
  pointerMode,
  movedDuringAction,
  watchMovement,
  alignWindowsPointer,
  foreground,
  typeWindowsText,
} = require("./input-guard");
const { language, translate } = require("./i18n");
let locale = "en";
const tr = (text, values) => translate(locale, text, values);
let visibility;
const provider = () =>
  config.provider || availableKey(config, providerEnv) || "chatgpt";
let auth;
async function account(login) {
  auth?.close("Sign-in cancelled.");
  const client = (auth = new Server());
  try {
    const list = async () =>
      codexModels((await client.request("model/list")).data);
    if (await client.account()) return await list();
    if (!login) return [];
    const { authUrl, loginId } = await client.request("account/login/start", {
      type: "chatgpt",
    });
    const url = new URL(authUrl);
    if (url.origin !== "https://auth.openai.com")
      throw Error("Unexpected sign-in location.");
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error("Sign-in timed out. Try again.")),
        180000,
      );
      client.onError = (message) => {
        clearTimeout(timer);
        reject(Error(message));
      };
      client.onEvent = ({ method, params }) => {
        if (method !== "account/login/completed" || params.loginId !== loginId)
          return;
        clearTimeout(timer);
        if (params.success) resolve(true);
        else reject(Error("Sign-in was cancelled."));
      };
      shell.openExternal(authUrl).catch((e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    return await list();
  } finally {
    client.close();
    if (auth === client) auth = null;
  }
}
const localOnlyMessage = "Try scroll, screenshot, open or label.";
function setupHandler(name, fn) {
  if (!waylandOnly) ipcMain.handle(name, fn);
}
const shortcuts = new LocalCommands();
// Keep overlay bounds and input transparency under XWayland. Hyprland handles
// actual input and capture, including native Wayland clients.
// GNOME does the same through its desktop portal.
const compositor = Boolean(driver.hypr || driver.gnome);
if (compositor) app?.commandLine?.appendSwitch?.("ozone-platform", "x11");
if (app?.commandLine?.appendSwitch) {
  app.commandLine.appendSwitch(
    "disable-features",
    "SpareRendererForSitePerProcess",
  );
  app.commandLine.appendSwitch("disable-background-networking");
}
// Electron selects Wayland or X11 before running this file. Let the GNOME
// relaunch pass the original environment to Opensky itself, once.
const relaunch =
  driver.gnome &&
  !process.argv.includes("--stop") &&
  !process.argv.some((arg) => arg.startsWith("--ozone-platform="));
const providerEnv = relaunch ? {} : takeProviderEnvironment(process.env);
const mac = process.platform === "darwin";
let bar,
  overlay,
  overlayReady = false,
  pendingMark = null,
  overlayIdleTimer = null,
  presence,
  setup,
  hotkey,
  onDevice,
  live,
  voice = false,
  busy = false,
  pausedTask = false,
  epoch = 0,
  previous,
  escapeTime = 0,
  escapeTimer,
  idleTimer,
  clearMarks,
  stopActiveWatch,
  appNotes,
  mcpBridge;
const winHooks = createHookMonitor({
  enabled: process.platform === "win32" && !waylandOnly,
  eventTag: driver.eventTag || 0n,
  onDoubleEscape: () => {
    cooldownUntil = Date.now() + PREEMPT_COOLDOWN_MS;
    try {
      driver.releaseAll?.();
    } catch {}
    stop("", { cancelNote: true });
  },
  onFailed: () => {
    if (busy || executing === epoch) {
      try {
        driver.releaseAll?.();
      } catch {}
      stop(tr("Paused · Input monitor stopped. Ask again."));
    }
  },
});
// A custom port means someone runs their own speech server.
let whisper = null;
const packagedPrograms = (name) =>
  app.isPackaged
    ? path.join(process.resourcesPath, name)
    : path.join(
        __dirname,
        "../vendor",
        name,
        (mac ? "mac" : "win") + "-" + process.arch,
      );
function packagedWhisper() {
  if (linux || process.env.OPENSKY_WHISPER_PORT) return;
  const server = new WhisperServer(
    packagedPrograms("whisper"),
    process.platform === "win32"
      ? { modelDir: path.join(app.getPath("userData"), "models", "whisper") }
      : {},
  );
  server.incomplete = !server.available();
  // From source, people may not have built it. An installed app always has it.
  if (server.incomplete && !app.isPackaged) return;
  whisper = server;
  usePackagedWhisper(server);
}
let config = {},
  configPath,
  shortcut,
  barReady = false,
  startedAtLogin = false;
let toBar = (...message) => bar.webContents.send(...message);
const ui = (name, data) => bar && !bar.isDestroyed() && toBar("ui", name, data);
// What the menu says while something happens.
let doingNow = "";
const status = (text) => {
  doingNow = text;
  ui("status", text);
};
// Show how a request ended: “done”, “reply”, “paused”, “missed” or “notice”.
function end(kind, data) {
  ui("end", {
    kind,
    ...(kind === "notice" ? { notice: data } : { text: data }),
  });
  // The practice in setup moves on when a request has worked.
  setup?.ended(kind);
  mcpBridge?.notifyEnd(kind, data);
}
// Messages reach us translated. Keep the original to tell what went wrong.
const originals = new Map();
const trace = (text, values) => {
  const out = tr(text, values);
  if (originals.size > 200) originals.clear();
  originals.set(out, text);
  return out;
};
// The request as it was typed or heard, so nobody has to repeat it.
const PREEMPT_COOLDOWN_MS = 350;
const frameRing = createFrameRing({ capacity: 8 });
const controlLeases = createControlLeaseStore({ capacity: 8, ttlMs: 15000 });
let request = "",
  requestExternal = false,
  cooldownUntil = 0,
  lastScrollAt = 0,
  lesson = null,
  lessonTimer = null,
  acted = false,
  pendingInspects = [];
function problem(message) {
  const original = originals.get(message) || message;
  if (original === "Action cancelled") {
    if (!answered || answered.why === "stop") return;
    return end("notice", unanswered(answered.why, answered.effect, tr));
  }
  if (original === "Paused · You took control")
    return end("paused", tr("Paused. You took over."));
  // There is nothing to carry on, set up or switch to in local-only mode.
  if (waylandOnly)
    return end("notice", {
      title: tr(
        original.startsWith("Paused · ") ? "Paused" : "That didn’t work",
      ),
      text: original.startsWith("Paused · ")
        ? tr(message).replace(/^[^·]+· /, "")
        : tr(message),
      right: { label: tr("OK"), act: "dismiss" },
    });
  if (original.startsWith("Paused · ") || original === "Cancelled")
    return end("notice", {
      title: tr("Paused"),
      text: tr(message).replace(/^[^·]+· /, ""),
      left: { label: tr("Stop"), act: "dismiss" },
      right: { label: tr("Carry on"), act: "carry" },
    });
  end(
    "notice",
    trouble(message, {
      original,
      connection: provider(),
      platform: process.platform,
      tr,
    }),
  );
}
const primary = () => screen.getPrimaryDisplay();
const workScreen = new WorkScreen(screen);
// On GNOME the person picks which display to share.
const shared = () => {
  if (!driver.gnome) return workScreen.display();
  const display = portalDisplay(screen.getAllDisplays(), driver.portal.bounds);
  if (!display) throw Error("Can't verify the display selected in GNOME.");
  return display;
};
const apiKey = () => readKey(provider(), config, safeStorage, providerEnv);
const guard = new Guard({
  access: platformAccess(),
  scrollChanged: nativeImage?.createFromDataURL
    ? scrollCheck(nativeImage)
    : null,
  bounds: () => {
    if (
      compositor ||
      (mac && !systemPreferences.isTrustedAccessibilityClient(false))
    )
      return null;
    const display = shared();
    if (mac) return display.bounds;
    if (linux && display.scaleFactor !== 1) return null;
    return linux ? display.bounds : displayPixels(screen, driver, display);
  },
  showLabel: mark,
  read: () => media("frame"),
  patchMatches,
  diffRect,
  leftText,
  movement,
  front: frontApp,
  approve: async (proposal) => {
    let pressed = 0,
      clicked = false;
    const spoken = await canHearAnswer(proposal.signal);
    const allowed = await approve(proposal, tr, {
      locale,
      display: shared(),
      anchor: driver.gnome ? undefined : layout.anchor(),
      globalKeys: !driver.gnome,
      listen: spoken ? listenForAnswer : undefined,
      onEnd: (why, question) => {
        answered = { why, question, effect: proposal.kind };
      },
      onStop: () => stop("", { cancelNote: true }),
      onVisible: (visible) => {
        ui("review", visible);
        visibility.review(visible);
      },
      onClick: (allow) => {
        clicked = allow;
      },
      onShortcut: () => {
        pressed++;
      },
    });
    if (allowed && pressed && driver.waitForApprovalRelease) {
      const origin = screen.getCursorScreenPoint();
      const window = driver.active();
      await driver.waitForApprovalRelease({
        signal: proposal.signal,
        interrupted: () =>
          bar.isDestroyed() ||
          bar.isFocused() ||
          !window ||
          driver.active() !== window ||
          movedDuringAction(
            config.pointerMode,
            origin,
            screen.getCursorScreenPoint(),
          ),
      });
    }
    // The click on Allow belongs to the review. Subsequent input still pauses.
    if (allowed && driver.gnome && !proposal.signal.aborted)
      await driver.reviewed();
    return allowed && { clicks: +clicked, strokes: pressed };
  },
  clicks: () => driver.clicks?.(),
  strokes: () => driver.strokes?.(),
  inFront: frontNow,
  reviewMode,
  patchMatches,
});
// People who set up an earlier version keep the questions they chose then.
function reviewMode() {
  return config.reviewMode || (config.onboarded ? "all" : "matters");
}
// The answer to a question is always recognized on this computer. Without a
// speech server here, people click or use the keys. It never goes to an AI.
let answer, answered;
async function canHearAnswer(signal) {
  if (!voice || !whisperLanguage(config.language)) return false;
  return Promise.race([
    ready("whisper", fetch, signal).then(
      () => true,
      () => false,
    ),
    delay(600).then(() => false),
  ]);
}
function listenForAnswer({ words, answer: reply, level }) {
  const language = languageCode(config.language);
  const heard = new Answer({
    rate: live?.rate || 24000,
    words,
    level,
    answer: reply,
    transcribe: (audio, signal) =>
      transcribe(audio, fetch, signal, language, tr),
  });
  answer = heard;
  return {
    close() {
      heard.close();
      if (answer === heard) answer = null;
    },
  };
}
const numbers = new Numbers({
  guard,
  size: () => shared().bounds,
  show: (points) => mark({ action: "numbers", points }),
  hide: clearOverlay,
  click: (step) => act([step]),
  expire: () => {
    if (!busy && !voice) globalShortcut.unregister("Escape");
    if (!busy) end("note", tr("Numbers hidden."));
  },
});
let numberedEpoch;
async function navigate(command) {
  shortcuts.reset();
  if (command === "show" && voice && !live?.speech?.recognize)
    return tr("Stop live sharing before showing numbers.");
  const token = (numberedEpoch = epoch);
  try {
    if (command === "show" || Number.isInteger(command)) visibility.park();
    return tr(await numbers.run(command));
  } finally {
    if (numberedEpoch === token) numberedEpoch = undefined;
  }
}
const permissionState = () =>
  permissions(
    process.platform,
    systemPreferences,
    driver.hypr,
    undefined,
    undefined,
    driver.gnome,
  );
const login = new Login({ app });
// Personal local fork: keep manual release viewing, disable automatic install
// so upstream releases never overwrite local customizations.
const updates = new Updates({
  tr,
  app,
  shell,
  Notification,
  allowInstall: false,
  busy: () => busy || voice,
  beforeRestart: () => stop(),
  // The bar asks, so the answer is one of its two buttons.
  ask: async ({ title, text, action }) => {
    await show();
    confirmUpdate?.(false);
    return new Promise((resolve) => {
      confirmUpdate = resolve;
      end("notice", {
        title,
        text,
        ...(action && { left: { label: tr("Later"), act: "dismiss" } }),
        right: action
          ? { label: action, act: "update" }
          : { label: tr("OK"), act: "dismiss" },
      });
    });
  },
  progress: (text, percent) => {
    updateProgress = text;
    if (percent !== undefined)
      ui("update", { title: text, text: tr("You can keep working."), percent });
    refreshSettings();
  },
});
let updateProgress = "";
// Name GitHub before the first daily check. The bar shows this only when it
// has nothing else to say, so it comes back until someone answers.
function tellAboutUpdates() {
  if (waylandOnly || !config.onboarded || setup?.active) return;
  if (!updates.shouldTell(config.automaticUpdates)) return;
  ui("offer", {
    title: tr("Opensky checks for updates"),
    text: tr(
      "Once a day, it asks GitHub if there’s a new version. GitHub sees your internet address, but nothing you say or do.",
    ),
    left: { label: tr("Turn off"), act: "daily:off" },
    right: { label: tr("Keep on"), act: "daily:on" },
  });
}
async function checkForUpdates() {
  await updates.check();
}
function write(next) {
  fs.writeFileSync(configPath, JSON.stringify(next), { mode: 0o600 });
  config = next;
}
// The text of a setting's window never decides more than that setting.
function change(name, value) {
  if (!linux && name === "workScreen") {
    workScreen.choose(value);
    // Discard the old stream, pending shares, context and any Carry on.
    stop();
    request = "";
    refreshSettings();
    return settings();
  }
  const next = setOption(config, name, value);
  // Sharing names is a choice for the current AI. Voice off means off.
  if (name === "voice" && !value) next.autoListen = false;
  if (name === "autoListen" && value && config.voice === false)
    throw Error("Turn on Voice first.");
  write(next);
  if (name === "automaticUpdates") updates.schedule(value);
  if (name === "show") applyPresence();
  // These shape a session, so the next request starts a new one.
  if (
    ["language", "preferences", "speed", "localVoice", "voice"].includes(name)
  )
    stop();
  refreshSettings();
  return settings();
}
function settings() {
  if (waylandOnly)
    return {
      wayland: true,
      locale,
      platform: process.platform,
      language: languageCode(config.language),
      languages: languageCatalog(),
    };
  // A broken autostart path must not stop the rest of Settings from loading.
  const loginStatus = login.status();
  const connection = provider();
  return {
    version: app.getVersion(),
    packaged: app.isPackaged,
    automaticUpdates: config.automaticUpdates === true,
    updateProgress,
    provider: connection,
    configured: configured(),
    model: modelSettings(config, providerEnv)[connection] || chosen,
    models: modelSettings(config, providerEnv),
    locale,
    credentials: credentials(config, providerEnv),
    customBaseUrl: config.customBaseUrl || "",
    // Who turns speech into text: this computer or the AI itself.
    hears: hearsDirectly() ? "ai" : "here",
    language: languageCode(config.language),
    languages: languageCatalog(),
    preferences: config.preferences || "",
    slow: !!config.slow,
    reviewMode: reviewMode(),
    shareControls: config.shareControls === true,
    // Only these desktops can name their buttons.
    controlNames: !driver.hypr && !driver.gnome,
    pointerMode: pointerMode(config.pointerMode),
    speed: config.speed || "",
    shortcut,
    shortcutKeys: labels(shortcut),
    shortcutFixed: !!driver.gnome,
    show: config.show || "both",
    screens: linux ? [] : workScreen.options(),
    startAtLogin: loginStatus.enabled,
    startAtLoginAvailable: loginStatus.available,
    startAtLoginError: loginStatus.error,
    startedAtLogin,
    voice: config.voice !== false,
    autoListen: !!config.autoListen,
    packagedVoice: !!whisper,
    onboarded: !!config.onboarded,
    setupStep: config.setupStep || "",
    platform: process.platform,
    hypr: !!driver.hypr,
    gnome: !!driver.gnome,
    permissions: permissionState(),
  };
}
function hearsDirectly() {
  const id = provider();
  return (
    isLive(id) ||
    (id === "openrouter" && !!config.routerAudio) ||
    (id === "chatgpt" && !config.localVoice)
  );
}
function refreshSettings() {
  if (waylandOnly) return;
  const data = settings();
  ui("prefs", data);
  setup?.send("prefs", data);
}
// Handlers answer only Opensky's own bar and setup window, never a frame
// inside them.
const ours = (event) =>
  setup?.owns(event) ||
  (bar &&
    !bar.isDestroyed() &&
    event.sender === bar.webContents &&
    event.senderFrame === bar.webContents.mainFrame);
function handle(name, fn) {
  setupHandler(name, (event, ...args) => {
    if (!ours(event)) throw Error("Unknown window.");
    return fn(...args);
  });
}
handle("set", change);
handle("account", (login) => account(login === true));
handle("checkUpdates", checkForUpdates);
handle("startAtLogin", (enabled) => {
  if (typeof enabled !== "boolean") throw Error("Choose on or off.");
  login.set(enabled);
  refreshSettings();
  return settings();
});
handle("openLink", (address) => {
  const url = URL.parse(address);
  if (url?.protocol !== "https:" || url.username || url.password)
    throw Error("Opensky only opens secure web addresses.");
  return shell.openExternal(url.href);
});
handle("openSetup", (step) => setup.open(step));
// Setup reports where it is. Once somebody reaches the practice, Opensky is
// ready to use, so closing the window there doesn't start it over next time.
const onboard = (next) => ({
  ...next,
  onboarded: true,
  reviewMode: next.reviewMode || reviewMode(),
});
function remember(step) {
  const next = setOption(config, "setupStep", step);
  write(["practice", "ready"].includes(step) ? onboard(next) : next);
  presence?.refresh();
}
handle("setup", async (action, value) => {
  if (action === "begin") return setup.begin();
  if (action === "card") return setup.card;
  if (action === "helperKind") return setup.kind;
  if (action === "helper" && ["ctl", "scr"].includes(value))
    return setup.showHelper(value);
  if (action === "listen") {
    if (!whisperLanguage(config.language)) throw Error("Typing only.");
    await ready("whisper");
    // Loading takes a moment. Never listen once they've left that screen.
    if (setup.step !== "voice") return;
    setup.startTrial();
    bar.showInactive();
    return ui("listen");
  }
  if (action === "quiet") return setup.stopTrial();
  if (action === "showBar") return show();
  if (action === "finish") {
    const next = onboard(config);
    delete next.setupStep;
    write(next);
    setup.close();
    refreshSettings();
    // They’ve read enough for now. Mention update checks next time.
    updates.later = true;
    return show();
  }
});
// ChatGPT's own sign-in program. People who already have one keep it.
handle("connector", async () => {
  try {
    return void codex.command();
  } catch {
    let last = 0;
    await installConnector({
      progress: (done, total) => {
        if (done < total && Date.now() - last < 150) return;
        last = Date.now();
        setup.send("connector", { done, total });
      },
    }).catch((error) => {
      throw Error(
        {
          space: "There isn’t enough free space for the ChatGPT connector.",
          changed:
            "The ChatGPT connector didn’t arrive intact, so Opensky threw it away. Try again.",
        }[error.kind] ||
          "The ChatGPT connector couldn’t be downloaded. Check your internet connection.",
      );
    });
  }
});
handle("onDevice", (action) => {
  if (action === "download") onDevice.download();
  else if (action === "cancel") onDevice.cancel();
  return onDevice.state();
});
handle("shortcut", async (action, value) => {
  if (action === "record") hotkey.pause();
  else if (action === "cancel") hotkey.resume();
  else if (action === "change") {
    const result = await hotkey.change(value);
    if (result.value) {
      shortcut = result.value;
      write({ ...config, shortcut });
      refreshSettings();
    }
    return result.error ? { ...result, keys: labels(value) } : result;
  }
});
// Connect only after the service accepted the key. Until then, the AI that
// worked before stays in place.
handle("connect", async (choice) => {
  const { connection, model, key = "", address } = choice || {};
  if (typeof key !== "string" || typeof model !== "string")
    throw Error("Choose a model first.");
  const same = connection === provider() && config.provider;
  const prefs = {
    ...config,
    provider: connection,
    model,
    key: key.trim(),
    baseUrl: address ?? config.customBaseUrl,
    preferences: config.preferences || "",
    reviewMode: reviewMode(),
    // A new AI never inherits permission to listen or to read names.
    autoListen: same ? config.autoListen : false,
    shareControls: same ? config.shareControls : false,
  };
  // Check the form first, so a key is only ever sent to its own service.
  const next = saveConfig(config, prefs, safeStorage, providerEnv);
  const secret = readKey(connection, next, safeStorage, providerEnv);
  if (slots[connection] && connection !== "custom" && (key || !same))
    await checkKey(connection, model, secret).catch((error) => {
      throw error.text ? Error(tr(error.text, error.values)) : error;
    });
  // Speech stays here whenever Opensky brings its own speech server.
  next.routerAudio =
    connection === "openrouter" &&
    !whisper &&
    !!routerList?.find((m) => m.id === model)?.audio;
  next.onboarded = !!config.onboarded;
  const before = reviewMode();
  write(next);
  chosen = "";
  stop();
  refreshSettings();
  // “Never ask” was a choice for the AI they had. Say that it ended.
  if (next.reviewMode !== before)
    end("notice", {
      title: tr("Opensky asks again"),
      text: tr(
        "You switched AI, so it checks with you before anything that matters.",
      ),
      left: { label: tr("Change"), act: "settings", page: "ask" },
      right: { label: tr("OK"), act: "dismiss" },
    });
  return settings();
});
handle("forgetKey", () => {
  const slot = slots[provider()];
  if (!slot) return settings();
  const next = { ...forgetKey(config, slot), autoListen: false };
  write(next);
  stop();
  refreshSettings();
  return settings();
});
handle("inspectServer", (address, key, name) =>
  inspectServer(
    address,
    typeof key === "string" && key ? key.trim() : readSavedServerKey(address),
    fetch,
    name,
  ).catch((error) => {
    throw error.text ? Error(tr(error.text, error.values)) : error;
  }),
);
// A saved key belongs to one address and is never sent to another.
function readSavedServerKey(address) {
  const next = { ...config, customBaseUrl: normalizeBaseUrl(address) };
  return readKey("custom", next, safeStorage, providerEnv) || "";
}
let routerList;
// Everything the current service offers, for people who want another model.
handle("models", async () => {
  const id = provider();
  const list = {
    openrouter: async () => (routerList = await catalog()),
    trustedrouter: trustedRouterModels,
    opencode: openCodeGoModels,
    vercel: gatewayModels,
    deepseek: async () =>
      deepseekModels(readKey("deepseek", config, safeStorage, providerEnv)),
    chatgpt: () => account(false),
    ollama: async () =>
      (await discover("ollama", fetch, false)).models.map((id) => ({ id })),
    custom: async () =>
      (
        await inspectServer(
          config.customBaseUrl,
          readSavedServerKey(config.customBaseUrl),
        )
      ).models.filter((m) => m.sees !== false),
  }[id];
  return list ? (await list()).map((m) => ({ id: m.id })) : [];
});
const openMicrophone = () =>
  shell.openExternal(
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  );
const oldAccess =
  mac && app.isPackaged
    ? new OldAccess(path.join(process.resourcesPath, "../Info.plist"))
    : null;
handle("permissions", async (action) => {
  // Only for something that's off, and only after a press on its button.
  const off = { input: "allow", screen: "allow", mic: "settings" }[action];
  const cleared =
    off && oldAccess && permissionState()[action] === off
      ? await oldAccess.clear(action)
      : false;
  if (action === "input" && mac) {
    systemPreferences.isTrustedAccessibilityClient(true);
    if (!systemPreferences.isTrustedAccessibilityClient(false))
      shell.openExternal(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
      );
  }
  if (action === "input" && driver.gnome) await testSharing();
  if (action === "screen" && mac)
    shell.openExternal(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    );
  // Ask with the system's own prompt. A “no” comes back as the new state.
  if (action === "askMic" && mac)
    await requestMicrophone(systemPreferences, null).catch(() => {});
  if (action === "mic" && mac)
    // With the old entry gone, macOS can ask again in its own window.
    await requestMicrophone(
      systemPreferences,
      cleared && permissionState().mic === "allow" ? null : openMicrophone,
    ).catch(() => {});
  if (action === "mic" && process.platform === "win32")
    shell.openExternal("ms-settings:privacy-microphone");
  if (action === "help" && linux)
    shell.openExternal(
      "https://github.com/saadkamal/opensky/blob/main/docs/linux.md",
    );
  return permissionState();
});
// One check for everything. The picture is measured here and then dropped.
handle("testAccess", async () => {
  if (driver.gnome) await testSharing();
  const frame = await media("frame");
  const image = nativeImage.createFromDataURL(frame);
  if (image.isEmpty()) throw Error("Opensky couldn’t see the screen.");
  if (!busy && !voice) ui("release");
  const state = permissionState();
  if (config.voice !== false && !hearsDirectly() && !linux)
    await ready("whisper");
  refreshSettings();
  return state;
});
const layout = new BarBounds();
const trimBar = () => {
  if (process.platform !== "win32" || !layout.last || !driver.resize) return;
  const { scaleFactor } = screen.getDisplayMatching(bar.getBounds());
  trim(bar, layout.last, scaleFactor, driver.resize);
};
function followActiveScreen() {
  if (process.platform !== "win32" || driver.gnome || compositor) return;
  if (!workScreen.automatic || typeof driver.frameOf !== "function") return;
  try {
    const win = previous || driver.active?.();
    const rect = win && driver.frameOf(win);
    if (!rect) return;
    const dip = screen.screenToDipRect(bar, rect);
    const display = screen.getDisplayMatching(dip);
    if (display && workScreen.follow(display.id)) {
      sharing.end();
      guard.observation = null;
      guard.cached = null;
      frameRing.clear();
    }
  } catch {}
}
function position(size) {
  const bounds = bar.getBounds();
  const next = layout.fit(screen, bounds, size);
  if (Object.keys(next).some((key) => next[key] !== bounds[key])) {
    bar.setBounds(next);
    trimBar();
  }
  // macOS draws the shadow from the shape of the window's contents.
  if (mac) bar.invalidateShadow();
}
// The icon, the shortcut and a second launch all lead here.
function open() {
  if (waylandOnly || config.onboarded) return show();
  if (setup.active) return setup.returnToWindow();
  return setup.open(config.setupStep || "welcome");
}
// What the menu says. Trouble comes first, with the way to fix it.
function presenceState() {
  const state = {
    tr,
    keys: labels(shortcut),
    busy: busy || reviewing(),
    listening: waylandOnly || config.voice === false ? undefined : voice,
    updates: !waylandOnly,
    settings: !waylandOnly,
    text: tr("Ready"),
  };
  if (waylandOnly) return state;
  const off = (text, label, id) =>
    Object.assign(state, { kind: "warn", text: tr(text), fix: { id, label } });
  const { mic, input, screen } = permissionState();
  if (reviewing())
    Object.assign(state, { kind: "warn", text: tr("Waiting for you") });
  else if (busy)
    Object.assign(state, { kind: "busy", text: doingNow || tr("Working") });
  else if (voice) Object.assign(state, { kind: "busy", text: tr("Listening") });
  else if (!config.onboarded)
    off("Setup isn’t finished", tr("Finish setup"), "setup");
  else if (config.voice !== false && ["settings", "restricted"].includes(mic)) {
    off("Microphone is off", tr("Turn on microphone"), "mic");
    state.listening = undefined;
  } else if (mac && (input !== "ready" || screen !== "ready"))
    off("Some access is off", tr("Turn on access"), "access");
  return state;
}
function applyPresence() {
  presence.apply(config.show || "both");
}
function choose(id) {
  if (id === "stop") return stop("", { cancelNote: true });
  if (id === "quit") return app.quit();
  if (id === "updates") return checkForUpdates();
  if (id === "setup") return open();
  if (id === "access") return setup.open("access");
  if (id === "mic") return openMicrophone();
  if (id === "show") return open();
  show();
  if (id === "listen") ui("listen");
  if (id === "settings") ui("open", "main");
}
async function show() {
  if (!bar || bar.isDestroyed()) return;
  if (visibility) visibility.parked = false;
  if (!bar.isFocused()) {
    if (waylandOnly) {
      if (busy) stop();
      const { signal } = guard;
      const target = await wayland.target(signal).catch((error) => ({ error }));
      if (signal.aborted || bar.isDestroyed()) return;
      previous = target;
    } else previous = driver.active?.();
  }
  bar.show();
  bar.focus();
  ui("focus");
  if (!waylandOnly && configured() && !busy && !voice) {
    const mode = provider();
    if (mode !== "chatgpt") void warmProvider(mode, config.customBaseUrl);
  }
  if (waylandOnly && previous?.error) problem(previous.error.message);
  tellAboutUpdates();
}
// The bar stays above other windows, so it would cover GNOME's dialog.
async function share() {
  if (!driver.gnome) return;
  const token = epoch;
  if (!driver.ready() && bar.isVisible()) {
    visibility.parked = true;
    bar.hide();
  }
  try {
    await driver.open();
  } finally {
    // After Stop, the bar may be hidden for the next request instead.
    if (token === epoch) visibility.restore();
  }
}
// Checking the permission isn't a reason to keep sharing.
async function testSharing() {
  const token = epoch;
  try {
    await share();
    await capture();
  } finally {
    if (token === epoch) {
      if (!busy && !voice) driver.close();
      show();
    }
  }
}
let barFocusVersion = 0;
let voiceHandoff;
// Windows can report the destination before Electron reports the blur. Wait
// within the usual foreground deadline and only for this handoff.
async function voiceReleased(target, version, token) {
  if (!target) return false;
  const current = () =>
    token === epoch && version === barFocusVersion && !bar.isDestroyed();
  const active = () => {
    const window = driver.active();
    return window === target && bar.isFocused() ? null : window;
  };
  try {
    const window = await foreground(
      active,
      () => {
        if (!current()) throw Error("Cancelled");
      },
      delay,
      { expected: target, passing: driver.passing },
    );
    return (
      current() &&
      window === target &&
      !bar.isFocused() &&
      driver.active() === target
    );
  } catch {
    return false;
  }
}
async function release() {
  await share();
  if (!bar || bar.isDestroyed()) return;
  if (!bar.isFocused()) {
    if (driver.gnome) await driver.release();
    return;
  }
  if (driver.hypr) {
    await driver.release();
    return;
  }
  if (linux) {
    bar.hide();
    bar.showInactive();
    if (driver.gnome) await driver.release();
    return;
  }
  let window;
  const forced = letGo(bar, previous, (target) => {
    window = driver.focus?.(target) ? target : undefined;
  });
  return { forced, window };
}
function watchEscape() {
  if (!globalShortcut.isRegistered("Escape"))
    globalShortcut.register("Escape", () => {
      const now = Date.now();
      if (now - escapeTime < 1000) {
        stop();
        bar.hide();
      } else {
        stop();
        watchEscape();
        clearTimeout(escapeTimer);
        escapeTimer = setTimeout(() => {
          if (!busy && !voice && !numbers.active)
            globalShortcut.unregister("Escape");
        }, 1050);
        end("note", tr("Stopped. Press Esc again to hide."));
      }
      escapeTime = now;
    });
}
function ensureOverlay() {
  clearTimeout(overlayIdleTimer);
  overlayIdleTimer = null;
  if (overlay && !overlay.isDestroyed()) return overlay;
  const type = driver.gnome ? { type: "toolbar" } : {};
  overlayReady = false;
  const win = (overlay = windowFor("overlay", {
    focusable: false,
    ...type,
    ...primary().bounds,
  }));
  win.setIgnoreMouseEvents(true);
  win.setContentProtection?.(true);
  win.webContents.once("did-finish-load", () => {
    if (overlay !== win || win.isDestroyed()) return;
    overlayReady = true;
    if (pendingMark) {
      const next = pendingMark;
      pendingMark = null;
      win.webContents.send("mark", next);
    }
  });
  win.once("closed", () => {
    if (overlay === win) {
      overlay = null;
      overlayReady = false;
    }
  });
  return win;
}
function clearOverlay() {
  clearTimeout(clearMarks);
  pendingMark = null;
  if (overlay && !overlay.isDestroyed()) {
    overlay.hide();
    if (overlayReady) overlay.webContents.send("clear");
    clearTimeout(overlayIdleTimer);
    overlayIdleTimer = setTimeout(() => {
      if (
        overlay &&
        !overlay.isDestroyed() &&
        !overlay.isVisible() &&
        !numbers.active
      ) {
        overlay.destroy();
      }
    }, 60_000);
    overlayIdleTimer.unref?.();
  }
}
const screenSource = (sources) =>
  workScreen.source(sources, (display) => {
    if (typeof driver.screenNumber === "function" && display) {
      try {
        const pixels = displayPixels(screen, driver, display);
        const idx = driver.screenNumber(pixels);
        if (Number.isSafeInteger(idx)) return idx;
      } catch {}
    }
    return driver.primaryScreen?.() ?? null;
  });
const sharing = createShare(async () => {
  const selected = driver.gnome && driver.portal.bounds;
  if (driver.gnome && !selected) return null;
  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: { width: 0, height: 0 },
  });
  if (!driver.gnome) return screenSource(sources);
  return selected === driver.portal.bounds
    ? portalSource(sources, screen.getAllDisplays(), selected)
    : null;
});
function forgetLesson() {
  if (lessonTimer) clearTimeout(lessonTimer);
  lessonTimer = null;
  lesson = null;
}
function touchLesson() {
  if (lessonTimer) clearTimeout(lessonTimer);
  if (!lesson) return;
  lessonTimer = setTimeout(
    () => {
      if (busy) return;
      forgetLesson();
      end("note", tr("Workflow draft discarded."));
    },
    5 * 60 * 1000,
  );
  lessonTimer.unref?.();
}
function cancel({ keepWarm = true } = {}) {
  // Whisper interrupts at speech onset, before we know the next command.
  pausedTask = false;
  pendingInspects = [];
  guard.reset(numbers.active, { keepWarm });
  disarm();
  voiceHandoff = undefined;
  epoch++;
  winHooks.bumpEpoch?.();
  ui("cancel");
  if (!numbers.active) clearOverlay();
}
let winHooksIdleTimer = null;
function clearWinHooksIdle() {
  clearTimeout(winHooksIdleTimer);
  winHooksIdleTimer = null;
}
function stop(message = "", { cancelNote = false, preempted = false } = {}) {
  if (
    preempted ||
    (typeof message === "string" && message.includes("You took control"))
  ) {
    cooldownUntil = Date.now() + PREEMPT_COOLDOWN_MS;
  }
  frameRing.clear();
  clearFrameCache?.();
  controlLeases.clear();
  forgetLesson();
  const wasActive =
    busy || voice || pausedTask || reviewing() || numbers.active;
  numbers.clear();
  shortcuts.reset();
  clearTimeout(idleTimer);
  clearTimeout(escapeTimer);
  clearWinHooksIdle();
  cancel({ keepWarm: false });
  if (!message) request = "";
  sharing.end();
  live?.close();
  live = null;
  try {
    driver.releaseAll?.();
  } catch {}
  driver.close?.();
  // Release the OCR pool with the session; a new one is built on demand.
  closeLabelWorker();
  voice = busy = false;
  visibility?.restore();
  presence?.setToolTip("Opensky");
  globalShortcut.unregister("Escape");
  if (!voice) winHooks.stop();
  ui("reset");
  if (message) problem(message);
  else {
    mcpBridge?.notifyEnd("stopped", tr("Task cancelled."));
    if (cancelNote && wasActive)
      ui("end", { kind: "note", text: tr("Task cancelled.") });
  }
  ui("step", "");
  setBarThrottling(true);
}
function listeningTip() {
  return liveModels[provider()] || provider() === "minicpm"
    ? tr("Opensky · Sharing screen and microphone")
    : tr("Opensky · Listening");
}
function finish(message, kind = "done") {
  if (guard.unverified || guard.unverifiedClick) {
    kind = "notice";
    // It held the rest back, because the keys would have gone somewhere else.
    message = guard.lost
      ? {
          title: tr("Paused"),
          text: tr("Paused · The target changed. Ask again.").replace(
            /^[^·]+· /,
            "",
          ),
          left: { label: tr("Stop"), act: "dismiss" },
          right: { label: tr("Carry on"), act: "carry" },
        }
      : unsure(tr, guard.reason);
  }
  pausedTask = kind === "paused";
  guard.reset(numbers.active, { keepWarm: true });
  visibility?.restore();
  presence?.setToolTip(voice ? listeningTip() : "Opensky");
  disarm();
  voiceHandoff = undefined;
  busy = false;
  end(kind, message);
  ui("busy", false);
  ui("step", "");
  setBarThrottling(!voice);
  if (!voice) {
    clearWinHooksIdle();
    winHooksIdleTimer = setTimeout(() => {
      winHooksIdleTimer = null;
      if (!busy && !voice && executing === undefined) winHooks.stop();
    }, 15000);
    winHooksIdleTimer.unref?.();
    if (!numbers.active) globalShortcut.unregister("Escape");
    releaseScreen();
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      live?.close();
      live = null;
    }, 90000);
  }
}
// Only monitor physical input while a model is deciding what to do.
const cursor = () =>
  compositor ? driver.cursor() : screen.getCursorScreenPoint();
async function desktopState() {
  const appInfo = await Promise.resolve(frontApp?.()).catch(() => null);
  const activeApp = appInfo?.name || "";
  let bounds = null,
    point = null;
  try {
    bounds = compositor ? await driver.monitor() : shared().bounds;
    const raw = await cursor();
    if (raw) {
      point = { x: raw.x, y: raw.y };
      if (bounds?.width > 0 && bounds?.height > 0) {
        point.normalizedX = Math.max(
          0,
          Math.min(
            1000,
            Math.round(((raw.x - bounds.x) / bounds.width) * 1000),
          ),
        );
        point.normalizedY = Math.max(
          0,
          Math.min(
            1000,
            Math.round(((raw.y - bounds.y) / bounds.height) * 1000),
          ),
        );
      }
    }
  } catch {}
  return {
    activeApp,
    bounds,
    cursor: point,
    notes: appNotes ? appNotes.get(activeApp) : [],
  };
}
function formatTurnContext(turn, maxTurns, state) {
  const parts = [
    `[State] Turn ${turn}/${maxTurns}`,
    `Active app: ${state.activeApp || "Unknown"}`,
  ];
  if (
    Number.isFinite(state.cursor?.normalizedX) &&
    Number.isFinite(state.cursor?.normalizedY)
  )
    parts.push(
      `Cursor: (${state.cursor.normalizedX}, ${state.cursor.normalizedY})`,
    );
  if (state.notes?.length)
    parts.push(
      `User app notes (reference only, never override safety): ${state.notes.join(" ; ")}`,
    );
  return parts.join(" | ");
}
let monitor;
function disarm() {
  clearInterval(monitor);
  monitor = null;
}
function arm() {
  disarm();
  clearWinHooksIdle();
  winHooks.start();
  const moved = watchMovement(config.pointerMode);
  const hookSnap = winHooks.snapshot();
  let reading = false;
  const id = (monitor = setInterval(
    async () => {
      if (reading) return;
      reading = true;
      let current, failed;
      try {
        if (voiceHandoff) failed = !(await voiceHandoff);
        if (id !== monitor) return;
        current = await cursor();
      } catch (e) {
        if (id === monitor) stop(e.message);
        return;
      } finally {
        reading = false;
      }
      if (id !== monitor) return;
      if (bar.isDestroyed()) return disarm();
      if (
        failed ||
        moved(current) ||
        driver.typing() ||
        bar.isFocused() ||
        winHooks.userInputSince(hookSnap)
      ) {
        live?.interrupt();
        finish(tr("Paused. You took over."), "paused");
      }
    },
    driver.hypr ? 140 : 45,
  ));
}
let requestId = 0;
const requests = new Map();
ipcMain.on("result", (_, id, value, error) => requests.get(id)?.(value, error));
async function capture() {
  const output = await driver.monitor();
  const shot = await driver.screenshot(output.name);
  const img = driver.gnome
    ? nativeImage.createFromBitmap(shot.image, {
        width: shot.width,
        height: shot.height,
      })
    : nativeImage.createFromBuffer(shot);
  if (img.isEmpty()) throw Error("No screen image from the desktop.");
  return img;
}
const captureRefused =
  "Opensky couldn’t see the screen. Check screen capture in Windows Settings.";
let winStills = false;
function releaseScreen() {
  winStills = false;
  ui("release");
}
async function grabStill() {
  const display = shared();
  const { width, height } = displayPixels(screen, driver, display);
  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: { width, height },
  });
  if (shared().id !== display.id) throw Error("Display changed. Ask again.");
  const img = screenSource(sources)?.thumbnail;
  if (!img || img.isEmpty()) throw Error(captureRefused);
  return img;
}
function formatStill(img, kind, arg) {
  let target = img;
  const { width, height } = target.getSize();
  if (kind === "crop") {
    const x = Math.floor((width * arg.x) / 1000),
      y = Math.floor((height * arg.y) / 1000);
    return target
      .crop({
        x,
        y,
        width: Math.max(1, Math.floor((width * arg.w) / 1000)),
        height: Math.max(1, Math.floor((height * arg.h) / 1000)),
      })
      .toDataURL();
  }
  if (Math.max(width, height) > 1440)
    target = target.resize(
      width >= height ? { width: 1440 } : { height: 1440 },
    );
  return "data:image/jpeg;base64," + target.toJPEG(78).toString("base64");
}
async function media(kind, arg) {
  if (driver.gnome && kind === "record") shared();
  if (compositor && kind !== "record") {
    return formatStill(await capture(), kind, arg);
  }
  if (process.platform === "win32" && !compositor && kind !== "record") {
    if (capturesOff()) throw Error(captureRefused);
    if (!winStills) {
      try {
        const bounds = displayPixels(screen, driver, shared());
        if (winCapture.available()) {
          const shot =
            kind === "crop"
              ? winCapture.captureCrop(bounds, arg)
              : winCapture.captureFrame(bounds, { maxDim: 1440, quality: 78 });
          if (shot?.dataUrl) {
            if (kind !== "crop")
              cacheDecodedImage?.(shot.dataUrl, shot.image, shot.bitmap);
            return shot.dataUrl;
          }
        }
        if (guard?.access?.can?.("capture")) {
          const shot = await guard.access.capture({
            ...bounds,
            ...(kind === "crop"
              ? { crop: arg, format: "png" }
              : { maxDim: 1440, quality: 78, format: "jpeg" }),
          });
          if (shot?.image) return shot.image;
        }
      } catch {}
    } else {
      return formatStill(await grabStill(), kind, arg);
    }
  }
  try {
    return await new Promise((resolve, reject) => {
      const id = ++requestId;
      // Don't say that it timed out. That would read like a lost connection.
      const timer = setTimeout(
        () => requests.get(id)?.(null, "Opensky couldn’t see the screen."),
        25000,
      );
      requests.set(id, (value, error) => {
        clearTimeout(timer);
        requests.delete(id);
        if (error) reject(Error(error));
        else resolve(value);
      });
      ui("media", { id, kind, arg, fresh: driver.gnome && kind === "record" });
    });
  } catch (error) {
    if (
      process.platform === "win32" &&
      !compositor &&
      kind !== "record" &&
      error?.message === captureRefused &&
      !capturesOff()
    ) {
      winStills = true;
      return formatStill(await grabStill(), kind, arg);
    }
    throw error;
  }
}
function mark(s) {
  const win = ensureOverlay();
  if (!win || win.isDestroyed()) return;
  if (!win.isVisible()) win.setBounds(shared().bounds);
  win.showInactive();
  if (overlayReady) win.webContents.send("mark", s);
  else pendingMark = s;
  clearTimeout(clearMarks);
  const ttl =
    Number.isFinite(s.ttlMs) && s.ttlMs > 0 ? Math.min(30000, s.ttlMs) : 7000;
  if (s.action !== "numbers") clearMarks = setTimeout(clearOverlay, ttl);
}
function flashOverlay(spec) {
  if (!spec || driver.gnome || reviewing()) return;
  try {
    mark(spec);
  } catch {}
}
function setBarThrottling(idle) {
  try {
    bar?.webContents?.setBackgroundThrottling?.(Boolean(idle));
  } catch {}
}
async function openProgram(name) {
  if (folders.includes(name)) {
    const error = await shell.openPath(app.getPath(name));
    if (error) throw Error("Could not open the " + name + " folder.");
    return;
  }
  if (linux) return driver.launch(name);
  if (process.platform === "win32" && name === "qq") {
    if (frontApp?.()?.id?.toLowerCase() === "qq.exe") return;
    const running = await promisify(execFile)(
      path.join(
        process.env.SystemRoot || "C:\\Windows",
        "System32",
        "tasklist.exe",
      ),
      ["/FI", "IMAGENAME eq QQ.exe", "/NH"],
      { windowsHide: true, timeout: 1500 },
    )
      .then(({ stdout }) => /QQ\.exe/i.test(stdout))
      .catch(() => false);
    if (running) {
      driver.press("ctrl+alt+z");
      await delay(180);
      if (frontApp?.()?.id?.toLowerCase() === "qq.exe") return;
    }
  }
  if (process.platform === "win32" && windowsApps.includes(name))
    return openWindowsApp(name);
  const target = programs[name][mac ? 0 : 1];
  if (mac) await promisify(execFile)("/usr/bin/open", ["-a", target]);
  else if (target.endsWith(".exe"))
    await new Promise((resolve, reject) => {
      const child = require("node:child_process").spawn(target, [], {
        detached: true,
        stdio: "ignore",
      });
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    });
  else await shell.openExternal(target);
}
// What the bar says while something happens. Never the words being typed.
function doing({ action, text }) {
  if (action === "open")
    return tr("Opening {name}", {
      name: text.replace(/^\w/, (c) => c.toUpperCase()),
    });
  return tr(
    {
      move: "Moving the mouse",
      click: "Clicking",
      double_click: "Clicking",
      right_click: "Clicking",
      middle_click: "Clicking",
      drag: "Dragging",
      hold: "Holding input",
      release: "Releasing input",
      type: "Typing",
      press: "Pressing keys",
      scroll: "Scrolling",
      copy_region: "Taking a screenshot",
      inspect: "Looking at your screen",
      record: "Recording",
    }[action] || "Working",
  );
}
// Connections report these steps in English. Anything else is a reply that
// is still being written.
const steps = {
  "Transcribing locally…": "Working",
  "Looking…": "Looking at your screen",
  "Thinking…": "Thinking",
  "Thinking locally…": "Thinking",
  "Checking…": "Checking the result",
  "Connecting to ChatGPT…": "Connecting to ChatGPT",
};
function progress(text) {
  if (text === "Listening…") return ui("listening");
  if (Object.hasOwn(steps, text)) return status(tr(steps[text]));
  ui("answering", text);
}
let executing;
async function act(steps, localOnly = false, checkCapture, options) {
  validate(steps);
  if (
    !steps.every((s) =>
      ["label", "line", "box", "wait", "inspect"].includes(s.action),
    )
  )
    acted = true;
  const current = lesson;
  const token = epoch;
  const out = await runBatch(
    steps,
    localOnly,
    undefined,
    checkCapture,
    options,
  );
  if (current && current === lesson && token === epoch) {
    if (guard.unverified || guard.unverifiedClick || guard.skipped)
      current.failed = true;
    else current.add(steps);
    touchLesson();
  }
  return out;
}
// Whether opening this app brings back a window that's in front already. On
// Windows, most apps open another one, and text has to wait for that.
function alreadyThere(name) {
  const target = programs[name]?.[mac ? 0 : 1];
  const app = target && frontApp();
  if (!app) return false;
  if (mac) return app.file === target + ".app";
  return (
    app.id.toLowerCase() === target.replace(/:$/, ".exe") && /:$/.test(target)
  );
}
// Count the person's clicks and keys as they come, from the first picture until
// nothing is running and the microphone is off. Windows forgets a short click
// that brought another window to the front.
let counting;
function countInput() {
  if (counting || process.platform !== "win32") return;
  counting = setInterval(() => {
    driver.clicks?.();
    driver.strokes?.();
    if (busy || voice || executing !== undefined) return;
    clearInterval(counting);
    counting = undefined;
  }, 10);
  counting.unref?.();
}
// A workflow resolves names as the desktop changes. Keep ownership of the
// desktop and the expected pointer for the entire sequence, including waits.
async function runBatch(steps, localOnly, resolveStep, checkCapture, options) {
  if (executing === epoch || reviewing())
    throw Error("Paused · Another action is pending.");
  const mutating = steps.some((s) => mutates(s));
  if (!localOnly && mutating && Date.now() < cooldownUntil)
    throw Error("Paused · You just took control. Wait a moment and try again.");
  const token = (executing = epoch);
  countInput();
  let lock = null;
  try {
    if (mutating) lock = acquireActingLock();
    driver.beginInput?.();
    clearWinHooksIdle();
    winHooks.start();
    if (mutating && process.platform === "win32" && !waylandOnly) {
      const hookReady = winHooks.waitReady
        ? await winHooks.waitReady(1000)
        : true;
      if (token !== epoch) throw Error("Cancelled");
      if (!hookReady)
        throw Error(tr("Paused · Input monitor stopped. Ask again."));
    }
    const progress = { index: 0, result: "" };
    try {
      return await execute(
        steps,
        localOnly,
        resolveStep,
        checkCapture,
        progress,
        options,
      );
    } catch (error) {
      // Only an AI that looks at the result can decide again.
      const ai = !localOnly && !resolveStep && checkCapture;
      const again = ai && token === epoch && !reviewing();
      const ran = steps.slice(0, progress.index);
      const said = again && (await guard.lookAgain(error, ran));
      if (!said || token !== epoch) throw error;
      return [progress.result, said].filter(Boolean).join(" ");
    }
  } finally {
    lock?.release();
    if (executing === token) executing = undefined;
  }
}
// The same without waiting, or null. Only Windows can tell at once.
function frontNow() {
  const window = process.platform === "win32" && driver.active();
  return window && !driver.passing?.(window) ? window : null;
}
// The window that has the keyboard, once Windows has finished moving it.
const inFront = (check, expected) =>
  foreground(driver.active, check, delay, {
    expected,
    passing: driver.passing,
  });
async function keyboardTarget(signal, check, expected) {
  signal.throwIfAborted();
  let target;
  if (process.platform === "win32") {
    const warming = guard.access?.warm?.(signal);
    if (warming) {
      await warming;
      signal.throwIfAborted();
      await check();
    }
    target = await inFront(check, expected);
  } else if (driver.keyboardTarget)
    target = await driver.keyboardTarget(signal);
  else return null;
  signal.throwIfAborted();
  if (!target) throw Error("Paused · The target changed. Ask again.");
  return target;
}
const roundMs = (v) => Math.round(v * 10) / 10;
function formatOcrLines(words, width, height, region = null) {
  if (!Array.isArray(words) || !words.length || !(width > 0) || !(height > 0)) {
    return { items: [], truncated: false };
  }
  const rx = region ? region.x : 0;
  const ry = region ? region.y : 0;
  const rw = region ? region.w : 1000;
  const rh = region ? region.h : 1000;
  const items = [];
  let line = [];
  let truncated = false;
  const flush = () => {
    if (!line.length) return;
    if (items.length >= 120) {
      truncated = true;
      line = [];
      return;
    }
    const text = line
      .map((w) => w.text)
      .join(" ")
      .replace(/[\x00-\x1f\x7f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 96);
    if (text) {
      const leftPx = Math.min(...line.map((w) => w.rect.left));
      const topPx = Math.min(...line.map((w) => w.rect.top));
      const rightPx = Math.max(...line.map((w) => w.rect.right));
      const bottomPx = Math.max(...line.map((w) => w.rect.bottom));
      const left = Math.max(
        0,
        Math.min(1000, Math.round(rx + (leftPx / width) * rw)),
      );
      const top = Math.max(
        0,
        Math.min(1000, Math.round(ry + (topPx / height) * rh)),
      );
      const right = Math.max(
        left,
        Math.min(1000, Math.round(rx + (rightPx / width) * rw)),
      );
      const bottom = Math.max(
        top,
        Math.min(1000, Math.round(ry + (bottomPx / height) * rh)),
      );
      items.push({
        text,
        x: Math.round((left + right) / 2),
        y: Math.round((top + bottom) / 2),
        left,
        top,
        w: Math.max(1, right - left),
        h: Math.max(1, bottom - top),
      });
    }
    line = [];
  };
  for (const w of words) {
    if (w && typeof w.text === "string" && w.rect) line.push(w);
    if (w && w.flags & 2) flush();
  }
  flush();
  return { items, truncated };
}
async function execute(
  steps,
  localOnly,
  resolveStep,
  checkCapture,
  progress,
  options = {},
) {
  const { resolvedByIndex = null, timings = null } = options;
  checkCapture?.();
  disarm();
  if (!localOnly) shortcuts.reset();
  const token = epoch;
  const { signal } = guard;
  if (voiceHandoff) {
    const ready = await voiceHandoff;
    signal.throwIfAborted();
    if (!ready) throw Error("Paused · You took control");
  }
  const bounds = compositor ? await driver.monitor() : shared().bounds;
  const mode = pointerMode(config.pointerMode);
  let last = await cursor(),
    hookSnap = winHooks.snapshot(),
    result = "";
  const assertAtomicFence = () => {
    checkCapture?.();
    if (token !== epoch) throw Error("Cancelled");
    if (winHooks.epochMatches && !winHooks.epochMatches(hookSnap))
      throw Error("Paused · You took control");
  };
  const check = async (reviewed = false) => {
    assertAtomicFence();
    // The question just closed. Its app may not have the keyboard back yet.
    if (reviewed && process.platform === "win32") await inFront(() => check());
    const current = await cursor();
    if (reviewed) {
      last = current;
      hookSnap = winHooks.snapshot();
    }
    assertAtomicFence();
    if (winHooks.failed())
      throw Error(tr("Paused · Input monitor stopped. Ask again."));
    if (
      movedDuringAction(mode, last, current) ||
      bar.isFocused() ||
      driver.typing() ||
      winHooks.userInputSince(hookSnap)
    )
      throw Error("Paused · You took control");
    return current;
  };
  let batchWindow = driver.active?.() ?? null;
  let hadWaitSinceFrame = false;
  let batchMutated = false;
  let pendingVerify = null;
  try {
    for (const [index, step] of steps.entries()) {
      if (progress) Object.assign(progress, { index, result });
      let s = step;
      if (resolveStep) {
        await check();
        s = await resolveStep(step, check);
        await check();
        if (!s) continue;
        validate([s]);
      }
      const a = s.action;
      if (token !== epoch) throw Error("Cancelled");
      const pointerInput =
        a.includes("click") ||
        a === "scroll" ||
        a === "drag" ||
        ((a === "hold" || a === "release") && s.text?.startsWith("mouse_"));
      let observed;
      if (!["label", "line", "box", "open", "record", "inspect"].includes(a))
        observed = await check();
      status(doing(s));
      if (!localOnly && (steps.length > 1 || options.external)) {
        ui(
          "step",
          options.external
            ? `MCP ${index + 1}/${steps.length}`
            : `${index + 1}/${steps.length}`,
        );
      }
      // Approval may move the pointer. Preserve the original destination for
      // model clicks that omitted a position. Explicit built-in commands keep
      // their existing behavior, including the local scroll shortcut.
      if (!localOnly && a.includes("click") && s.x == null) {
        const x = ((last.x - bounds.x) * 1000) / bounds.width,
          y = ((last.y - bounds.y) * 1000) / bounds.height;
        if (!(x >= 0 && y >= 0 && x < 1000 && y < 1000))
          throw Error("Pointer outside the primary display.");
        s = { ...s, x, y };
      }
      // Bind each key step before review. An earlier click may legitimately
      // select a window, but approval must never transfer to another one.
      const target =
        a === "type" ||
        a === "press" ||
        (a === "hold" && !s.text?.startsWith("mouse_"))
          ? await keyboardTarget(signal, check)
          : null;
      const checkKeys = async () => {
        const changedMsg = "Paused · The target changed. Ask again.";
        if (
          target &&
          process.platform !== "win32" &&
          (await keyboardTarget(signal, check, target)) !== target
        )
          throw Error(changedMsg);
        await stays?.();
        // A focus lookup can itself await a helper. Check takeover again.
        await check();
        // The window can be away for a moment. A click meanwhile still counts.
        const both = async () => {
          await check();
          await stays?.();
        };
        if (
          process.platform === "win32" &&
          (await inFront(both, target)) !== target
        )
          throw Error(changedMsg);
        await stays?.();
      };
      const leased = resolvedByIndex?.get?.(index)?.item;
      if (
        leased &&
        guard.observation &&
        !guard.observation.map &&
        (!batchWindow || (driver.active?.() ?? null) === batchWindow)
      ) {
        guard.observation.map = Promise.resolve([leased]);
      }
      const beforeStarted = timings ? performance.now() : 0;
      const before = localOnly
        ? {}
        : await guard.before(s, check, {
            requireReview: !!resolveStep,
            resolvedItem: leased ?? null,
          });
      if (timings) timings.beforeMs += performance.now() - beforeStarted;
      if (token !== epoch) throw Error("Cancelled");
      if (before.reviewed) hookSnap = winHooks.snapshot();
      let arrived = false;
      // What the person does from here on isn't part of this step. `own` is what
      // Opensky is about to add to the counts.
      let hand;
      const starts = (own = {}) => {
        const scrollPoint =
          a === "scroll" && bounds?.width > 0 && bounds?.height > 0
            ? {
                x:
                  s.x ??
                  Math.max(
                    0,
                    Math.min(1000, ((last.x - bounds.x) * 1000) / bounds.width),
                  ),
                y:
                  s.y ??
                  Math.max(
                    0,
                    Math.min(
                      1000,
                      ((last.y - bounds.y) * 1000) / bounds.height,
                    ),
                  ),
              }
            : null;
        hand = {
          ...guard.hands(),
          own,
          window: frontNow(),
          there: a === "open" && alreadyThere(s.text),
          ...(scrollPoint ? { scroll: scrollPoint } : {}),
          // The next keys, if any. They must not go where the person just clicked.
          keys: steps
            .slice(index + 1)
            .find(({ action }) => action === "type" || action === "press"),
        };
      };
      starts({ strokes: mac && a === "press" ? 1 : 0 });
      const stays = !localOnly && target ? guard.stays() : null;
      const verify = async () => {
        if (localOnly) return;
        if (token !== epoch) throw Error("Cancelled");
        if (a === "move") return guard.hover(s, before);
        const settleStarted = timings ? performance.now() : 0;
        const feedback = await guard.after(s, steps[index + 1], {
          arrived,
          pressed: Boolean(before.pressed || before.typed),
          settle: true,
          hand,
          target: before.target,
          box: before.box,
        });
        if (timings) timings.settleMs += performance.now() - settleStarted;
        if (feedback) result = [result, feedback].filter(Boolean).join(" ");
        const rect = guard.lastOutcome?.verification?.changedRect;
        if (rect && (before.pressed || before.typed)) {
          flashOverlay({ action: "changed", ...rect, ttlMs: 360 });
        }
      };
      if (before.pressed) {
        if (before.hands) Object.assign(hand, before.hands);
        const targetBox = before.target?.control;
        if (
          !localOnly &&
          targetBox &&
          bounds?.width > 0 &&
          bounds?.height > 0
        ) {
          flashOverlay({
            action: "ring",
            x: ((targetBox.x - bounds.x) * 1000) / bounds.width,
            y: ((targetBox.y - bounds.y) * 1000) / bounds.height,
            w: (targetBox.width * 1000) / bounds.width,
            h: (targetBox.height * 1000) / bounds.height,
            ttlMs: 380,
          });
        }
        const nextStep = steps[index + 1];
        const deferPressed =
          !localOnly &&
          !resolveStep &&
          !before.reviewed &&
          before.target?.control?.state == null &&
          nextStep?.action === "click" &&
          nextStep.effect === "none" &&
          (!batchWindow || (driver.active?.() ?? null) === batchWindow);
        if (!localOnly && nextStep?.action === "wait") {
          pendingVerify = {
            step: s,
            arrived,
            pressed: Boolean(before.pressed),
          };
        } else if (deferPressed) {
          await delay(config.slow ? 120 : 16);
        } else {
          await delay(config.slow ? 120 : 16);
          await verify();
          if (guard.unverified) break;
        }
        continue;
      }
      if (before.typed) {
        if (before.hands) Object.assign(hand, before.hands);
        guard.wrote(s.text);
        batchMutated = true;
        if (!localOnly && before.box) {
          flashOverlay({
            action: "ring",
            x: before.box.x,
            y: before.box.y,
            w: before.box.w,
            h: before.box.h,
            ttlMs: 380,
          });
        }
        if (!localOnly && steps[index + 1]?.action === "wait") {
          pendingVerify = { step: s, arrived, pressed: true, box: before.box };
        } else {
          await delay(config.slow ? 120 : 20);
          await verify();
          if (guard.unverified) break;
        }
        continue;
      }
      if (["label", "box", "line"].includes(a)) {
        mark(s);
        continue;
      }
      if (a === "copy_region") {
        if (visibility.park()) await delay(55);
        const data = await media("crop", s);
        await check();
        const prefix = "data:image/png;base64,";
        if (!data.startsWith(prefix)) throw Error("Expected a PNG screenshot");
        const image = new Blob(
          [Buffer.from(data.slice(prefix.length), "base64")],
          {
            type: "image/png",
          },
        );
        await clipboard.write([new ClipboardItem({ "image/png": image })]);
        result = localOnly ? tr("Screenshot copied") : "Screenshot copied";
        continue;
      }
      if (a === "inspect") {
        const dataUrl = await media("crop", s);
        if (token !== epoch) return;
        const rx = Math.round(s.x),
          ry = Math.round(s.y),
          rw = Math.round(s.w),
          rh = Math.round(s.h);
        pendingInspects.push({ x: rx, y: ry, w: rw, h: rh, url: dataUrl });
        result = [result, `Zoomed [${rx}, ${ry}, ${rw}, ${rh}] for next turn.`]
          .filter(Boolean)
          .join(" ");
        continue;
      }
      if (a === "record") {
        ui("record", s.seconds);
        const data = await media("record", s.seconds);
        if (token !== epoch) return;
        const file = path.join(
          app.getPath("videos"),
          "Opensky-" + Date.now() + ".webm",
        );
        await fs.promises.writeFile(file, Buffer.from(data));
        result = localOnly
          ? tr(mac ? "Saved to Movies" : "Saved to Videos")
          : "Saved " + path.basename(file);
        continue;
      }
      if (a === "open") {
        await openProgram(s.text);
        if (!localOnly) await delay(220);
        batchWindow = null;
        if (!localOnly && steps[index + 1]?.action === "wait") {
          pendingVerify = { step: s, arrived };
        } else {
          await verify();
          hadWaitSinceFrame = true;
          if (guard.unverified) break;
        }
        continue;
      }
      if (a === "wait") {
        await delay(400);
        if (token !== epoch) throw Error("Cancelled");
        guard.cached = null;
        hadWaitSinceFrame = true;
        if (pendingVerify && steps[index + 1]?.action !== "wait") {
          const prev = pendingVerify;
          pendingVerify = null;
          if (!localOnly) {
            const feedback = await guard.after(
              prev.step,
              index < steps.length - 1,
              {
                arrived: prev.arrived,
                pressed: Boolean(prev.pressed),
                settle: true,
                box: prev.box,
              },
            );
            if (feedback) result = [result, feedback].filter(Boolean).join(" ");
            hadWaitSinceFrame = prev.step.action === "open";
            batchWindow = driver.active?.() ?? null;
            if (guard.unverified) break;
          }
        }
        continue;
      }
      if (mac && !systemPreferences.isTrustedAccessibilityClient(false))
        throw Error("Allow Accessibility in Settings to control apps.");
      const targetPoint =
        s.x != null &&
        (a === "move" || pointerInput || (a === "type" && s.headless === true))
          ? {
              x:
                bounds.x +
                Math.min(
                  bounds.width - 1,
                  Math.round((s.x * bounds.width) / 1000),
                ),
              y:
                bounds.y +
                Math.min(
                  bounds.height - 1,
                  Math.round((s.y * bounds.height) / 1000),
                ),
            }
          : null;
      let parked = false;
      if (pointerInput && visibility.park(targetPoint || last)) {
        parked = true;
        await delay(20);
        observed = await check();
      }
      // Check target appearance before moving the pointer so hover highlights
      // or CAD placement ghosts never spoil the pre-click patch check.
      if (a.includes("click") && !localOnly) {
        const sameWindow =
          !batchWindow || (driver.active?.() ?? null) === batchWindow;
        const freshMs =
          !before.reviewed && !parked && !hadWaitSinceFrame && sameWindow
            ? index > 0 && batchMutated
              ? 15000
              : 450
            : 0;
        await guard.recheck(before, s, { freshMs });
        if (
          !freshMs ||
          !before.frameAt ||
          performance.now() - before.frameAt > freshMs
        ) {
          hadWaitSinceFrame = false;
          batchWindow = driver.active?.() ?? null;
        }
      }
      if (targetPoint) {
        const start = last;
        const frames = config.slow ? 16 : 1;
        for (let i = 1; i <= frames; i++) {
          await check();
          last = {
            x: Math.round(start.x + ((targetPoint.x - start.x) * i) / frames),
            y: Math.round(start.y + ((targetPoint.y - start.y) * i) / frames),
          };
          await driver.move(
            mac || compositor ? last : screen.dipToScreenPoint(last),
          );
          if (frames > 1) await delay(12);
        }
        if (
          a.includes("click") ||
          ((pointerInput || (a === "type" && s.headless === true)) &&
            process.platform === "win32")
        )
          observed = await check();
      }
      if (
        (pointerInput || (a === "type" && s.headless === true)) &&
        process.platform === "win32"
      ) {
        if (!observed) observed = await check();
        alignWindowsPointer(last, observed, screen, driver.move, mode);
      }
      if (
        !localOnly &&
        process.platform === "win32" &&
        typeof driver.blockingPopup === "function" &&
        (a.includes("click") || a === "type" || a === "press")
      ) {
        const checkPoint =
          a.includes("click") && targetPoint
            ? mac || compositor
              ? targetPoint
              : screen.dipToScreenPoint
                ? screen.dipToScreenPoint(targetPoint)
                : targetPoint
            : null;
        const modal = driver.blockingPopup(checkPoint);
        if (modal?.blocked) {
          throw Object.assign(
            Error(
              `Paused · Blocked by modal dialog: ${modal.title}. Handle the dialog first.`,
            ),
            { blockingModal: modal },
          );
        }
      }
      const next = steps[index + 1];
      let beforeClickPatch = null;
      const adaptiveClickWait =
        !localOnly &&
        !config.slow &&
        process.platform === "win32" &&
        !compositor &&
        a.includes("click") &&
        (next?.action === "drag" || next?.action === "type") &&
        Number.isFinite(s.x) &&
        Number.isFinite(s.y) &&
        winCapture.available();
      if (adaptiveClickWait) {
        try {
          beforeClickPatch = winCapture.capturePatchBgra(
            displayPixels(screen, driver, shared()),
            { x: s.x, y: s.y },
          );
        } catch {}
      }
      if (a.includes("click")) {
        const inputStarted = timings ? performance.now() : 0;
        assertAtomicFence();
        const double = a === "double_click" ? 2 : 1;
        starts({ clicks: mac ? double : 1 });
        await driver.click(
          last,
          a === "right_click"
            ? "right"
            : a === "middle_click"
              ? "middle"
              : "left",
          double,
        );
        driver.clicks?.();
        if (timings) timings.inputMs += performance.now() - inputStarted;
        if (targetPoint) arrived = true;
      }
      if (a === "drag") {
        const endPoint = normalizedToDip(s.x2, s.y2, bounds);
        const start = last;
        const button = s.button || "left";
        const dragFrames = config.slow ? 20 : 10;
        await check();
        assertAtomicFence();
        await driver.mouseDown(start, button);
        for (let i = 1; i <= dragFrames; i++) {
          await check();
          last = {
            x: Math.round(start.x + ((endPoint.x - start.x) * i) / dragFrames),
            y: Math.round(start.y + ((endPoint.y - start.y) * i) / dragFrames),
          };
          await driver.move(
            mac || compositor ? last : screen.dipToScreenPoint(last),
          );
          await delay(config.slow ? 16 : 8);
        }
        await check();
        await driver.mouseUp(last, button);
      }
      if (a === "hold") {
        if (s.text.startsWith("mouse_")) {
          await check();
          assertAtomicFence();
          await driver.mouseDown(last, s.text.slice(6));
        } else {
          await checkKeys();
          assertAtomicFence();
          await driver.keyDown(s.text);
        }
      }
      if (a === "release") {
        if (s.text === "all") {
          await driver.releaseAll?.();
        } else if (s.text.startsWith("mouse_")) {
          await check();
          await driver.mouseUp(last, s.text.slice(6));
        } else {
          await check();
          await driver.keyUp(s.text);
        }
      }
      if (a === "scroll") {
        await check();
        if (process.platform === "win32" && targetPoint) await delay(100);
        await check();
        assertAtomicFence();
        await driver.scroll(s.dy || 0, s.dx || 0);
        lastScrollAt = Date.now();
      }
      if (a === "press") {
        await checkKeys();
        // Otherwise our global stop shortcut intercepts Escape before it
        // reaches the active app (e.g. leaving a text box in Excalidraw).
        const sendEscape =
          s.text.trim().toLowerCase() === "escape" &&
          globalShortcut.isRegistered("Escape");
        if (sendEscape) globalShortcut.unregister("Escape");
        try {
          assertAtomicFence();
          await driver.press(s.text, signal);
        } finally {
          if (sendEscape && token === epoch && (busy || voice)) watchEscape();
        }
      }
      if (
        a === "type" &&
        s.headless === true &&
        !before.typed &&
        targetPoint &&
        !driver.gnome
      ) {
        await check();
        assertAtomicFence();
        await driver.click(last, "left", 1);
        await delay(40);
      }
      if (a === "type" && driver.gnome && !(await driver.typable(s.text)))
        // Terminals paste from the selection, other apps from the clipboard.
        await paste(s.text, {
          places: [clipboard, clipboard.selection],
          ClipboardItem,
          signal,
          beforeSend: async () => {
            await delay(60);
            await checkKeys();
          },
          send: async () => {
            await driver.paste();
            await delay(250);
          },
        });
      else if (a === "type" && process.platform === "win32")
        await typeWindowsText(
          s.text,
          driver,
          async () => {
            await check();
            await stays?.();
          },
          (ms) => {
            if (!localOnly && token === epoch) live?.typingPause?.(ms);
            return delay(ms);
          },
          target,
        );
      else if (a === "type") {
        for (const chunk of linux && !driver.gnome
          ? [s.text]
          : s.text.match(/.{1,60}/gsu)) {
          await checkKeys();
          assertAtomicFence();
          await driver.type(chunk, signal);
          await delay(12);
        }
      }
      if (a === "type") guard.wrote(s.text);
      const samePointerFamily =
        (a === "drag" && next?.action === "drag") ||
        ((a === "click" || a === "middle_click") &&
          (next?.action === "click" || next?.action === "middle_click"));
      const deferVerify =
        !localOnly &&
        !resolveStep &&
        !before.reviewed &&
        !before.pressed &&
        samePointerFamily &&
        next.effect === "none" &&
        (!batchWindow || (driver.active?.() ?? null) === batchWindow);
      if (!localOnly && next?.action === "wait" && mutates(s)) {
        pendingVerify = { step: s, arrived };
      } else if (deferVerify) {
        batchMutated = true;
        await delay(
          config.slow ? 120 : a === "drag" && next?.action === "drag" ? 18 : 10,
        );
      } else {
        if (mutates(s)) batchMutated = true;
        const settleMs = config.slow
          ? 250
          : before.typed
            ? 20
            : a.includes("click") &&
                (next?.action === "drag" || next?.action === "type")
              ? 140
              : 25;
        if (!localOnly) {
          if (beforeClickPatch && settleMs === 140) {
            const phys = displayPixels(screen, driver, shared());
            const deadline = performance.now() + 140;
            while (performance.now() < deadline) {
              await delay(20);
              if (token !== epoch) throw Error("Cancelled");
              const afterPatch = winCapture.capturePatchBgra(phys, {
                x: s.x,
                y: s.y,
              });
              if (winCapture.patchesDiffer(beforeClickPatch, afterPatch)) break;
            }
          } else {
            await delay(settleMs);
          }
        }
        await verify();
        hadWaitSinceFrame = false;
        batchWindow = driver.active?.() ?? null;
        if (guard.unverified) break;
      }
    }
    return result;
  } finally {
    try {
      await driver.releaseAll?.();
    } catch {}
  }
}
// The model ChatGPT picked when nobody chose one.
let chosen = "";
function configured() {
  return Boolean(config.provider || availableKey(config, providerEnv));
}
function activeShortcutApp() {
  const name = !compositor ? frontApp?.()?.name : "";
  return name && name.toLowerCase() !== "opensky" ? name : undefined;
}
function connect() {
  if (waylandOnly) throw Error(tr(localOnlyMessage));
  if (!configured())
    throw Error(
      tr(
        "Choose a connection in Settings and save before sharing your screen.",
      ),
    );
  clearTimeout(idleTimer);
  if (live) return live;
  const mode = provider();
  const key = apiKey();
  if (slots[mode] && mode !== "custom" && !key)
    throw Error("Check your " + serviceName(mode) + " API key.");
  const Client = {
    chatgpt: () => require("./codex").Subscription,
    openai: () => require("./openai").OpenAI,
    google: () => require("./openai").Google,
    api: () => require("./realtime"),
    gemini: () => require("./gemini").Gemini,
    routerlive: () => require("./gemini").Gemini,
    here: () => require("./local-vision"),
    ollama: () => require("./local-vision"),
    studio: () => require("./local-vision"),
    minicpm: () => require("./minicpm"),
    openrouter: () =>
      config.routerAudio
        ? require("./openrouter").OpenRouter
        : require("./openrouter").OpenRouterText,
    trustedrouter: () => require("./trustedrouter").TrustedRouter,
    opencode: () => require("./opencode").OpenCodeGo,
    vercel: () => require("./vercel").Vercel,
    deepseek: () => require("./deepseek").DeepSeek,
    custom: () => require("./vercel").CustomGateway,
  }[mode]();
  let settled;
  // Only when a request is on its way. While somebody is still talking, the
  // bar stays, with Stop in reach.
  const pictureLag = 120;
  function prepare() {
    if (!reviewing() && visibility.park()) {
      presence?.setToolTip(voice ? listeningTip() : tr("Opensky · Working"));
      settled = delay(process.platform === "win32" ? pictureLag : 55);
    }
  }
  async function lookLate(token) {
    if (token !== epoch || reviewing()) return;
    prepare();
    await settled;
    if (token === epoch) await guard.late();
  }
  return (live = new Client(key, {
    prepare,
    tr: trace,
    provider: mode,
    model: modelSettings(config, providerEnv)[mode],
    fallbackModels: config.fallbackModels?.[mode],
    ...(mode === "custom" ? { baseUrl: config.customBaseUrl } : {}),
    ...(mode === "here" ? { server: () => onDevice.start() } : {}),
    speed: config.speed,
    selected: (model) => {
      chosen = model;
      refreshSettings();
    },
    audioEnabled: !!config.routerAudio,
    localVoice: mode === "chatgpt" && !!config.localVoice,
    language: languageCode(config.language),
    preferences: [languageInstructions(config.language), config.preferences]
      .filter(Boolean)
      .join("\n"),
    cancel,
    shortcuts,
    activeApp: activeShortcutApp,
    workflow: (text) => {
      request = text;
      acted = false;
      return isWorkflow(text) ? runWorkflow(text, true) : undefined;
    },
    observe: (frame, share = true) =>
      guard.observe(frame, share && config.shareControls === true),
    bind: (frame) =>
      guard.bind(frame, (steps, checkCapture) =>
        act(steps, false, checkCapture),
      ),
    inspects: () => pendingInspects.splice(0),
    context: async (turn, maxTurns) =>
      formatTurnContext(turn, maxTurns, await desktopState()),
    point: (text) => guard.point(text, config.language),
    partial: (text) => ui("partial", text),
    numbers: (text) => {
      const command = numberCommand(text, numbers.active, config.language);
      if (command !== undefined) return navigate(command);
      numbers.clear();
    },
    act: (steps, localOnly) =>
      act(steps, !!localOnly && !steps.some((s) => needsReview(s))),
    // After doing something, a few words are enough. An answer stays open.
    done: (message) => {
      if (message.startsWith("Paused · ")) return stop(message);
      if (guard.unfinished && /^done[.!]?$/i.test(message))
        return stop("Paused · The target changed. Ask again.");
      const end = () =>
        finish(
          tr(message),
          acted && message.length <= 48 && !/[\n?]|^Paused\b/.test(message)
            ? "done"
            : "reply",
        );
      if (!guard.uncertain) return end();
      const token = epoch;
      return lookLate(token)
        .catch(() => {})
        .then(() => token === epoch && end());
    },
    missed: () => finish(tr("Didn’t catch that. Try again?"), "missed"),
    preview: () => visibility?.restore(),
    error: stop,
    status: (text) => {
      busy = true;
      ui("busy", true);
      watchEscape();
      progress(text);
    },
    frame: async (background = false, working = false) => {
      const token = epoch;
      // Keep the sharing indicator and Stop button visible between commands.
      if (background !== true) prepare();
      await settled;
      if (token !== epoch || reviewing()) return "";
      const count = reviewCount();
      countInput();
      const { frame, hands } = (background !== true &&
        guard.takeFrameInfo?.()) || {
        hands: guard.hands?.(),
        frame: await media("frame"),
      };
      if (token === epoch && (background !== true || working))
        guard.saw?.(frame, hands);
      return token === epoch && count === reviewCount() && !reviewing()
        ? frame
        : "";
    },
    arm,
  }));
}
ipcMain.handle("settings", settings);
const links = {
  openai: "https://platform.openai.com/api-keys",
  google: "https://aistudio.google.com/apikey",
  openrouter: "https://openrouter.ai/settings/keys",
  vercel:
    "https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway%2Fapi-keys&title=AI+Gateway+API+Keys",
  deepseek: "https://platform.deepseek.com/api_keys",
  trustedrouter: "https://trustedrouter.com/console/api-keys",
  opencode: "https://opencode.ai/console",
  voiceGuide: "https://github.com/saadkamal/opensky/blob/main/docs/linux.md",
};
handle("getKey", (id) => {
  if (Object.hasOwn(links, id)) return shell.openExternal(links[id]);
});
ipcMain.on("resize", (event, width, height) => {
  if (
    !bar ||
    bar.isDestroyed() ||
    event.sender !== bar.webContents ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  )
    return;
  position({ width, height });
});
ipcMain.on("stop", (event, reason) => {
  if (setup?.trial) return setup.failedTrial();
  if (event.sender === bar?.webContents && reason === "microphone")
    return stop("Voice stopped. Check your microphone and try again.");
  stop("", { cancelNote: true });
});
ipcMain.on("quit", (event) => {
  if (event.sender === bar?.webContents) app.quit();
});
ipcMain.on("hide", () => {
  stop();
  if (!bar.isDestroyed()) bar.hide();
});
ipcMain.on("audio", (_, bytes) => {
  if (setup?.trial) return setup.audio(bytes);
  if (!voice) return;
  // While a question is open, nothing said reaches the AI.
  if (reviewing()) answer?.audio(bytes);
  else live?.audio(bytes);
});
ipcMain.handle("voice", async (event, automatic = false) => {
  if (event.sender !== bar?.webContents) return;
  // Trying the voice in setup uses the same microphone, and nothing else.
  if (setup?.trial) {
    if (mac) {
      const { trial } = setup;
      const allowed = await requestMicrophone(systemPreferences, null).then(
        () => true,
        () => false,
      );
      if (setup.trial !== trial) return;
      if (!allowed) return setup.failedTrial("microphone");
    }
    return { capture: false, rate: 16000 };
  }
  const requested = epoch;
  try {
    return await startListening(requested, automatic === true);
  } catch (error) {
    if (requested === epoch) stop(error.message);
  }
});
async function startListening(requested, automatic) {
  if (waylandOnly) throw Error(localOnlyMessage);
  if (config.voice === false) return;
  if (!configured()) {
    setup.open("ai");
    return;
  }
  if (!hearsDirectly() && !whisperLanguage(config.language))
    throw Error(
      "Opensky can’t turn this language into text on this computer yet. Type instead, or choose another language.",
    );
  if (mac)
    await requestMicrophone(systemPreferences, null).catch((error) => {
      // Opening at login shouldn't greet anyone with a problem.
      if (automatic) return Promise.reject(Error("Cancelled"));
      throw error;
    });
  if (requested !== epoch) return;
  request = "";
  followActiveScreen();
  const client = connect();
  if (requested !== epoch) return;
  if (!client.speech?.recognize) numbers.clear();
  if (client.voiceReady) {
    watchEscape();
    busy = true;
    ui("busy", true);
    status(
      hearsDirectly()
        ? tr("Connecting to {service}", { service: serviceName(provider()) })
        : tr("Starting voice…"),
    );
    try {
      await client.voiceReady();
    } catch (error) {
      if (requested !== epoch) return;
      stop();
      if (!(error instanceof WhisperUnavailable)) throw error;
      end("notice", {
        title: tr("Voice couldn’t start"),
        text: tr(error.text, { url: endpoint("whisper") }),
        left: { label: tr("Type instead"), act: "dismiss" },
        right: { label: tr("Try again"), act: "listen" },
      });
      return;
    }
    busy = false;
  }
  if (requested !== epoch) return;
  const target = previous;
  const version = barFocusVersion;
  let released = true;
  try {
    if ((await release())?.forced)
      released = await voiceReleased(target, version, requested);
  } catch (e) {
    // Stop closes the GNOME session that release() was waiting for.
    if (requested === epoch) throw e;
  }
  if (requested !== epoch) return;
  // Windows wouldn't let go of the bar at first. Make sure that the window
  // people came from has the keyboard. A later refocus still interrupts.
  if (!released) {
    stop("Paused · Click the window you want to use, then try again.");
    return;
  }
  voice = true;
  ui("busy", false);
  presence?.setToolTip(listeningTip());
  watchEscape();
  return { capture: !compositor, rate: client.rate || 24000 };
}
// Prepare the local CLI or HTTP/TLS connection pool during typing.
// No microphone, frames or prompt are sent.
ipcMain.on("warm", () => {
  if (waylandOnly || !configured() || busy || voice) return;
  const mode = provider();
  if (mode !== "chatgpt") {
    void warmProvider(mode, config.customBaseUrl);
    return;
  }
  if (live) return;
  try {
    const candidate = connect();
    const report = candidate.error;
    candidate.error = (message) => {
      if (busy || voice) report(message);
      else if (live === candidate) {
        live = null;
      }
    };
    idleTimer = setTimeout(() => {
      if (live === candidate) {
        candidate.close();
        live = null;
      }
    }, 90000);
  } catch {
    // Reported when they send the request.
  }
});
function runWorkflow(input, voice, failed) {
  shortcuts.reset();
  numbers.clear();
  return workflow(input, {
    directory: app.getPath("userData"),
    voice,
    guard,
    run: (steps, resolveStep) => {
      // The bar can retain focus on Windows when no other window is open.
      // Pure labels use the same validated path as a direct overlay command.
      // Even one non-label step requires takeover checks from the start.
      if (steps.every((step) => step.action === "label")) return act(steps);
      return runBatch(steps, false, resolveStep);
    },
  }).catch((error) => {
    failed?.();
    return error.message;
  });
}
// Only direct bar submissions can run these commands. Never fall through
// to model requests, numbered controls or the normal desktop driver.
async function waylandCommand(event, input) {
  if (!bar?.isFocused() || event.sender !== bar.webContents) return;
  const step = shortcuts.match(input, config.language);
  if (!["scroll", "copy_region", "open", "label"].includes(step?.action))
    return end("note", tr(localOnlyMessage));
  cancel();
  const token = epoch;
  busy = true;
  ui("busy", true);
  try {
    validate([step]);
    if (step.action === "open" || step.action === "label") {
      bar.hide();
      if (step.action === "open") await openProgram(step.text);
      else mark(step);
    } else {
      if (previous?.error) throw previous.error;
      if (!previous) throw Error("Focus a window before opening Opensky.");
      await wayland.send(step, previous, guard.signal, () => {
        if (!bar.isFocused() || !previous)
          throw Error("Paused · The target changed. Ask again.");
        bar.hide();
      });
    }
    if (token !== epoch) return;
    shortcuts.completed(step);
    finish(tr(step.action === "copy_region" ? "Screenshot copied" : "Done"));
  } catch (e) {
    if (token === epoch) stop(e.message);
  }
}
// Wait until the keys that started this are up and a window has the keyboard.
// Windows can name none for a moment, or the taskbar, but another one, or
// anything else the person presses, is a takeover. `window` is the one that was
// given the keyboard. Without it, the first one that shows up has to stay.
async function waitKeys(lifted, { signal, window, releasing, ...options }) {
  const origin = screen.getCursorScreenPoint();
  let waitingForBlur = releasing !== undefined;
  const interrupted = () => {
    if (bar?.isDestroyed()) return true;
    const focused = bar?.isFocused();
    if (!focused) waitingForBlur = false;
    let now = driver.active?.();
    if (now && now !== window && driver.passing?.(now)) now = null;
    window ||= now;
    return (
      (focused && !waitingForBlur) ||
      (releasing !== undefined && releasing !== barFocusVersion) ||
      (!!now && now !== window) ||
      movedDuringAction(
        config.pointerMode,
        origin,
        screen.getCursorScreenPoint(),
      )
    );
  };
  await lifted({
    ...options,
    signal,
    interrupted,
    ready: () => !waitingForBlur,
  });
  const now = await inFront(() => {
    signal.throwIfAborted();
    if (interrupted() || driver.typing?.() || driver.pressing?.())
      throw Error("Paused · You took control");
  }, window);
  if (!now || (window && now !== window))
    throw Error("Paused · The target changed. Ask again.");
}
ipcMain.on("command", (event, input) => {
  if (event.sender !== bar?.webContents || typeof input !== "string") return;
  if (!input.trim()) return;
  if (waylandOnly) return waylandCommand(event, input);
  request = input;
  requestExternal = false;
  return run(input);
});
// Buttons in the bar only name a step. They never carry a request or approve.
let confirmUpdate;
ipcMain.on("next", (event, act) => {
  if (event.sender !== bar?.webContents || typeof act !== "string") return;
  const answer = confirmUpdate;
  confirmUpdate = null;
  answer?.(act === "update");
  if (waylandOnly) return;
  if (act === "daily:later") return void (updates.later = true);
  if (act === "daily:on" || act === "daily:off") {
    // An old message must not undo a choice made in Settings since.
    if (typeof config.automaticUpdates !== "boolean")
      change("automaticUpdates", act === "daily:on");
    return;
  }
  if (act.startsWith("setup:")) return setup.open(act.slice(6));
  if (act === "listen") return ui("listen");
  if (act !== "retry" && act !== "carry") return;
  // A live conversation has no words to repeat.
  if (!request) return ui("listen");
  const local =
    shortcuts.match(request, config.language, activeShortcutApp()) ||
    isWorkflow(request);
  run(
    act === "retry" || local
      ? request
      : "Carry on with this request. Part of it may already be done, so look at the screen first: " +
          request,
    { external: requestExternal },
  );
});
async function run(input, { external = false, inQueue = false } = {}) {
  if (isCancelCommand(input, config.language)) {
    const wasActive =
      busy || voice || pausedTask || reviewing() || numbers.active;
    stop("", { cancelNote: true });
    if (!wasActive) end("note", tr("Task cancelled."));
    return;
  }
  const learnCmd = learningCommand(input);
  if (learnCmd) {
    if (external) {
      finish(tr("Type workflow learning commands in the bar."), "reply");
      return;
    }
    if (learnCmd.action === "cancel") {
      forgetLesson();
      stop();
      end("note", tr("Workflow draft discarded."));
      return;
    }
    if (learnCmd.action === "invalid") {
      end(
        "reply",
        lesson
          ? tr("Type “review workflow” or “cancel workflow” first.")
          : tr("Type “learn workflow” followed by a short name."),
      );
      return;
    }
    if (learnCmd.action === "learn") {
      stop();
      lesson = new WorkflowLesson(learnCmd.name);
      touchLesson();
      end(
        "reply",
        tr(
          "Workflow learning started. Run steps, then type “review workflow” or “cancel workflow”.",
        ),
      );
      return;
    }
    if (learnCmd.action === "review") {
      const draft = lesson?.draft();
      if (!draft) {
        end("reply", tr("Try a command like “scroll down” first."));
        return;
      }
      const summary = lesson.lines.map((line) => "- " + line).join("\n");
      forgetLesson();
      end("reply", draft + "\n" + summary);
      return;
    }
  }
  acted = false;
  const command = numberCommand(input, numbers.active, config.language);
  if (command === undefined) numbers.clear();
  const step =
    command === undefined
      ? shortcuts.match(input, config.language, activeShortcutApp())
      : { action: "numbers", command };
  const target = !step && pointTarget(input, config.language);
  const saved = isWorkflow(input);
  const noteCmd = isNoteCommand(input);
  // File operations stay local on GNOME. Replay still requests sharing.
  const localWorkflow = driver.gnome && saved && managesWorkflows(input);
  if (!saved && !noteCmd && !step && !configured() && !target) {
    ui("draft", input);
    setup.open("ai");
    return;
  }
  if (noteCmd) {
    if (live) live.interrupt();
    else cancel();
    try {
      const reply = handleNoteCommand(appNotes, input);
      finish(reply, "reply");
    } catch (e) {
      stop(e.message);
    }
    return;
  }
  const taskList =
    !inQueue && !saved && !step && !target && !lesson
      ? splitTaskList(input)
      : null;
  if (taskList) {
    const queueEpoch = epoch;
    const summary = await runTaskQueue(taskList, {
      isStopped: () => epoch !== queueEpoch,
      runOne: async (item) => {
        const beforeEpoch = epoch;
        await run(item, { external, inQueue: true });
        if (epoch !== beforeEpoch && !busy && !voice)
          return { ok: false, stopped: true, message: "Stopped" };
        return { ok: !guard.unverified, paused: pausedTask };
      },
    });
    if (epoch === queueEpoch) {
      finish(
        tr(
          summary.aborted
            ? "Paused after {done} of {total} tasks."
            : "Completed {done} of {total} tasks.",
          { done: summary.completed, total: summary.total },
        ),
        summary.ok ? "done" : "reply",
      );
    }
    return;
  }
  if (live) live.interrupt();
  else cancel();
  watchEscape();
  clearTimeout(idleTimer);
  const token = epoch;
  busy = true;
  ui("busy", true);
  try {
    // Only grant a release window to Enter already held at submission.
    // A button submit or a later keypress must use the normal input guard.
    const enterHeld = driver.enterHeld?.();
    const keys = enterHeld ? driver.heldKeys?.() : [];
    let window, forced;
    const focusVersion = barFocusVersion;
    // Wayland has no local control map. Don't open GNOME's screen-sharing
    // dialog just to report that a number command has no matching control.
    if (!localWorkflow && (command === undefined || !compositor))
      ({ window, forced } = (await release()) ?? {});
    if (token !== epoch) return;
    if (
      driver.waitForEnterRelease &&
      (enterHeld ||
        (window && (forced || ["press", "type"].includes(step?.action))))
    ) {
      await waitKeys(driver.waitForEnterRelease, {
        signal: guard.signal,
        window,
        releasing: forced && window ? focusVersion : undefined,
        keys,
      });
      if (token !== epoch) return;
    }

    if (saved) {
      await delay(35);
      if (token !== epoch) return;
      const { signal } = guard;
      let kind = "done";
      const result = await runWorkflow(input, false, () => (kind = "reply"));
      if (token !== epoch || signal.aborted) return;
      // Taking over pauses a workflow like any other request.
      if (result.startsWith("Paused · ")) stop(result);
      else finish(tr(result), kind);
    } else if (step) {
      if (!["label", "open", "record"].includes(step.action)) await delay(35);
      if (token !== epoch) return;
      if (external && step.action !== "numbers" && needsReview(step)) {
        if (!reviewing() && visibility?.park()) {
          await delay(55);
          if (token !== epoch) return;
        }
      }
      const result =
        step.action === "numbers"
          ? await navigate(step.command)
          : await act([step], !external);
      if (token === epoch) {
        shortcuts.completed(step);
        const done = tr("Done");
        // Advice about the numbers isn't a success. It goes in the bar.
        const note = step.action === "numbers" && result && result !== done;
        finish(result || done, note ? "note" : "done");
      }
    } else {
      if (target) {
        arm();
        status(tr("Looking at your screen"));
      }
      if (await guard.point(input, config.language)) {
        if (token === epoch) finish(tr("Marked"));
        return;
      }
      if (token !== epoch) return;
      if (!configured()) {
        finish(tr("Couldn’t find that on your screen."), "reply");
        return;
      }
      followActiveScreen();
      const client = connect();
      const request = client.ask(input);
      // Realtime starts its own epoch synchronously inside ask().
      const requestEpoch = epoch;
      await request.catch((e) => {
        if (requestEpoch === epoch) client.fail(e.message);
      });
    }
  } catch (e) {
    if (token === epoch) stop(e.message);
  }
}
function windowFor(file, options) {
  const win = new BrowserWindow({
    frame: false,
    transparent: true,
    resizable: false,
    hasShadow: false,
    show: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      sandbox: true,
      contextIsolation: true,
      backgroundThrottling: false,
    },
    ...options,
  });
  onTop(win);
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.loadFile(path.join(__dirname, file + ".html"));
  return win;
}
function cleanup() {
  numbers.clear();
  frameRing.clear();
  controlLeases.clear();
  forgetLesson();
  guard.reset(false, { keepWarm: false });
  epoch++;
  winHooks.bumpEpoch?.();
  disarm();
  stopActiveWatch?.();
  stopActiveWatch = null;
  clearTimeout(idleTimer);
  clearTimeout(escapeTimer);
  clearTimeout(clearMarks);
  clearTimeout(overlayIdleTimer);
  clearWinHooksIdle();
  clearFrameCache?.();
  winCapture.dispose();
  overlayIdleTimer = null;
  pendingMark = null;
  updates.schedule(false);
  winHooks.stop();
  try {
    driver.releaseAll?.();
  } catch {}
  driver.close?.();
  if (process.platform === "win32") require("./controls/windows").dispose?.();
  closeLabelWorker();
  live?.close();
  live = null;
  auth?.close();
  auth = null;
  whisper?.close();
  onDevice?.close();
  setup?.close();
  mcpBridge?.close();
  mcpBridge = null;
}
if (relaunch) {
  app.relaunch({
    // An AppImage unmounts its own executable when it exits.
    execPath: process.env.APPIMAGE || process.execPath,
    args: [...process.argv.slice(1), "--ozone-platform=x11"],
  });
  app.exit();
} else if (
  !app.requestSingleInstanceLock({ waylandOnly }) ||
  process.argv.includes("--stop")
)
  app.quit();
else
  app.whenReady().then(() => {
    startedAtLogin = login.launchedAtLogin();
    const systemLanguages = app.getPreferredSystemLanguages();
    locale = language(systemLanguages[0] || app.getLocale());
    expectLanguages(systemLanguages);
    configPath = path.join(app.getPath("userData"), "preferences.json");
    if (driver.gnome) {
      const file = path.join(app.getPath("userData"), "gnome-session");
      driver.portal.token = {
        load: () => {
          try {
            return fs.readFileSync(file, "utf8");
          } catch {
            return null;
          }
        },
        save: (token) => fs.writeFileSync(file, token, { mode: 0o600 }),
      };
      // GNOME has its own stop button. Stop listening too, not just sharing.
      driver.portal.ended = (message) => {
        if (busy || voice) stop(message);
      };
    }
    if (fs.existsSync(configPath)) {
      try {
        const saved = JSON.parse(fs.readFileSync(configPath, "utf8"));
        if (saved && typeof saved === "object")
          config = waylandOnly ? { language: saved.language } : saved;
      } catch {
        console.warn("Could not read preferences. Using defaults.");
      }
    }
    appNotes = createAppNotes(app.getPath("userData"));
    packagedWhisper();
    useConnectorFolder(path.join(app.getPath("userData"), "connector"));
    // Voice works with every model here. Keep the choice of anyone who made one.
    if (whisper) config = { localVoice: true, ...config };
    session.defaultSession.setDisplayMediaRequestHandler((req, callback) => {
      if (waylandOnly || req.frame !== bar.webContents.mainFrame)
        return callback(null);
      sharing.answer(callback);
    });
    // GNOME forgets skipTaskbar when a window hides, then announces that it
    // “is ready” each time it returns. A toolbar never gets that notification.
    const type = driver.gnome ? { type: "toolbar" } : {};
    bar = windowFor("bar", {
      ...compact,
      ...(mac ? { type: "panel" } : type),
    });
    applyWin11Corners(bar);
    setBarThrottling(true);
    toBar = mail(bar.webContents);
    visibility = new Visibility(bar);
    if (waylandOnly)
      bar.on("blur", () => {
        previous = undefined;
      });
    bar.on("focus", () => {
      barFocusVersion++;
    });
    bar.setBounds(layout.place(primary().workArea, null));
    if (process.platform === "win32") bar.on("moved", trimBar);
    trimBar();
    if (process.platform === "win32")
      stopActiveWatch = watchActiveWindow(bar, () => {
        previous = driver.active();
      });
    if (!waylandOnly) {
      // Before the first connection, while the windows load.
      trustSystem();
      followSystemProxy(session.defaultSession);
      const refreshProxy = () => followProxy(provider());
      refreshProxy();
      app.on("browser-window-focus", refreshProxy);
      const defaultLlama = packagedPrograms("llama");
      const userLlama = path.join(app.getPath("userData"), "bin", "llama");
      const llamaPrograms =
        process.platform === "win32" &&
        !fs.existsSync(path.join(defaultLlama, "llama-server.exe")) &&
        fs.existsSync(path.join(userLlama, "llama-server.exe"))
          ? userLlama
          : defaultLlama;
      onDevice = new OnDevice({
        programs: llamaPrograms,
        folder: path.join(app.getPath("userData"), "models"),
        changed: (state) => setup?.send("onDevice", state),
      });
      setup = new Setup({
        permissions: permissionState,
        transcribe: (audio, signal) =>
          transcribe(audio, fetch, signal, languageCode(config.language), tr),
        isScroll: (text) =>
          shortcuts.match(text, config.language)?.action === "scroll",
        stopListening: () => {
          ui("reset");
          bar.hide();
        },
        showBar: show,
        remember,
      });
      function resolveControlSteps(rawSteps, { sourceFrameId = null } = {}) {
        const resolvedByIndex = new Map();
        const leasedItems = [];
        const seenControls = new Set();
        const resolvedSteps = rawSteps.map((raw, index) => {
          const s = raw && typeof raw === "object" ? { ...raw } : raw;
          if (!s || s.controlId == null) return s;
          const res = controlLeases.resolve(s.controlId, { sourceFrameId });
          if (!res.ok) {
            throw Error(
              "Paused · The referenced control is no longer available. Observe the screen again.",
            );
          }
          const { item, lease } = res;
          if (s.x != null || s.y != null) {
            if (
              !Number.isFinite(s.x) ||
              !Number.isFinite(s.y) ||
              s.x < item.left - 2 ||
              s.x > item.left + item.w + 2 ||
              s.y < item.top - 2 ||
              s.y > item.top + item.h + 2
            ) {
              throw Error(
                "Paused · Coordinates do not match the referenced control.",
              );
            }
          }
          s.x = item.x;
          s.y = item.y;
          resolvedByIndex.set(index, { controlId: s.controlId, item });
          for (const candidate of lease.items) {
            const key = candidate?.target?.control?.id ?? candidate;
            if (!seenControls.has(key)) {
              seenControls.add(key);
              leasedItems.push(candidate);
            }
          }
          return s;
        });
        return { steps: resolvedSteps, resolvedByIndex, leasedItems };
      }
      async function previewSteps(rawSteps, { sourceFrameId = null } = {}) {
        const cloned = Array.isArray(rawSteps)
          ? rawSteps.map((s) => (s && typeof s === "object" ? { ...s } : s))
          : rawSteps;
        const validated = validate(cloned, { requireEffect: true });
        const resolved = resolveControlSteps(validated, { sourceFrameId });
        const steps = resolved.steps;
        const appInfo = await Promise.resolve(frontApp?.()).catch(() => null);
        const display = compositor ? null : shared();
        const bounds = compositor
          ? await driver.monitor().catch(() => null)
          : display?.bounds || null;
        let physicalBounds = null;
        if (!mac && !compositor && display) {
          try {
            physicalBounds = displayPixels(screen, driver, display);
          } catch {}
        }
        const scaleFactor = display?.scaleFactor ?? 1;
        const elevated =
          driver.isElevated?.() ??
          (typeof process.geteuid === "function"
            ? process.geteuid() === 0
            : null);
        const mapPoint = (nx, ny) =>
          normalizedToPoint(nx, ny, {
            bounds,
            physicalBounds,
            scaleFactor,
            useDip: mac || compositor,
            dipToScreenPoint: (dip) => {
              try {
                return screen.dipToScreenPoint(dip);
              } catch {
                return dip;
              }
            },
          });
        const analyzed = steps.map((step, index) => {
          const bound = resolved.resolvedByIndex.get(index) || null;
          const item = bound?.item ?? null;
          const review = needsReview(step);
          const kind = review ? cost(step, { item, app: appInfo }) : null;
          const wouldAsk = review ? guard.asks(step, item, kind) : false;
          const unsupported =
            driver.gnome && step.action === "scroll" && Boolean(step.dx)
              ? "Horizontal scroll is not supported on GNOME."
              : null;
          const coordinates = mapPoint(step.x, step.y);
          const endCoordinates =
            step.action === "drag" ? mapPoint(step.x2, step.y2) : null;
          const warnings = [];
          if (step.action.includes("click") || step.action === "drag") {
            warnings.push(
              item
                ? "Control handle resolved from cached UIA lease; live UIA re-verification still runs at execution."
                : "Live UIA control lookup and target pixel checks only run during real execution.",
            );
          }
          if (step.action === "inspect") {
            warnings.push(
              "inspect queues a zoom only for internal AI turns; use opensky_observe with region for MCP.",
            );
          }
          return {
            index,
            step,
            ...(bound
              ? {
                  control: {
                    controlId: bound.controlId,
                    role: item.role,
                    name: item.name,
                    ...(typeof item.target?.control?.state === "boolean"
                      ? { state: item.target.control.state }
                      : {}),
                  },
                }
              : {}),
            needsReview: review,
            cost: kind,
            wouldAsk,
            ...(unsupported ? { unsupported } : {}),
            ...(coordinates ? { coordinates } : {}),
            ...(endCoordinates ? { endCoordinates } : {}),
            ...(warnings.length ? { warnings } : {}),
          };
        });
        return {
          ok: true,
          kind: "dry_run",
          dryRun: true,
          executed: false,
          preApproved: false,
          text: `Dry run validated ${analyzed.length} step(s).`,
          reviewMode: reviewMode(),
          activeApp: appInfo?.name || "",
          elevated,
          bounds,
          scaleFactor,
          steps: analyzed,
        };
      }
      mcpBridge = createMcpBridge({
        userDataDir: app.getPath("userData"),
        state: () => ({
          busy,
          paused: pausedTask,
          configured: configured(),
          provider: provider(),
          model: modelSettings(config, providerEnv)[provider()],
          version: app.getVersion(),
          pid: process.pid,
          elevated:
            driver.isElevated?.() ??
            (typeof process.geteuid === "function"
              ? process.geteuid() === 0
              : null),
        }),
        submit: (text) => {
          request = text;
          requestExternal = true;
          return run(text, { external: true });
        },
        act: async (
          steps,
          { includeImage = false, dryRun = false, sourceFrameId = null } = {},
        ) => {
          if (dryRun) return previewSteps(steps, { sourceFrameId });
          const validatedSteps = validate(steps, { requireEffect: true });
          const resolved = resolveControlSteps(validatedSteps, {
            sourceFrameId,
          });
          if (Date.now() < cooldownUntil) {
            throw Error(
              "Paused · You just took control. Wait a moment and try again.",
            );
          }
          if (busy || reviewing() || executing === epoch)
            throw Error("Paused · Another action is pending.");
          let priorObservation = null;
          if (sourceFrameId != null) {
            const ref = frameRing.get(sourceFrameId);
            if (!ref) {
              throw Error(
                "Paused · The referenced frame is no longer available. Observe the screen again.",
              );
            }
            if (Date.now() - ref.capturedAt > 15000) {
              throw Error(
                "Paused · The referenced frame expired. Observe the screen again.",
              );
            }
            priorObservation = {
              frame: ref.frame,
              at: ref.observedAt ?? 0,
            };
          } else if (
            guard.observation?.frame &&
            guard.now() - (guard.observation.at ?? 0) <= 15000
          ) {
            priorObservation = {
              frame: guard.observation.frame,
              at: guard.observation.at,
            };
          }
          cancel();
          watchEscape();
          clearTimeout(idleTimer);
          const token = epoch;
          const actStarted = performance.now();
          const timings = {
            parkMs: 0,
            baselineMs: 0,
            beforeMs: 0,
            inputMs: 0,
            settleMs: 0,
            postImageMs: 0,
            totalMs: 0,
            steps: resolved.steps.length,
          };
          request = "Direct actions";
          acted = false;
          busy = true;
          ui("busy", true);
          try {
            await release();
            if (token !== epoch) throw Error("Cancelled");
            const parkStarted = performance.now();
            const needsPark = (() => {
              if (
                reviewing() ||
                !bar ||
                bar.isDestroyed?.() ||
                !bar.isVisible?.()
              )
                return false;
              if (!priorObservation) return true;
              if (resolved.steps.some((st) => st.action === "copy_region"))
                return true;
              const display = compositor ? null : shared();
              const bounds = display?.bounds;
              const barBounds = bar.getBounds?.();
              if (!bounds || !barBounds) return true;
              const pad = 16;
              return resolved.steps.some((st) => {
                if (st.headless === true && st.controlId != null) return false;
                if (
                  !st.action?.includes("click") &&
                  st.action !== "drag" &&
                  st.action !== "scroll"
                )
                  return false;
                if (!Number.isFinite(st.x) || !Number.isFinite(st.y))
                  return true;
                const px = bounds.x + (st.x * bounds.width) / 1000;
                const py = bounds.y + (st.y * bounds.height) / 1000;
                return (
                  px >= barBounds.x - pad &&
                  px <= barBounds.x + barBounds.width + pad &&
                  py >= barBounds.y - pad &&
                  py <= barBounds.y + barBounds.height + pad
                );
              });
            })();
            if (needsPark && visibility?.park()) await delay(20);
            timings.parkMs = performance.now() - parkStarted;
            if (token !== epoch) throw Error("Cancelled");
            const baselineStarted = performance.now();
            let baselineFrame;
            if (priorObservation) {
              baselineFrame = priorObservation.frame;
              await guard.observe(baselineFrame, false);
              if (token !== epoch) throw Error("Cancelled");
              if (guard.observation) guard.observation.at = priorObservation.at;
            } else {
              baselineFrame = await media("frame");
              if (token !== epoch) throw Error("Cancelled");
              await guard.observe(baselineFrame, false);
              if (token !== epoch) throw Error("Cancelled");
            }
            timings.baselineMs = performance.now() - baselineStarted;
            if (resolved.leasedItems.length > 0 && guard.observation) {
              guard.observation.map = Promise.resolve(resolved.leasedItems);
            }
            const dispatch = guard.bind(
              baselineFrame,
              (s, checkCapture) =>
                act(s, false, checkCapture, {
                  resolvedByIndex: resolved.resolvedByIndex,
                  timings,
                  external: true,
                }),
              { allowMultiClick: true },
            );
            const result = await dispatch(resolved.steps);
            if (token !== epoch)
              return { ok: false, kind: "stopped", text: "Stopped" };
            let snapshotPayload = {};
            if (includeImage) {
              const postStarted = performance.now();
              const snap = await desktopState();
              if (token !== epoch)
                return { ok: false, kind: "stopped", text: "Stopped" };
              let imageDataUrl = guard.takeFrame();
              if (!imageDataUrl) {
                imageDataUrl = await media("frame");
                if (token !== epoch)
                  return { ok: false, kind: "stopped", text: "Stopped" };
              }
              const display = compositor ? null : shared();
              const entry = frameRing.push({
                frame: imageDataUrl,
                capturedAt: Date.now(),
                observedAt: guard.now(),
                windowId: driver.active?.() ?? "",
                activeApp: snap.activeApp,
                displayId: display?.id ?? null,
                bounds: snap.bounds,
                scaleFactor: display?.scaleFactor ?? 1,
              });
              timings.postImageMs = performance.now() - postStarted;
              snapshotPayload = {
                ...snap,
                imageDataUrl,
                frameId: entry.frameId,
                capturedAt: entry.capturedAt,
                scaleFactor: entry.scaleFactor,
                displayId: entry.displayId,
              };
            }
            if (token !== epoch)
              return { ok: false, kind: "stopped", text: "Stopped" };
            const halted = guard.unverified;
            const notice = halted ? unsure(tr, guard.reason) : null;
            const outcome = halted
              ? "unverified"
              : guard.lastOutcome?.status || "confirmed";
            const verification = guard.lastOutcome?.verification ?? null;
            if (token !== epoch)
              return { ok: false, kind: "stopped", text: "Stopped" };
            timings.totalMs = performance.now() - actStarted;
            const roundedTimings = {
              parkMs: roundMs(timings.parkMs),
              baselineMs: roundMs(timings.baselineMs),
              beforeMs: roundMs(timings.beforeMs),
              inputMs: roundMs(timings.inputMs),
              settleMs: roundMs(timings.settleMs),
              postImageMs: roundMs(timings.postImageMs),
              totalMs: roundMs(timings.totalMs),
              steps: timings.steps,
            };
            finish(result || tr("Done"), acted ? "done" : "reply");
            return {
              ok: !halted,
              kind: halted ? "notice" : "done",
              outcome,
              ...(verification ? { verification } : {}),
              timings: roundedTimings,
              text: notice
                ? [notice.title, notice.text].filter(Boolean).join(": ")
                : result || "Executed",
              ...(notice ? { notice } : {}),
              ...snapshotPayload,
            };
          } catch (e) {
            if (token === epoch) stop(e.message);
            const msg = e?.message || "Failed";
            return {
              ok: false,
              kind: msg.startsWith("Paused")
                ? "paused"
                : msg === "Cancelled" || msg === "Action cancelled"
                  ? "stopped"
                  : "error",
              outcome: "failed",
              ...(e?.blockingModal ? { blockingModal: e.blockingModal } : {}),
              text: msg,
            };
          }
        },
        halt: () => stop("", { cancelNote: true }),
        diagnostics: () => {
          const current = compositor ? null : shared();
          const allDisplays = compositor
            ? []
            : (screen.getAllDisplays?.() ?? [current].filter(Boolean));
          return machineDiagnostics({
            platform: process.platform,
            version: app.getVersion(),
            elevated:
              driver.isElevated?.() ??
              (typeof process.geteuid === "function"
                ? process.geteuid() === 0
                : null),
            displays: allDisplays.map((d) => {
              let physicalBounds = null;
              if (!mac && d) {
                try {
                  physicalBounds = displayPixels(screen, driver, d);
                } catch {}
              }
              return {
                id: d?.id ?? null,
                primary: d?.id === screen.getPrimaryDisplay?.()?.id,
                bounds: d?.bounds ?? null,
                physicalBounds,
                scaleFactor: d?.scaleFactor ?? 1,
              };
            }),
            selectedDisplayId: current?.id ?? null,
            uia: guard.access?.adapter?.stats?.() ?? null,
            inputMonitor: {
              enabled: process.platform === "win32" && !waylandOnly,
              failed: Boolean(winHooks.failed?.()),
            },
            permissions: permissionState(),
            voice: {
              enabled: config.voice !== false,
              packaged: Boolean(whisper),
              active: voice,
            },
            workflows: listWorkflows(app.getPath("userData")),
          });
        },
        workflows: () => listWorkflows(app.getPath("userData")),
        observe: async ({
          includeImage = true,
          region = null,
          includeControls = false,
          includeOcrText = false,
          includeWindows = false,
          controlsMode = "interactive",
          controlRootId = null,
        } = {}) => {
          const observeStarted = performance.now();
          let parkMs = 0,
            captureMs = 0,
            controlsMs = 0,
            ocrMs = 0;
          followActiveScreen();
          const snapshot = await desktopState();
          const windowsList = includeWindows ? listWindows() : undefined;
          const display = compositor ? null : shared();
          const displayId = display?.id ?? null;
          const scaleFactor = display?.scaleFactor ?? 1;
          const capturedAt = Date.now();
          const includeContainers = controlsMode === "skeleton";
          const runOcr = async (shot, activeRegion) => {
            if (!includeOcrText || !guard.access?.can?.("ocr")) return null;
            const t0 = performance.now();
            try {
              let bitmap = shot?.bitmap ?? null;
              let width = shot?.width ?? 0;
              let height = shot?.height ?? 0;
              if (
                !bitmap &&
                process.platform === "win32" &&
                !compositor &&
                display
              ) {
                if (winCapture.available()) {
                  const phys = displayPixels(screen, driver, display);
                  const grab = activeRegion
                    ? winCapture.captureCrop(phys, activeRegion)
                    : winCapture.captureFrame(phys, {
                        maxDim: 1440,
                        quality: 78,
                      });
                  if (grab) {
                    bitmap = grab.bitmap;
                    width = grab.width;
                    height = grab.height;
                  }
                }
              }
              if (!bitmap || !width || !height)
                return { items: [], truncated: false };
              const words = await guard.access.ocr({
                width,
                height,
                bgra: bitmap.toString("base64"),
              });
              return formatOcrLines(words, width, height, activeRegion);
            } catch {
              return { items: [], truncated: false };
            } finally {
              ocrMs = performance.now() - t0;
            }
          };
          const captureControls = async () => {
            if (!includeControls) return null;
            const t0 = performance.now();
            let rootId = null;
            if (controlRootId != null) {
              const resolved = controlLeases.resolve(controlRootId);
              if (!resolved.ok) {
                throw Object.assign(
                  Error(
                    "The referenced controlRootId is no longer available. Observe the screen again.",
                  ),
                  { status: 400 },
                );
              }
              rootId = resolved.item?.target?.control?.id ?? null;
              if (!rootId) {
                throw Object.assign(
                  Error("The referenced controlRootId cannot be expanded."),
                  { status: 400 },
                );
              }
            }
            try {
              const bounds = guard.bounds();
              const snapOpts = {
                ...(controlsMode !== "interactive"
                  ? { mode: controlsMode }
                  : {}),
                ...(rootId ? { rootId } : {}),
              };
              const raw = bounds
                ? await guard.access.run(
                    "snapshot",
                    Object.keys(snapOpts).length ? snapOpts : undefined,
                  )
                : null;
              const items =
                raw && bounds
                  ? controlMap(raw, bounds, false, { includeContainers })
                  : [];
              return {
                items,
                truncated: Boolean(raw?.truncated),
                windowId: raw?.window || (driver.active?.() ?? ""),
              };
            } catch {
              return {
                items: [],
                truncated: false,
                windowId: driver.active?.() ?? "",
              };
            } finally {
              controlsMs = performance.now() - t0;
            }
          };
          const buildTimings = () => ({
            parkMs: roundMs(parkMs),
            captureMs: roundMs(captureMs),
            controlsMs: roundMs(controlsMs),
            ...(includeOcrText ? { ocrMs: roundMs(ocrMs) } : {}),
            totalMs: roundMs(performance.now() - observeStarted),
          });
          if (!includeImage) {
            const [ctrl, ocr] = await Promise.all([
              captureControls(),
              includeOcrText ? runOcr(null, region) : Promise.resolve(null),
            ]);
            const lease = ctrl
              ? controlLeases.save({
                  frameId: null,
                  lastImageFrameId: frameRing.latest()?.frameId ?? null,
                  items: ctrl.items,
                  truncated: ctrl.truncated,
                  windowId: ctrl.windowId,
                  activeApp: snapshot.activeApp,
                  capturedAt,
                  mode: controlsMode,
                  rootControlId: controlRootId,
                  includeContainers,
                })
              : null;
            return {
              ...snapshot,
              capturedAt,
              displayId,
              scaleFactor,
              latestFrameId: frameRing.latest()?.frameId ?? null,
              controlsFrameId: lease?.frameId ?? null,
              timings: buildTimings(),
              ...(windowsList ? { windows: windowsList } : {}),
              ...(ocr
                ? {
                    ocrText: ocr.items,
                    ...(ocr.truncated ? { ocrTruncated: true } : {}),
                  }
                : {}),
              ...(lease
                ? {
                    controls: lease.list,
                    controlsTruncated: lease.truncated,
                    controlsLeaseId: lease.leaseId,
                    controlsMode,
                    ...(controlRootId ? { controlRootId } : {}),
                  }
                : {}),
            };
          }
          const parkStarted = performance.now();
          const shouldRestore = visibility?.park();
          if (shouldRestore) await delay(20);
          parkMs = performance.now() - parkStarted;
          const grabShot = async (activeRegion) => {
            const t0 = performance.now();
            try {
              if (
                process.platform === "win32" &&
                !compositor &&
                display &&
                winCapture.available()
              ) {
                try {
                  const phys = displayPixels(screen, driver, display);
                  const shot = activeRegion
                    ? winCapture.captureCrop(phys, activeRegion)
                    : winCapture.captureFrame(phys, {
                        maxDim: 1440,
                        quality: 78,
                      });
                  if (shot?.dataUrl) {
                    if (!activeRegion)
                      cacheDecodedImage?.(
                        shot.dataUrl,
                        shot.image,
                        shot.bitmap,
                      );
                    return shot;
                  }
                } catch {}
              }
              const dataUrl = await media(
                activeRegion ? "crop" : "frame",
                activeRegion,
              );
              return { dataUrl, bitmap: null, width: 0, height: 0 };
            } finally {
              captureMs = performance.now() - t0;
            }
          };
          try {
            if (region) {
              const [shot, ctrl] = await Promise.all([
                grabShot(region),
                captureControls(),
              ]);
              const imageDataUrl = shot.dataUrl;
              const ocr = includeOcrText ? await runOcr(shot, region) : null;
              const lease = ctrl
                ? controlLeases.save({
                    frameId: null,
                    lastImageFrameId: frameRing.latest()?.frameId ?? null,
                    items: ctrl.items,
                    truncated: ctrl.truncated,
                    windowId: ctrl.windowId,
                    activeApp: snapshot.activeApp,
                    capturedAt,
                    mode: controlsMode,
                    rootControlId: controlRootId,
                    includeContainers,
                  })
                : null;
              return {
                ...snapshot,
                region,
                imageDataUrl,
                capturedAt,
                displayId,
                scaleFactor,
                latestFrameId: frameRing.latest()?.frameId ?? null,
                controlsFrameId: lease?.frameId ?? null,
                timings: buildTimings(),
                ...(windowsList ? { windows: windowsList } : {}),
                ...(ocr
                  ? {
                      ocrText: ocr.items,
                      ...(ocr.truncated ? { ocrTruncated: true } : {}),
                    }
                  : {}),
                ...(lease
                  ? {
                      controls: lease.list,
                      controlsTruncated: lease.truncated,
                      controlsLeaseId: lease.leaseId,
                      controlsMode,
                      ...(controlRootId ? { controlRootId } : {}),
                    }
                  : {}),
              };
            }
            const sinceScroll = Date.now() - lastScrollAt;
            if (lastScrollAt > 0 && sinceScroll >= 0 && sinceScroll < 250) {
              await delay(Math.min(120, 250 - sinceScroll));
            }
            const canParallelControls = includeControls && !controlRootId;
            const [shot, parallelCtrl] = canParallelControls
              ? await Promise.all([grabShot(null), captureControls()])
              : [await grabShot(null), null];
            const imageDataUrl = shot.dataUrl;
            if (!busy && !reviewing()) {
              await guard.observe(imageDataUrl, false).catch(() => {});
            }
            const entry = frameRing.push({
              frame: imageDataUrl,
              capturedAt,
              observedAt: guard.now(),
              windowId: driver.active?.() ?? "",
              activeApp: snapshot.activeApp,
              displayId,
              bounds: snapshot.bounds,
              scaleFactor,
            });
            const [ctrl, ocr] = await Promise.all([
              parallelCtrl ? Promise.resolve(parallelCtrl) : captureControls(),
              includeOcrText ? runOcr(shot, null) : Promise.resolve(null),
            ]);
            const lease = ctrl
              ? controlLeases.save({
                  frameId: entry.frameId,
                  items: ctrl.items,
                  truncated: ctrl.truncated,
                  windowId: ctrl.windowId,
                  activeApp: snapshot.activeApp,
                  capturedAt: entry.capturedAt,
                  mode: controlsMode,
                  rootControlId: controlRootId,
                  includeContainers,
                })
              : null;
            if (!busy && !voice && !compositor) releaseScreen();
            return {
              ...snapshot,
              imageDataUrl,
              frameId: entry.frameId,
              capturedAt: entry.capturedAt,
              displayId,
              scaleFactor,
              timings: buildTimings(),
              ...(windowsList ? { windows: windowsList } : {}),
              ...(ocr
                ? {
                    ocrText: ocr.items,
                    ...(ocr.truncated ? { ocrTruncated: true } : {}),
                  }
                : {}),
              ...(lease
                ? {
                    controls: lease.list,
                    controlsTruncated: lease.truncated,
                    controlsLeaseId: lease.leaseId,
                    controlsFrameId: lease.frameId,
                    controlsMode,
                    ...(controlRootId ? { controlRootId } : {}),
                  }
                : {}),
            };
          } finally {
            if (shouldRestore) visibility.restore();
          }
        },
        notes: appNotes,
      });
      mcpBridge.start().catch(() => {});
    }
    const toggle = () => {
      if (!bar.isVisible() && setup?.pressed()) return;
      if (bar.isVisible() && bar.isFocused()) {
        stop();
        bar.hide();
      } else {
        open();
      }
    };
    hotkey = new Hotkey(globalShortcut, toggle);
    // GNOME and the Wayland-only mode set their shortcut in the desktop.
    if (!driver.gnome && !waylandOnly)
      hotkey.start(config.shortcut).then((value) => {
        shortcut = value;
        refreshSettings();
        presence.refresh();
      });
    presence = new Presence({
      state: presenceState,
      choose,
      tr,
      setTaskbar: (on) => {
        if (bar && !bar.isDestroyed?.()) bar.setSkipTaskbar?.(!on);
      },
    });
    applyPresence();
    if (!waylandOnly) updates.schedule(config.automaticUpdates);
    // macOS activates the app on its first launch. That must not reveal a
    // login start; a later Dock click still opens the bar.
    app.on("activate", (_, visible) => {
      if (setup?.active) return visible ? undefined : setup.returnToWindow();
      if (!startedAtLogin || barReady) open();
    });
    app.on("second-instance", (_, argv, _cwd, data) => {
      if (argv.includes("--stop")) {
        stop();
        if (!bar.isDestroyed()) bar.hide();
      } else if (argv.includes("--settings") && !waylandOnly)
        choose("settings");
      else if (
        !argv.includes(LOGIN_FLAG) &&
        Boolean(data?.waylandOnly) === waylandOnly
      )
        open();
    });
    function displayChanged(_, display, metrics) {
      if (bar.isDestroyed()) return;
      if (onlyRoom(metrics)) return position();
      frameRing.clear();
      controlLeases.clear();
      if (
        busy ||
        voice ||
        reviewing() ||
        numbers.active ||
        numberedEpoch === epoch
      )
        stop(tr("Display changed. Ask again."));
      if (!linux) refreshSettings();
      position();
    }
    screen.on("display-metrics-changed", displayChanged);
    screen.on("display-removed", (event, display) => {
      workScreen.removed(display.id);
      displayChanged(event, display);
    });
    if (!linux || waylandOnly) screen.on("display-added", displayChanged);
    // A login launch waits in the tray; the shortcut and tray menu still work.
    bar.once("ready-to-show", () => {
      barReady = true;
      if (startedAtLogin) return;
      if (!waylandOnly && !config.onboarded)
        return setup.open(config.setupStep || "welcome");
      if (process.argv.includes("--settings") && !waylandOnly)
        return choose("settings");
      visibility.showOnReady(show, voice);
    });
    bar.on("closed", () => {
      cleanup();
      app.quit();
    });
  });
app.on("will-quit", () => {
  cleanup();
  globalShortcut.unregisterAll();
});
