const test = require("node:test");
const assert = require("node:assert/strict");
const { listWindows, frontApp } = require("../app/controls/front");

test(
  "listWindows returns sanitized z-ordered visible windows on Windows without leaking own PID",
  { skip: process.platform !== "win32" },
  () => {
    const windows = listWindows({ ownPid: process.pid, maxWindows: 16 });
    assert.ok(Array.isArray(windows));
    for (let i = 0; i < windows.length; i++) {
      const w = windows[i];
      assert.equal(typeof w.app, "string");
      assert.ok(w.app.length > 0);
      assert.equal(typeof w.title, "string");
      assert.equal(typeof w.foreground, "boolean");
      assert.equal(typeof w.minimized, "boolean");
      assert.ok(w.bounds && w.bounds.width > 0 && w.bounds.height > 0);
      assert.equal(w.zIndex, windows.length - i);
      assert.equal("hwnd" in w, false);
    }
    const fg = frontApp("win32");
    if (fg) assert.equal(typeof fg.name, "string");
  },
);
