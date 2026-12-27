// Bind once. No shell or helper process on the input path.
const crypto = require("node:crypto");
const ffi = require("koffi");
const {
  windowsKeys,
  windowsKeyboard,
  windowsTyping,
  countPresses,
  countStrokes,
  waitForApprovalRelease,
  waitForEnterRelease,
} = require("./input-guard");
const { normalizeShortcut } = require("./commands");
const mac = process.platform === "darwin";
// Windows low-level hooks can truncate dwExtraInfo to 32 bits (and 32-bit hooks
// can sign-extend bit 31), so keep the per-process tag within positive 31 bits.
const EVENT_TAG = BigInt(
  crypto.randomBytes(4).readUInt32LE(0) & 0x7fffffff || 0x4f50534b,
);
const keys = {
  enter: [36, 13],
  tab: [48, 9],
  space: [49, 32],
  escape: [53, 27],
  backspace: [51, 8],
  delete: [117, 46],
  left: [123, 37],
  right: [124, 39],
  down: [125, 40],
  up: [126, 38],
  home: [115, 36],
  end: [119, 35],
  pageup: [116, 33],
  pagedown: [121, 34],
  primary: [55, 17],
  ctrl: [59, 17],
  shift: [56, 16],
  alt: [58, 18],
  meta: [55, 91],
  "-": [27, 189],
  "=": [24, 187],
  ",": [43, 188],
  ".": [47, 190],
  "/": [44, 191],
  "[": [33, 219],
  "]": [30, 221],
};
[
  0, 11, 8, 2, 14, 3, 5, 4, 34, 38, 40, 37, 46, 45, 31, 35, 12, 15, 1, 17, 32,
  9, 13, 7, 16, 6,
].forEach((code, i) => (keys[String.fromCharCode(97 + i)] = [code, 65 + i]));
[29, 18, 19, 20, 21, 23, 22, 26, 28, 25].forEach(
  (code, i) => (keys[i] = [code, 48 + i]),
);
[122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111].forEach(
  (code, i) => (keys["f" + (i + 1)] = [code, 112 + i]),
);

function quartz() {
  const lib = ffi.load(
    "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
  );
  const point = ffi.struct("SkyPoint", { x: "double", y: "double" });
  const mouse = lib.func("CGEventCreateMouseEvent", "void *", [
    "void *",
    "int",
    point,
    "int",
  ]);
  const wheel = lib.func(
    "void *CGEventCreateScrollWheelEvent(void *, int, uint32_t, ...)",
  );
  const keyboard = lib.func(
    "void *CGEventCreateKeyboardEvent(void *, uint16_t, bool)",
  );
  const unicode = lib.func(
    "void CGEventKeyboardSetUnicodeString(void *, unsigned long, const void *)",
  );
  const flags = lib.func("void CGEventSetFlags(void *, uint64_t)");
  const field = lib.func(
    "void CGEventSetIntegerValueField(void *, int, int64_t)",
  );
  const post = lib.func("void CGEventPost(int, void *)");
  const release = lib.func("void CFRelease(void *)");
  const idle = lib.func(
    "double CGEventSourceSecondsSinceLastEventType(int, uint32_t)",
  );
  const emit = (e) => {
    post(0, e);
    release(e);
  };
  const buttonKinds = {
    left: [1, 2, 0],
    right: [3, 4, 1],
    middle: [25, 26, 2],
  };
  const modMasks = {
    primary: 1 << 20,
    meta: 1 << 20,
    shift: 1 << 17,
    ctrl: 1 << 18,
    alt: 1 << 19,
  };
  const heldKeys = new Set();
  const heldButtons = new Set();
  const heldMask = () => {
    let m = 0;
    for (const k of heldKeys) m |= modMasks[k] || 0;
    return m;
  };
  let lastPoint = { x: 0, y: 0 };
  return {
    typing: () => idle(1, 10) < 0.032,
    move: (p) => {
      lastPoint = p;
      if (heldButtons.has("left")) emit(mouse(null, 6, p, 0));
      else if (heldButtons.has("right")) emit(mouse(null, 7, p, 1));
      else if (heldButtons.has("middle")) emit(mouse(null, 27, p, 2));
      else emit(mouse(null, 5, p, 0));
    },
    mouseDown(p, button = "left") {
      lastPoint = p;
      const [down, , num] = buttonKinds[button] || buttonKinds.left;
      heldButtons.add(button);
      emit(mouse(null, down, p, num));
    },
    mouseUp(p, button = "left") {
      lastPoint = p;
      const [, up, num] = buttonKinds[button] || buttonKinds.left;
      heldButtons.delete(button);
      emit(mouse(null, up, p, num));
    },
    click(p, button, count) {
      lastPoint = p;
      const [down, up, num] = buttonKinds[button] || buttonKinds.left;
      for (let i = 1; i <= count; i++)
        for (const type of [down, up]) {
          const e = mouse(null, type, p, num);
          field(e, 1, i);
          emit(e);
        }
    },
    scroll: (dy = 0, dx = 0) => {
      if (dx) emit(wheel(null, 0, 2, "int", -(dy || 0), "int", -dx));
      else if (dy) emit(wheel(null, 0, 1, "int", -dy));
    },
    key(code, down, mask) {
      const e = keyboard(null, code, down);
      flags(e, mask);
      emit(e);
    },
    keyDown(name) {
      if (!Object.hasOwn(keys, name)) throw Error("Unsupported key: " + name);
      heldKeys.add(name);
      const e = keyboard(null, keys[name][0], true);
      flags(e, heldMask());
      emit(e);
    },
    keyUp(name) {
      if (!Object.hasOwn(keys, name)) throw Error("Unsupported key: " + name);
      heldKeys.delete(name);
      const e = keyboard(null, keys[name][0], false);
      flags(e, heldMask());
      emit(e);
    },
    releaseAll() {
      for (const button of [...heldButtons]) {
        heldButtons.delete(button);
        try {
          const [, up, num] = buttonKinds[button] || buttonKinds.left;
          emit(mouse(null, up, lastPoint, num));
        } catch {}
      }
      for (const name of [...heldKeys].reverse()) {
        heldKeys.delete(name);
        try {
          const e = keyboard(null, keys[name][0], false);
          flags(e, heldMask());
          emit(e);
        } catch {}
      }
    },
    type(value) {
      for (const chunk of value.match(/.{1,12}/gsu) || []) {
        for (const down of [true, false]) {
          const e = keyboard(null, 0, down);
          flags(e, 0);
          unicode(e, chunk.length, Buffer.from(chunk, "utf16le"));
          emit(e);
        }
      }
    },
  };
}
const blocked = "Windows blocked input to this window.";
function windows() {
  const lib = ffi.load("user32.dll");
  const move = lib.func("int SetCursorPos(int, int)");
  const send = lib.func("uint32_t SendInput(uint32_t, const void *, int)");
  const active = lib.func("void *GetForegroundWindow()");
  const focus = lib.func("int SetForegroundWindow(void *)");
  const owner = lib.func("uint32_t GetWindowThreadProcessId(void *, void *)");
  const guiThreadInfo = lib.func("int GetGUIThreadInfo(uint32_t, void *)");
  const kbLayout = lib.func("void *GetKeyboardLayout(uint32_t)");
  const mapScan = lib.func(
    "uint32_t MapVirtualKeyExW(uint32_t, uint32_t, void *)",
  );
  const classOf = lib.func("int GetClassNameW(void *, void *, int)");
  const keyboard = windowsKeyboard(lib.func("int16_t GetAsyncKeyState(int)"));
  const held = countPresses(keyboard);
  const strokes = countStrokes(held);
  const cursorPixel = lib.func("int GetCursorPos(void *)");
  const monitorFrom = lib.func("void *MonitorFromRect(const void *, uint32_t)");
  const monitorInfo = lib.func("int GetMonitorInfoW(void *, void *)");
  const winFromPoint = lib.func("void *WindowFromPoint(int64_t)");
  const getAncestor = lib.func("void *GetAncestor(void *, uint32_t)");
  const winEnabled = lib.func("int IsWindowEnabled(void *)");
  const getWindow = lib.func("void *GetWindow(void *, uint32_t)");
  const getWindowText = lib.func("int GetWindowTextW(void *, void *, int)");
  const device = lib.func(
    "int EnumDisplayDevicesW(const void *, uint32_t, void *, uint32_t)",
  );
  const place = lib.func(
    "int SetWindowPos(void *, void *, int, int, int, int, uint32_t)",
  );
  const outer = lib.func("int GetWindowRect(void *, void *)");
  let k32 = null;
  let adv = null;
  let closeHandle = null;
  let openProcess = null;
  let openProcessToken = null;
  let getTokenInfo = null;
  try {
    k32 = ffi.load("kernel32.dll");
    adv = ffi.load("advapi32.dll");
    closeHandle = k32.func("int CloseHandle(void *)");
    openProcess = k32.func("void *OpenProcess(uint32_t, int, uint32_t)");
    openProcessToken = adv.func(
      "int OpenProcessToken(void *, uint32_t, _Out_ void **)",
    );
    getTokenInfo = adv.func(
      "int GetTokenInformation(void *, int, void *, uint32_t, void *)",
    );
  } catch {}
  const tokenLabelBuf = Buffer.alloc(96);
  const tokenSizeBuf = Buffer.alloc(4);
  const elevBuf = Buffer.alloc(4);
  const elevLenBuf = Buffer.alloc(4);
  const monitorRectBuf = Buffer.alloc(16);
  const monitorInfoBuf = Buffer.alloc(40);
  const monitorExtBuf = Buffer.alloc(104);
  const displayDevBuf = Buffer.alloc(840);
  const popupTitleBuf = Buffer.alloc(256);
  const rights = (pid) => {
    if (!openProcess || !openProcessToken || !getTokenInfo || !closeHandle)
      return null;
    if (!pid) return null;
    const program = openProcess(0x1000 /* QUERY_LIMITED_INFORMATION */, 0, pid);
    if (!program) return null;
    const token = [null];
    try {
      if (!openProcessToken(program, 8 /* QUERY */, token) || !token[0])
        return null;
      tokenLabelBuf.fill(0);
      tokenSizeBuf.fill(0);
      if (
        !getTokenInfo(
          token[0],
          25 /* IntegrityLevel */,
          tokenLabelBuf,
          96,
          tokenSizeBuf,
        )
      )
        return null;
      const end = tokenSizeBuf.readUInt32LE();
      return end >= 12 && end <= 96
        ? tokenLabelBuf.readUInt32LE(end - 4)
        : null;
    } catch {
      return null;
    } finally {
      if (token[0]) {
        try {
          closeHandle(token[0]);
        } catch {}
      }
      try {
        closeHandle(program);
      } catch {}
    }
  };
  const windowAt = (point) => {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y))
      return null;
    return winFromPoint(
      BigInt.asIntN(
        64,
        (BigInt(Math.round(point.y) | 0) << 32n) |
          BigInt.asUintN(32, BigInt(Math.round(point.x) | 0)),
      ),
    );
  };
  const ownRights = rights(process.pid);
  const pidBuf = Buffer.alloc(4);
  const mayUse = (...windowsToCheck) => {
    if (ownRights == null) return;
    // The foreground and target can belong to the same app. Check it once
    // here, but Windows can reuse its process ID before the next input.
    let checkedPid;
    for (const window of windowsToCheck) {
      if (!window) continue;
      pidBuf.fill(0);
      if (!owner(window, pidBuf)) continue;
      const pid = pidBuf.readUInt32LE();
      if (!pid || pid === checkedPid) continue;
      const level = rights(pid);
      if (level != null && level > ownRights) throw Error(blocked);
      checkedPid = pid;
    }
  };
  let attribute = null;
  try {
    attribute = ffi
      .load("dwmapi.dll")
      .func("int DwmGetWindowAttribute(void *, uint32_t, void *, uint32_t)");
  } catch {}
  const rectangle = (buffer, at = 0) => {
    const [left, top, right, bottom] = [0, 4, 8, 12].map((n) =>
      buffer.readInt32LE(at + n),
    );
    return { x: left, y: top, width: right - left, height: bottom - top };
  };
  function readMonitorInfo({ x, y, width, height }, extended = false) {
    [x, y, x + width, y + height].forEach((n, i) =>
      monitorRectBuf.writeInt32LE(n, 4 * i),
    );
    const handle = monitorFrom(monitorRectBuf, 0);
    const data = extended ? monitorExtBuf : monitorInfoBuf;
    data.fill(0);
    data.writeUInt32LE(data.length);
    if (handle && monitorInfo(handle, data)) return data;
  }
  let cachedElevated;
  function isElevated() {
    if (cachedElevated !== undefined) return cachedElevated;
    let token = null;
    try {
      if (!k32 || !adv || !openProcessToken || !getTokenInfo || !closeHandle)
        return (cachedElevated = null);
      const getCurrentProcess = k32.func("void *GetCurrentProcess()");
      const outToken = [null];
      if (
        !openProcessToken(getCurrentProcess(), 0x0008, outToken) ||
        !outToken[0]
      ) {
        return (cachedElevated = null);
      }
      token = outToken[0];
      elevBuf.fill(0);
      elevLenBuf.fill(0);
      if (!getTokenInfo(token, 20, elevBuf, 4, elevLenBuf)) {
        return (cachedElevated = null);
      }
      return (cachedElevated = elevBuf.readUInt32LE(0) !== 0);
    } catch {
      return (cachedElevated = null);
    } finally {
      if (token && closeHandle) {
        try {
          closeHandle(token);
        } catch {}
      }
    }
  }
  // Page Up through the arrows, Delete, and Windows key share scan codes with
  // the keypad or only exist as extended codes.
  const extended = new Set([33, 34, 35, 36, 37, 38, 39, 40, 46, 91]);
  const mouseFlags = {
    left: [0x0002, 0x0004],
    right: [0x0008, 0x0010],
    middle: [0x0020, 0x0040],
  };
  const heldKeys = new Set();
  const heldButtons = new Set();
  const singleInputBuf = Buffer.alloc(40);
  const clickPairBuf = Buffer.alloc(80);
  const cursorBuf = Buffer.alloc(8);
  const rectBuf = Buffer.alloc(16);
  const classBuf = Buffer.alloc(64);
  const guiThreadBuf = Buffer.alloc(72);
  const className = (window) => {
    if (!window) return "";
    const length = classOf(window, classBuf, 32);
    return classBuf.toString("utf16le", 0, length * 2);
  };
  const inBrowser = () => {
    guiThreadBuf.fill(0);
    guiThreadBuf.writeUInt32LE(guiThreadBuf.length, 0);
    const box =
      guiThreadInfo(0, guiThreadBuf) && guiThreadBuf.readBigUInt64LE(16);
    return /^(?:Chrome_|Mozilla)/.test(className(box || active()));
  };
  const scan = (code) =>
    mapScan(code, 0, kbLayout(owner(active(), null))) & 0xff;
  function key(code, down, unicode = false) {
    // A key that is down has to come up again, whatever is in front by then.
    if (down) mayUse(active());
    singleInputBuf.fill(0);
    singleInputBuf.writeUInt32LE(1, 0);
    singleInputBuf.writeUInt16LE(unicode ? 0 : code, 8);
    singleInputBuf.writeUInt16LE(unicode ? code : scan(code), 10);
    singleInputBuf.writeUInt32LE(
      (unicode ? 4 : extended.has(code) ? 1 : 0) | (down ? 0 : 2),
      12,
    );
    singleInputBuf.writeBigUInt64LE(EVENT_TAG, 24);
    if (!send(1, singleInputBuf, 40)) throw Error(blocked);
  }
  function mouseInput(flags, data = 0) {
    singleInputBuf.fill(0);
    singleInputBuf.writeUInt32LE(0, 0);
    singleInputBuf.writeUInt32LE(data >>> 0, 16);
    singleInputBuf.writeUInt32LE(flags >>> 0, 20);
    singleInputBuf.writeBigUInt64LE(EVENT_TAG, 32);
    if (!send(1, singleInputBuf, 40)) throw Error(blocked);
  }
  return {
    active,
    focus,
    // The taskbar has the keyboard for a moment while it moves between apps.
    passing(window) {
      return /^Shell_(?:Secondary)?TrayWnd$/.test(className(window));
    },
    isElevated,
    typing: () => windowsTyping(held),
    beginInput: keyboard.begin,
    pressing: () => [1, 2, 4].some((button) => held(button) < 0),
    clicks: () => held.clicks(),
    strokes,
    enterHeld: () => held(13) < 0,
    heldKeys: () => [...windowsKeys(held)],
    monitorPixels({ x, y, width, height }) {
      [x, y, x + width, y + height].forEach((v, i) =>
        monitorRectBuf.writeInt32LE(v, i * 4),
      );
      const handle = monitorFrom(monitorRectBuf, 0);
      monitorInfoBuf.fill(0);
      monitorInfoBuf.writeUInt32LE(monitorInfoBuf.length);
      if (!handle || !monitorInfo(handle, monitorInfoBuf)) return null;
      const left = monitorInfoBuf.readInt32LE(4),
        top = monitorInfoBuf.readInt32LE(8);
      return {
        x: left,
        y: top,
        width: monitorInfoBuf.readInt32LE(12) - left,
        height: monitorInfoBuf.readInt32LE(16) - top,
      };
    },
    cursorPixels() {
      if (!cursorPixel(cursorBuf))
        throw Error("Paused · The pointer moved off target");
      return { x: cursorBuf.readInt32LE(0), y: cursorBuf.readInt32LE(4) };
    },
    blockingPopup(point = null) {
      try {
        let hwnd;
        if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
          const packed = BigInt.asIntN(
            64,
            (BigInt(Math.round(point.y) | 0) << 32n) |
              BigInt(Math.round(point.x) >>> 0),
          );
          hwnd = winFromPoint(packed);
        } else {
          hwnd = active();
        }
        if (!hwnd) return null;
        const root = getAncestor(hwnd, 2) || hwnd;
        if (winEnabled(root)) return null;
        const popup = getWindow(root, 6);
        if (!popup || popup === root) return null;
        const len = getWindowText(popup, popupTitleBuf, 128);
        const title =
          len > 0 ? popupTitleBuf.toString("utf16le", 0, len * 2).trim() : "";
        return { blocked: true, title: title || "Modal dialog" };
      } catch {
        return null;
      }
    },
    // The number Windows gives the main display, or null if that's unclear.
    // Chromium numbers the screens it captures in the same order.
    primaryScreen() {
      const main = [];
      for (let i = 0; i < 64; i++) {
        displayDevBuf.fill(0); // DISPLAY_DEVICEW
        displayDevBuf.writeUInt32LE(displayDevBuf.length);
        if (!device(null, i, displayDevBuf, 0)) break;
        // Switched on (1) and main (4).
        if ((displayDevBuf.readUInt32LE(324) & 5) === 5) main.push(i);
      }
      return main.length === 1 ? main[0] : null;
    },
    // Without DirectX, WebRTC identifies captures by their Windows
    // enumeration index. Match the selected monitor by its native name and
    // recheck the physical rectangle before accepting that index.
    screenNumber(bounds) {
      const data = readMonitorInfo(bounds, true);
      if (!data) return null;
      const { x, y, width, height } = bounds;
      if (
        [x, y, x + width, y + height].some(
          (n, i) => data.readInt32LE(4 + 4 * i) !== n,
        )
      )
        return null;
      const nameAt = (buf, at) =>
        buf.toString("utf16le", at, at + 64).split("\0")[0];
      const name = nameAt(data, 40);
      if (!name) return null;
      let found = null;
      for (let i = 0; i < 64; i++) {
        displayDevBuf.fill(0);
        displayDevBuf.writeUInt32LE(displayDevBuf.length);
        if (!device(null, i, displayDevBuf, 0)) return found;
        if (
          !(displayDevBuf.readUInt32LE(324) & 1) ||
          nameAt(displayDevBuf, 4) !== name
        )
          continue;
        if (found !== null) return null;
        found = i;
      }
      return null;
    },
    // Where a window is, in physical pixels. Null for taskbar and desktop.
    frameOf(window) {
      if (
        !window ||
        /^(?:Progman|WorkerW|Shell_(?:Secondary)?TrayWnd)$/.test(
          className(window),
        )
      )
        return null;
      const readers = [
        ...(attribute ? [(rect) => attribute(window, 9, rect, 16)] : []),
        (rect) => !outer(window, rect),
      ];
      for (const read of readers) {
        rectBuf.fill(0);
        if (read(rectBuf)) continue;
        const frame = rectangle(rectBuf);
        if (frame.width > 0 && frame.height > 0) return frame;
      }
      return null;
    },
    // Exactly this many pixels. Without SWP_NOSENDCHANGING (0x400), Windows
    // applies its smallest size. It moves (2), raises (4) and activates (16)
    // nothing.
    resize: (handle, width, height) =>
      place(ffi.decode(handle, "void *"), null, 0, 0, width, height, 0x416),
    waitForApprovalRelease: (options) => waitForApprovalRelease(held, options),
    waitForEnterRelease: (options) => waitForEnterRelease(held, options),
    move: (p) => {
      if (!move(p.x, p.y)) throw Error(blocked);
    },
    mouseDown(p, button = "left") {
      mayUse(active(), windowAt(p));
      const pair = mouseFlags[button] || mouseFlags.left;
      heldButtons.add(button);
      mouseInput(pair[0]);
    },
    mouseUp(_p, button = "left") {
      const pair = mouseFlags[button] || mouseFlags.left;
      heldButtons.delete(button);
      mouseInput(pair[1]);
    },
    click(p, button = "left", count = 1) {
      mayUse(active(), windowAt(p));
      const [downFlag, upFlag] = mouseFlags[button] || mouseFlags.left;
      clickPairBuf.fill(0);
      clickPairBuf.writeUInt32LE(downFlag >>> 0, 20);
      clickPairBuf.writeBigUInt64LE(EVENT_TAG, 32);
      clickPairBuf.writeUInt32LE(upFlag >>> 0, 40 + 20);
      clickPairBuf.writeBigUInt64LE(EVENT_TAG, 40 + 32);
      for (let i = 0; i < count; i++) {
        if (send(2, clickPairBuf, 40) !== 2) throw Error(blocked);
      }
    },
    scroll(dy = 0, dx = 0) {
      mayUse(active(), windowAt(this.cursorPixels()));
      if (dy) mouseInput(0x0800, -dy >>> 0);
      if (dx) mouseInput(0x1000, dx >>> 0);
    },
    key: (code, down) => key(code, down),
    keyDown(name) {
      if (!Object.hasOwn(keys, name)) throw Error("Unsupported key: " + name);
      heldKeys.add(name);
      key(keys[name][1], true);
    },
    keyUp(name) {
      if (!Object.hasOwn(keys, name)) throw Error("Unsupported key: " + name);
      heldKeys.delete(name);
      key(keys[name][1], false);
    },
    releaseAll() {
      for (const button of [...heldButtons]) {
        heldButtons.delete(button);
        try {
          const [, upFlag] = mouseFlags[button] || mouseFlags.left;
          mouseInput(upFlag);
        } catch {}
      }
      for (const name of [...heldKeys].reverse()) {
        heldKeys.delete(name);
        try {
          key(keys[name][1], false);
        } catch {}
      }
    },
    type(value) {
      const normalized = String(value).replace(/\r\n?/g, "\n");
      for (let i = 0; i < normalized.length; i++) {
        const ch = normalized.charCodeAt(i);
        if (ch === 10) {
          if (inBrowser()) driver.press("shift+enter");
          else for (const down of [true, false]) key(13, down, false);
        } else if (ch === 9) {
          for (const down of [true, false]) key(9, down, false);
        } else {
          for (const down of [true, false]) key(ch, down, true);
        }
      }
    },
  };
}
const driver = mac ? quartz() : windows();
driver.eventTag = EVENT_TAG;
driver.eventTagHex = EVENT_TAG.toString(16).padStart(16, "0");
driver.isElevated =
  typeof driver.isElevated === "function"
    ? driver.isElevated
    : () =>
        typeof process.geteuid === "function" ? process.geteuid() === 0 : null;
driver.press = (value) => {
  const chord = normalizeShortcut(value).split("+");
  const modifiers = {
    primary: 1 << 20,
    meta: 1 << 20,
    shift: 1 << 17,
    ctrl: 1 << 18,
    alt: 1 << 19,
  };
  if (
    chord.length > 5 ||
    chord.some(
      (k, i) =>
        !Object.hasOwn(keys, k) ||
        (i < chord.length - 1 && !Object.hasOwn(modifiers, k)),
    )
  )
    throw Error("Unsupported shortcut: " + String(value).slice(0, 40));
  let mask = 0;
  const held = [];
  try {
    for (const k of chord) {
      mask |= modifiers[k] || 0;
      driver.key(keys[k][mac ? 0 : 1], true, mask);
      held.unshift(k);
    }
  } finally {
    for (const k of held) {
      mask &= ~(modifiers[k] || 0);
      driver.key(keys[k][mac ? 0 : 1], false, mask);
    }
  }
};
module.exports = driver;
