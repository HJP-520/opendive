const {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  nativeImage,
  screen,
  Tray,
} = require("electron");
const path = require("node:path");

const mac = process.platform === "darwin";
const win = process.platform === "win32";
const width = 250;

// The entries that make sense right now, in the order people look for them:
// what needs fixing, Stop, then everything else.
function entries({ tr, busy, listening, fix, keys, updates, settings }) {
  const list = [];
  if (fix) list.push({ ...fix, fix: true });
  if (busy) list.push({ id: "stop", label: tr("Stop") });
  list.push({
    id: "show",
    label: tr("Ask Opensky"),
    hint: keys.join(mac ? " " : " + "),
  });
  if (!busy && listening !== undefined)
    list.push(
      listening
        ? { id: "stop", label: tr("Stop listening") }
        : { id: "listen", label: tr("Start listening") },
    );
  list.push({ line: true });
  if (settings)
    list.push({
      id: "settings",
      label: tr("Settings…"),
      hint: mac ? "⌘ ," : "",
    });
  if (updates) list.push({ id: "updates", label: tr("Check for updates") });
  if (!list.at(-1).line) list.push({ line: true });
  list.push({ id: "quit", label: tr("Quit Opensky"), hint: mac ? "⌘ Q" : "" });
  return list;
}

// Where Opensky lives: the menu bar or tray, the Dock or taskbar, or both.
class Presence {
  constructor({ state, choose, tr, setTaskbar }) {
    Object.assign(this, { state, choose, tr, setTaskbar });
    this.tip = "Opensky";
    this.menuIdleTimer = null;
    ipcMain.on("menu:size", (event, height) => {
      if (event.sender !== this.menu?.webContents) return;
      if (Number.isFinite(height)) this.place(Math.ceil(height));
    });
    // Quitting closes every window. One that refuses would keep Opensky running
    // where nobody can see it, and no update could be installed.
    app.on("before-quit", () => {
      this.quitting = true;
      clearTimeout(this.menuIdleTimer);
      this.menuIdleTimer = null;
    });
    ipcMain.on("menu:choose", (event, id) => {
      if (event.sender !== this.menu?.webContents) return;
      this.menu.hide();
      if (typeof id === "string" && id) this.pick(id);
    });
  }
  pick(id) {
    // Only what the menu offered. A page can't ask for anything else.
    if (entries(this.state()).some((item) => item.id === id)) this.choose(id);
  }
  // A click on the icon does the same as “Ask Opensky” in the menu.
  open() {
    this.choose("show");
  }
  template() {
    return entries(this.state()).map((item) =>
      item.line
        ? { type: "separator" }
        : { label: item.label, click: () => this.pick(item.id) },
    );
  }
  apply(where) {
    const bar = !mac && !win ? true : where !== "dock";
    const dock = where !== "bar";
    if (bar && !this.tray) this.createTray();
    if (!bar && this.tray) {
      this.tray.destroy();
      this.tray = null;
    }
    if (mac) {
      if (dock) app.dock.show()?.catch(() => {});
      else app.dock.hide();
    }
    if (win) {
      if (where === "both" && typeof this.setTaskbar === "function") {
        this.setTaskbar(true);
        this.anchor?.destroy();
        this.anchor = null;
      } else {
        this.setTaskbar?.(false);
        this.taskbar(dock);
      }
      this.tasks();
    }
    this.refresh();
  }
  createTray() {
    const image = nativeImage
      .createFromPath(path.join(__dirname, "../assets/tray.png"))
      .resize({ width: 18, height: 18 });
    this.tray = new Tray(image);
    this.tray.setToolTip(this.tip);
    if (!mac && !win) {
      this.tray.setContextMenu(Menu.buildFromTemplate(this.template()));
      this.tray.on("click", () => this.open());
      return;
    }
    // Mac opens the menu with either button. On Windows a click is the bar.
    this.tray.on("click", () => (mac ? this.popup() : this.open()));
    this.tray.on("right-click", () => this.popup());
  }
  // Windows shows a button for a window, so keep an empty minimized one.
  taskbar(on) {
    if (!on) {
      this.anchor?.destroy();
      this.anchor = null;
      return;
    }
    if (this.anchor && !this.anchor.isDestroyed()) return;
    const anchor = (this.anchor = new BrowserWindow({
      width: 1,
      height: 1,
      frame: false,
      transparent: true,
      resizable: true,
      show: false,
      title: "Opensky",
      icon: path.join(__dirname, "../assets/icon.png"),
      webPreferences: { sandbox: true, contextIsolation: true },
    }));
    anchor.setOpacity(0);
    anchor.minimize();
    const back = () => {
      if (anchor.isDestroyed()) return;
      anchor.minimize();
      this.open();
    };
    anchor.on("restore", back);
    anchor.on("close", (event) => {
      if (this.quitting) return;
      event.preventDefault();
      this.choose("quit");
    });
  }
  setToolTip(text) {
    this.tip = text;
    this.tray?.setToolTip(text);
    this.refresh();
  }
  // Menus drawn by the system can't change while they're open.
  refresh() {
    if (mac) app.dock?.setMenu(Menu.buildFromTemplate(this.template()));
    else if (!win && this.tray)
      this.tray.setContextMenu(Menu.buildFromTemplate(this.template()));
  }
  // The right-click menu of Opensky's button in the Windows taskbar.
  tasks() {
    const task = (id, title) => ({
      program: process.execPath,
      arguments: (app.isPackaged ? "" : `"${app.getAppPath()}" `) + "--" + id,
      title,
      description: title,
      iconPath: process.execPath,
      iconIndex: 0,
    });
    app.setUserTasks([
      task("show", this.tr("Ask Opensky")),
      task("settings", this.tr("Settings…")),
      task("stop", this.tr("Stop")),
    ]);
  }
  popup() {
    clearTimeout(this.menuIdleTimer);
    this.menuIdleTimer = null;
    if (this.menu?.isVisible()) return this.menu.hide();
    // A click on the icon also takes the focus away and hides the menu.
    if (Date.now() - (this.hidden || 0) < 250) return;
    if (!this.menu || this.menu.isDestroyed()) this.createMenu();
    // Hidden overflow icons on Windows 11 can report an empty rect once the
    // overflow flyout closes. Capture the click location before menu loads.
    this.anchorPoint = screen?.getCursorScreenPoint?.();
    const show = () => {
      const state = this.state();
      this.menu.webContents.send("menu:items", {
        platform: process.platform,
        state: state.text,
        kind: state.kind,
        items: entries(state),
      });
    };
    if (this.menu.webContents.isLoading())
      this.menu.webContents.once("did-finish-load", show);
    else show();
  }
  createMenu() {
    const menu = (this.menu = new BrowserWindow({
      width,
      height: 10,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      hasShadow: mac,
      show: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      ...(mac ? { type: "panel" } : {}),
      webPreferences: {
        preload: path.join(__dirname, "menu-preload.js"),
        sandbox: true,
        contextIsolation: true,
      },
    }));
    menu.setAlwaysOnTop(true, "pop-up-menu");
    menu.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    menu.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    menu.webContents.on("will-navigate", (event) => event.preventDefault());
    menu.on("blur", () => menu.hide());
    menu.on("hide", () => {
      this.hidden = Date.now();
      clearTimeout(this.menuIdleTimer);
      this.menuIdleTimer = setTimeout(() => {
        this.menuIdleTimer = null;
        if (this.menu === menu && !menu.isDestroyed() && !menu.isVisible()) {
          menu.destroy();
          this.menu = null;
        }
      }, 30_000);
      this.menuIdleTimer.unref?.();
    });
    // If it can't load, the system's own menu still works.
    menu.webContents.on("did-fail-load", () => {
      menu.destroy();
      this.tray?.popUpContextMenu(Menu.buildFromTemplate(this.template()));
    });
    menu.loadFile(path.join(__dirname, "menu.html"));
  }
  place(height) {
    if (!this.menu || this.menu.isDestroyed() || !this.tray) return;
    const bounds = beside(
      this.tray.getBounds(),
      { width, height },
      (point) => screen.getDisplayNearestPoint(point),
      this.anchorPoint ?? screen?.getCursorScreenPoint?.(),
    );
    this.anchorPoint = null;
    this.menu.setBounds(bounds);
    if (win) this.menu.setBounds(bounds);
    this.menu.show();
    this.menu.focus();
  }
  dispose() {
    clearTimeout(this.menuIdleTimer);
    this.menuIdleTimer = null;
    if (this.menu && !this.menu.isDestroyed()) this.menu.destroy();
    this.menu = null;
    if (this.anchor && !this.anchor.isDestroyed()) this.anchor.destroy();
    this.anchor = null;
    if (this.tray) this.tray.destroy();
    this.tray = null;
  }
}
// Next to its icon, and 10 inside the screen on every side.
function beside(icon, size, displayAt, fallback) {
  const valid =
    icon &&
    [icon.x, icon.y, icon.width, icon.height].every(Number.isFinite) &&
    icon.width > 0 &&
    icon.height > 0;
  const target = valid
    ? icon
    : fallback && Number.isFinite(fallback.x) && Number.isFinite(fallback.y)
      ? { x: fallback.x, y: fallback.y, width: 0, height: 0 }
      : icon;
  const middle = {
    x: Math.round(target.x + target.width / 2),
    y: Math.round(target.y + target.height / 2),
  };
  const { bounds, workArea } = displayAt(middle);
  const top = middle.y < bounds.y + bounds.height / 2;
  const x = Math.max(
    workArea.x + 10,
    Math.min(
      middle.x - Math.round(size.width / 2),
      workArea.x + workArea.width - size.width - 10,
    ),
  );
  const y = top
    ? Math.max(workArea.y + 5, target.y + target.height + 5)
    : Math.min(
        workArea.y + workArea.height - size.height - 10,
        target.y - size.height - 10,
      );
  return { x, y, ...size };
}
module.exports = { Presence, entries, beside };
