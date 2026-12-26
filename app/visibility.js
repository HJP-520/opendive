// Only restore a window we parked ourselves. User-initiated hides take priority.
class Visibility {
  constructor(win) {
    this.win = win;
  }
  // Automatic listening can hand focus back before the first paint on Windows.
  showOnReady(activate, listening, platform = process.platform) {
    if (platform !== "win32" || !listening) return activate();
    if (!this.parked && !this.win.isDestroyed() && !this.win.isVisible())
      this.win.showInactive();
  }
  park(point) {
    if (this.win.isDestroyed() || !this.win.isVisible() || this.win.isFocused())
      return false;
    if (point) {
      const b = this.win.getBounds();
      if (
        point.x < b.x ||
        point.y < b.y ||
        point.x >= b.x + b.width ||
        point.y >= b.y + b.height
      )
        return false;
    }
    this.parked = true;
    this.win.hide();
    return true;
  }
  // Temporarily reveal a bar we hid for capture. Hide it again before
  // rechecking the target, unless the user has taken focus.
  review(visible) {
    if (!this.parked || this.win.isDestroyed()) return;
    if (visible) this.win.showInactive();
    else if (!this.win.isFocused()) this.win.hide();
  }
  restore() {
    if (!this.parked) return;
    this.parked = false;
    if (!this.win.isDestroyed() && !this.win.isVisible())
      this.win.showInactive();
  }
}

// Above other windows. Windows puts the usual level right behind the taskbar,
// which a full-screen window pushes down, and Opensky would go down with it.
function onTop(win, platform = process.platform) {
  win.setAlwaysOnTop(true, platform === "win32" ? "pop-up-menu" : "floating");
}

function watchActiveWindow(win, onActive, intervalMs = 200) {
  const canWatchVisibility =
    typeof win.isVisible === "function" && typeof win.on === "function";
  let timer = null;
  let stopped = false;
  const pause = () => {
    clearInterval(timer);
    timer = null;
  };
  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    pause();
    if (canWatchVisibility) {
      win.off?.("show", start);
      win.off?.("hide", pause);
      win.removeListener?.("show", start);
      win.removeListener?.("hide", pause);
    }
  };
  const start = () => {
    if (stopped || timer) return;
    if (win.isDestroyed()) return cleanup();
    if (canWatchVisibility && !win.isVisible()) return;
    timer = setInterval(() => {
      if (win.isDestroyed()) return cleanup();
      if (canWatchVisibility && !win.isVisible()) return pause();
      if (!win.isFocused()) onActive();
    }, intervalMs);
    timer.unref?.();
  };
  if (canWatchVisibility) {
    win.on("show", start);
    win.on("hide", pause);
  }
  start();
  return cleanup;
}

// Give the keyboard back to the window people came from. Windows can leave the
// bar focused after both steps, and Opensky would take that for a takeover.
function letGo(win, target, focus, platform = process.platform) {
  if (!win || win.isDestroyed?.()) return false;
  win.blur();
  if (target) focus?.(target);
  if (platform !== "win32" || !win.isVisible() || !win.isFocused())
    return false;
  win.hide();
  win.showInactive();
  if (target) focus?.(target);
  return true;
}

// A window can be painted, and shown, before its scripts run. What the app says
// until then waits here, or it would be lost.
function mail(page) {
  let waiting = [];
  page.once("did-finish-load", () => {
    const early = waiting;
    waiting = null;
    if (page.isDestroyed?.()) return;
    for (const message of early) page.send(...message);
  });
  return (...message) => {
    if (page.isDestroyed?.()) return;
    if (waiting) waiting.push(message);
    else page.send(...message);
  };
}

function applyWin11Corners(win, platform = process.platform) {
  if (platform !== "win32" || !win || win.isDestroyed?.()) return false;
  try {
    const handle = win.getNativeWindowHandle?.();
    if (!handle || handle.length < 4) return false;
    const koffi = require("koffi");
    const dwmapi = koffi.load("dwmapi.dll");
    const setAttr = dwmapi.func(
      "int DwmSetWindowAttribute(void *hwnd, uint32 attr, void *val, uint32 size)",
    );
    const hwnd =
      handle.length >= 8 ? handle.readBigUInt64LE(0) : handle.readUInt32LE(0);
    const val = Buffer.alloc(4);
    val.writeUInt32LE(2 /* DWMWCP_ROUND */, 0);
    return setAttr(hwnd, 33 /* DWMWA_WINDOW_CORNER_PREFERENCE */, val, 4) === 0;
  } catch {
    return false;
  }
}

module.exports = {
  Visibility,
  onTop,
  watchActiveWindow,
  letGo,
  mail,
  applyWin11Corners,
};
