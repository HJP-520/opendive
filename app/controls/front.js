// Names the app that will receive a key or click. Opensky uses this to tell a
// search field from a terminal or a chat. It stays on this computer.
const { setTimeout: wait } = require("node:timers/promises");
const { cleanName } = require("./map");
let read;
let listWinFn;
const PASSWORD_MANAGER_RE =
  /(?:1password|bitwarden|keepass|lastpass|dashlane|proton\s*pass)/i;
function mac() {
  const ffi = require("koffi");
  ffi.load("/System/Library/Frameworks/AppKit.framework/AppKit");
  const lib = ffi.load("/usr/lib/libobjc.A.dylib");
  const find = lib.func("void *objc_getClass(const char *)");
  const name = lib.func("void *sel_registerName(const char *)");
  const send = lib.func("objc_msgSend", "void *", ["void *", "void *"]);
  const text = lib.func("objc_msgSend", "const char *", ["void *", "void *"]);
  const number = lib.func("objc_msgSend", "int", ["void *", "void *"]);
  const pid = name("processIdentifier");
  const bundle = name("bundleURL");
  const workspace = send(find("NSWorkspace"), name("sharedWorkspace"));
  const string = (object, key) => {
    const value = object && send(object, name(key));
    return (value && text(value, name("UTF8String"))) || "";
  };
  return () => {
    const app = send(workspace, name("frontmostApplication"));
    const id = string(app, "bundleIdentifier");
    return id
      ? {
          id,
          name: string(app, "localizedName"),
          // The name on disk, which is the same in every language.
          file: string(send(app, bundle), "lastPathComponent"),
          pid: number(app, pid),
        }
      : null;
  };
}
function windows() {
  const ffi = require("koffi");
  const user = ffi.load("user32.dll");
  const kernel = ffi.load("kernel32.dll");
  const active = user.func("void *GetForegroundWindow()");
  const owner = user.func(
    "uint32_t GetWindowThreadProcessId(void *, _Out_ uint32_t *)",
  );
  const findChild = user.func(
    "void *FindWindowExW(void *, void *, const char16_t *, const char16_t *)",
  );
  const open = kernel.func("void *OpenProcess(uint32_t, int, uint32_t)");
  const close = kernel.func("int CloseHandle(void *)");
  const image = kernel.func(
    "int QueryFullProcessImageNameW(void *, uint32_t, void *, _Inout_ uint32_t *)",
  );
  const exeBuf = Buffer.alloc(2048);
  const pidArr = [0];
  const sizeArr = [1024];
  const processExe = (pid) => {
    if (!pid) return "";
    const proc = open(0x1000, 0, pid);
    if (!proc) return "";
    try {
      sizeArr[0] = 1024;
      if (!image(proc, 0, exeBuf, sizeArr)) return "";
      return exeBuf
        .toString("utf16le", 0, sizeArr[0] * 2)
        .split("\\")
        .at(-1);
    } finally {
      close(proc);
    }
  };
  const resolvePid = (window) => {
    pidArr[0] = 0;
    if (!window || !owner(window, pidArr) || !pidArr[0]) return 0;
    return pidArr[0];
  };
  const resolveAppInfo = (window) => {
    const pid = resolvePid(window);
    if (!pid) return null;
    let id = processExe(pid);
    if (!id) return null;
    let actualPid = pid;
    if (/^ApplicationFrameHost\.exe$/i.test(id)) {
      let child = null;
      for (let i = 0; i < 8; i++) {
        child = findChild(window, child, "Windows.UI.Core.CoreWindow", null);
        if (!child) break;
        const childPid = resolvePid(child);
        if (childPid && childPid !== pid) {
          const childExe = processExe(childPid);
          if (childExe) {
            id = childExe;
            actualPid = childPid;
            break;
          }
        }
      }
    }
    return { id, name: id.replace(/\.exe$/i, ""), pid: actualPid };
  };
  return () => resolveAppInfo(active());
}
function windowsList() {
  const ffi = require("koffi");
  const user = ffi.load("user32.dll");
  const kernel = ffi.load("kernel32.dll");
  let dwm = null;
  try {
    dwm = ffi
      .load("dwmapi.dll")
      .func("int DwmGetWindowAttribute(void *, uint32_t, void *, uint32_t)");
  } catch {}
  const active = user.func("void *GetForegroundWindow()");
  const enumWindows = user.func("int EnumWindows(void *, intptr_t)");
  const enumProc = ffi.proto("int EnumWindowsCb(void *, intptr_t)");
  const isVisible = user.func("int IsWindowVisible(void *)");
  const isIconic = user.func("int IsIconic(void *)");
  const getText = user.func("int GetWindowTextW(void *, void *, int)");
  const getRect = user.func("int GetWindowRect(void *, void *)");
  const owner = user.func(
    "uint32_t GetWindowThreadProcessId(void *, _Out_ uint32_t *)",
  );
  const findChild = user.func(
    "void *FindWindowExW(void *, void *, const char16_t *, const char16_t *)",
  );
  const open = kernel.func("void *OpenProcess(uint32_t, int, uint32_t)");
  const close = kernel.func("int CloseHandle(void *)");
  const image = kernel.func(
    "int QueryFullProcessImageNameW(void *, uint32_t, void *, _Inout_ uint32_t *)",
  );
  const exeBuf = Buffer.alloc(2048);
  const cloakedBuf = Buffer.alloc(4);
  const rectBuf = Buffer.alloc(16);
  const pidArr = [0];
  const sizeArr = [1024];
  const processExe = (pid, pidCache) => {
    if (!pid) return "";
    if (pidCache && pidCache.has(pid)) return pidCache.get(pid);
    const proc = open(0x1000, 0, pid);
    if (!proc) {
      pidCache?.set(pid, "");
      return "";
    }
    try {
      sizeArr[0] = 1024;
      if (!image(proc, 0, exeBuf, sizeArr)) {
        pidCache?.set(pid, "");
        return "";
      }
      const name = exeBuf
        .toString("utf16le", 0, sizeArr[0] * 2)
        .split("\\")
        .at(-1);
      pidCache?.set(pid, name);
      return name;
    } finally {
      close(proc);
    }
  };
  const pidOf = (hwnd) => {
    pidArr[0] = 0;
    return hwnd && owner(hwnd, pidArr) && pidArr[0] ? pidArr[0] : 0;
  };
  const isCloaked = (hwnd) => {
    if (!dwm) return false;
    cloakedBuf.fill(0);
    if (dwm(hwnd, 14 /* DWMWA_CLOAKED */, cloakedBuf, 4) !== 0) return false;
    return cloakedBuf.readUInt32LE(0) !== 0;
  };
  const rectOf = (hwnd) => {
    rectBuf.fill(0);
    const ok =
      (dwm &&
        dwm(hwnd, 9 /* DWMWA_EXTENDED_FRAME_BOUNDS */, rectBuf, 16) === 0) ||
      Boolean(getRect(hwnd, rectBuf));
    if (!ok) return null;
    const left = rectBuf.readInt32LE(0),
      top = rectBuf.readInt32LE(4),
      right = rectBuf.readInt32LE(8),
      bottom = rectBuf.readInt32LE(12);
    const width = right - left,
      height = bottom - top;
    return width > 0 && height > 0 ? { x: left, y: top, width, height } : null;
  };
  const titleBuf = Buffer.alloc(512);
  let activeCtx = null;
  const cb = ffi.register((hwnd) => {
    const ctx = activeCtx;
    if (!ctx) return 0;
    if (!hwnd || !isVisible(hwnd)) return 1;
    if (isCloaked(hwnd)) return 1;
    const pid = pidOf(hwnd);
    if (!pid || pid === ctx.ownPid) return 1;
    const bounds = rectOf(hwnd);
    if (!bounds || bounds.width < 40 || bounds.height < 40) return 1;
    let exe = processExe(pid, ctx.pidCache);
    if (!exe) return 1;
    if (/^ApplicationFrameHost\.exe$/i.test(exe)) {
      let child = null;
      for (let i = 0; i < 8; i++) {
        child = findChild(hwnd, child, "Windows.UI.Core.CoreWindow", null);
        if (!child) break;
        const childPid = pidOf(child);
        if (childPid && childPid !== pid) {
          const childExe = processExe(childPid, ctx.pidCache);
          if (childExe) {
            exe = childExe;
            break;
          }
        }
      }
    }
    const len = getText(hwnd, titleBuf, 256);
    const rawTitle =
      len > 0 ? titleBuf.toString("utf16le", 0, len * 2).trim() : "";
    const appName = exe.replace(/\.exe$/i, "");
    const title = PASSWORD_MANAGER_RE.test(appName) ? "" : cleanName(rawTitle);
    const minimized = Boolean(isIconic(hwnd));
    const foreground = ctx.fgAddr && String(ffi.address(hwnd)) === ctx.fgAddr;
    ctx.collected.push({ app: appName, title, foreground, minimized, bounds });
    return ctx.collected.length < ctx.maxWindows ? 1 : 0;
  }, ffi.pointer(enumProc));
  return ({ ownPid = process.pid, maxWindows = 24 } = {}) => {
    const fg = active();
    const collected = [];
    activeCtx = {
      ownPid,
      maxWindows,
      fgAddr: fg ? String(ffi.address(fg)) : "",
      collected,
      pidCache: new Map(),
    };
    try {
      enumWindows(cb, 0);
    } finally {
      activeCtx = null;
    }
    const n = collected.length;
    return collected.map((entry, idx) => ({ ...entry, zIndex: n - idx }));
  };
}
function listWindows(options = {}, platform = process.platform) {
  if (platform !== "win32") return [];
  try {
    listWinFn ??= windowsList();
    return listWinFn(options);
  } catch {
    return [];
  }
}
// Which Mac window gets the keys. People can now move and click while Opensky
// works, so typing has to stop when another window takes over. The answer only
// says whether it's still the same one. It holds no title.
function macWindow() {
  const ffi = require("koffi");
  const lib = ffi.load(
    "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
  );
  const create = lib.func("void *AXUIElementCreateApplication(int)");
  const copy = lib.func(
    "int AXUIElementCopyAttributeValue(void *, void *, _Out_ void **)",
  );
  const limit = lib.func("int AXUIElementSetMessagingTimeout(void *, float)");
  const equal = lib.func("bool CFEqual(void *, void *)");
  const release = lib.func("void CFRelease(void *)");
  const text = lib.func(
    "void *CFStringCreateWithCString(void *, const char *, uint32_t)",
  );
  const key = text(null, "AXFocusedWindow", 0x08000100);
  let known = null,
    number = 0;
  return (pid) => {
    const app = create(pid);
    if (!app) return 0;
    try {
      limit(app, 0.25);
      const out = [null];
      if (copy(app, key, out) || !out[0]) return 0;
      if (known && equal(known, out[0])) release(out[0]);
      else {
        if (known) release(known);
        known = out[0];
        number++;
      }
      return number;
    } finally {
      release(app);
    }
  };
}
let window;
// Null when nothing is in front. An app that won't name its window still
// counts as one target.
function frontWindow() {
  const app = frontApp("darwin");
  if (!app?.pid) return null;
  window ??= macWindow();
  return app.pid + ":" + window(app.pid);
}
// An app that is busy, often just after a click, can fail to name its window for
// a moment. That doesn't mean another window took over, so ask again briefly.
// This only reads. `expected` is the answer the caller compares with.
async function settledWindow(read, expected, delay) {
  let now = read();
  for (let i = 0; i < 6 && now?.endsWith(":0") && now !== expected; i++) {
    await delay(50);
    now = read();
  }
  return now;
}
// Null means unknown. The caller asks first in that case.
function frontApp(platform = process.platform) {
  try {
    read ??=
      platform === "darwin"
        ? mac()
        : platform === "win32"
          ? windows()
          : () => null;
    return read();
  } catch {
    return null;
  }
}
// macOS brings Opensky forward when somebody clicks in one of its windows, even
// in one that can't take the keyboard. After “Allow”, the keys would then go to
// the bar. Give them back to the app the person was in. Opensky still checks
// that it's the app from the question before it does anything.
function bringForward(pid) {
  const ffi = require("koffi");
  const lib = ffi.load("/usr/lib/libobjc.A.dylib");
  const find = lib.func("void *objc_getClass(const char *)");
  const name = lib.func("void *sel_registerName(const char *)");
  const get = lib.func("objc_msgSend", "void *", ["void *", "void *", "int"]);
  const activate = lib.func("objc_msgSend", "bool", [
    "void *",
    "void *",
    "uint64_t",
  ]);
  const app = get(
    find("NSRunningApplication"),
    name("runningApplicationWithProcessIdentifier:"),
    pid,
  );
  if (app) activate(app, name("activateWithOptions:"), 0);
}
function keepFront({
  read = frontApp,
  activate = bringForward,
  own = process.pid,
  delay = wait,
} = {}) {
  let last = null;
  const look = () => {
    const app = read();
    if (app?.pid && app.pid !== own) last = app.pid;
  };
  look();
  const timer = setInterval(look, 100);
  const stop = () => clearInterval(timer);
  return {
    stop,
    async restore(signal) {
      stop();
      // The click arrives a moment before macOS brings Opensky forward, so
      // wait until it hasn't happened for a while.
      for (let i = 0, calm = 0; i < 40 && calm < 8; i++) {
        if (signal.aborted) return;
        const forward = read()?.pid === own;
        calm = forward ? 0 : calm + 1;
        if (forward && last) activate(last);
        await delay(20);
      }
    },
  };
}
module.exports = {
  keepFront,
  frontApp,
  frontWindow,
  settledWindow,
  listWindows,
};
