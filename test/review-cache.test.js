const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

test("decodeImage caches real data URLs and bypasses short test stubs", () => {
  const calls = [];
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") {
      return {
        BrowserWindow: class {},
        ipcMain: { handle() {}, on() {}, removeHandler() {} },
        globalShortcut: { register() {}, unregister() {} },
        screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0 } }) },
        nativeImage: {
          createFromDataURL(url) {
            calls.push(url);
            return {
              url,
              isEmpty: () => false,
              getSize: () => ({ width: 10, height: 10 }),
            };
          },
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  let decodeImage;
  try {
    delete require.cache[require.resolve("../app/controls/review")];
    ({ decodeImage } = require("../app/controls/review"));
  } finally {
    Module._load = originalLoad;
  }

  const realA = "data:image/jpeg;base64," + "A".repeat(400);
  const realB = "data:image/jpeg;base64," + "B".repeat(400);
  const a1 = decodeImage(realA);
  const a2 = decodeImage(realA);
  assert.equal(a1, a2);
  assert.equal(calls.length, 1);

  const b1 = decodeImage(realB);
  assert.notEqual(b1, a1);
  assert.equal(calls.length, 2);

  // Short stub strings never hit the LRU cache.
  decodeImage("before");
  decodeImage("before");
  assert.equal(calls.length, 4);
});
