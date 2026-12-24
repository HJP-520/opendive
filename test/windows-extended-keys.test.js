const { test } = require("node:test");
const assert = require("node:assert/strict");

// Load the Windows driver against a recording user32.dll. Each test file runs
// in its own process, so the platform override stays here.
Object.defineProperty(process, "platform", { value: "win32" });
const sent = [];
const scanMap = { 37: 0x4b, 38: 0x48, 39: 0x4d, 40: 0x50, 91: 0x5b };
let mockGuiClass = "";
const user32 = {
  func: (signature) => {
    if (signature.includes("SendInput")) {
      return (count, input) => {
        sent.push(Buffer.from(input));
        return count;
      };
    }
    if (signature.includes("MapVirtualKeyExW")) {
      return (code) => scanMap[code] ?? 0;
    }
    if (signature.includes("GetGUIThreadInfo")) {
      return (_t, buf) => {
        if (!mockGuiClass) return 0;
        buf.writeBigUInt64LE(2n, 16);
        return 1;
      };
    }
    if (signature.includes("GetClassNameW")) {
      return (_h, buf) => {
        if (!mockGuiClass) return 0;
        buf.write(mockGuiClass, 0, "utf16le");
        return mockGuiClass.length;
      };
    }
    return () => 1;
  },
};
const koffi = require.resolve("koffi");
require.cache[koffi] = {
  id: koffi,
  filename: koffi,
  loaded: true,
  exports: { load: () => user32 },
};
const driver = require("../app/native");
const events = () =>
  sent.splice(0).map((b) => ({
    vk: b.readUInt16LE(8),
    scan: b.readUInt16LE(10),
    flags: b.readUInt32LE(12),
  }));

test("Windows marks navigation keys as extended and sets arrow scan codes", () => {
  driver.press("shift+home");
  assert.deepEqual(events(), [
    { vk: 16, scan: 0, flags: 0 },
    { vk: 36, scan: 0, flags: 1 },
    { vk: 36, scan: 0, flags: 3 },
    { vk: 16, scan: 0, flags: 2 },
  ]);
  driver.press("ctrl+shift+left");
  assert.deepEqual(events(), [
    { vk: 17, scan: 0, flags: 0 },
    { vk: 16, scan: 0, flags: 0 },
    { vk: 37, scan: 0x4b, flags: 1 },
    { vk: 37, scan: 0x4b, flags: 3 },
    { vk: 16, scan: 0, flags: 2 },
    { vk: 17, scan: 0, flags: 2 },
  ]);
  const navigation = {
    pageup: [33, 0],
    pagedown: [34, 0],
    end: [35, 0],
    home: [36, 0],
    left: [37, 0x4b],
    up: [38, 0x48],
    right: [39, 0x4d],
    down: [40, 0x50],
    delete: [46, 0],
  };
  for (const [name, [vk, scan]] of Object.entries(navigation)) {
    driver.press(name);
    assert.deepEqual(events(), [
      { vk, scan, flags: 1 },
      { vk, scan, flags: 3 },
    ]);
  }
  // Main keyboard keys and typed text keep their existing flags.
  for (const [name, vk] of [
    ["enter", 13],
    ["a", 65],
  ]) {
    driver.press(name);
    assert.deepEqual(events(), [
      { vk, scan: 0, flags: 0 },
      { vk, scan: 0, flags: 2 },
    ]);
  }
  driver.type("!%&'(");
  for (const { vk, flags } of events())
    assert.ok(vk === 0 && (flags === 4 || flags === 6));
});

test("Windows blockingPopup detects disabled root window with enabled modal popup", () => {
  const prevFunc = user32.func;
  user32.func = (signature) => {
    if (signature.includes("GetForegroundWindow")) return () => 100n;
    if (signature.includes("WindowFromPoint")) return () => 101n;
    if (signature.includes("GetAncestor")) return (h) => h;
    if (signature.includes("IsWindowEnabled")) return () => 0;
    if (signature.includes("GetWindow(")) return () => 200n;
    if (signature.includes("GetWindowTextW"))
      return (_h, buf) => {
        const text = "Save Changes";
        buf.write(text, 0, "utf16le");
        return text.length;
      };
    return prevFunc(signature);
  };
  try {
    delete require.cache[require.resolve("../app/native")];
    const winDriver = require("../app/native");
    assert.deepEqual(winDriver.blockingPopup(), {
      blocked: true,
      title: "Save Changes",
    });
    assert.deepEqual(winDriver.blockingPopup({ x: 100, y: 200 }), {
      blocked: true,
      title: "Save Changes",
    });
  } finally {
    user32.func = prevFunc;
    delete require.cache[require.resolve("../app/native")];
  }
});

test("Windows driver.type sends VK_RETURN for newlines and VK_TAB for tabs", () => {
  driver.type("a\nb\r\nc\td");
  assert.deepEqual(events(), [
    { vk: 0, scan: "a".charCodeAt(0), flags: 4 },
    { vk: 0, scan: "a".charCodeAt(0), flags: 6 },
    { vk: 13, scan: 0, flags: 0 },
    { vk: 13, scan: 0, flags: 2 },
    { vk: 0, scan: "b".charCodeAt(0), flags: 4 },
    { vk: 0, scan: "b".charCodeAt(0), flags: 6 },
    { vk: 13, scan: 0, flags: 0 },
    { vk: 13, scan: 0, flags: 2 },
    { vk: 0, scan: "c".charCodeAt(0), flags: 4 },
    { vk: 0, scan: "c".charCodeAt(0), flags: 6 },
    { vk: 9, scan: 0, flags: 0 },
    { vk: 9, scan: 0, flags: 2 },
    { vk: 0, scan: "d".charCodeAt(0), flags: 4 },
    { vk: 0, scan: "d".charCodeAt(0), flags: 6 },
  ]);
});

test("Windows driver.type uses Shift+Enter for newlines inside Chromium/Firefox editors", () => {
  mockGuiClass = "Chrome_RenderWidgetHostHWND";
  try {
    driver.type("a\nb");
    assert.deepEqual(events(), [
      { vk: 0, scan: "a".charCodeAt(0), flags: 4 },
      { vk: 0, scan: "a".charCodeAt(0), flags: 6 },
      { vk: 16, scan: 0, flags: 0 },
      { vk: 13, scan: 0, flags: 0 },
      { vk: 13, scan: 0, flags: 2 },
      { vk: 16, scan: 0, flags: 2 },
      { vk: 0, scan: "b".charCodeAt(0), flags: 4 },
      { vk: 0, scan: "b".charCodeAt(0), flags: 6 },
    ]);
  } finally {
    mockGuiClass = "";
  }
});
