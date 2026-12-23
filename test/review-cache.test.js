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

test("cacheDecodedImage enables zero-copy stride patchMatches without decoding or cropping", () => {
  let decodeCalls = 0;
  let cropCalls = 0;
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
            decodeCalls++;
            return {
              url,
              isEmpty: () => false,
              getSize: () => ({ width: 20, height: 20 }),
              crop() {
                cropCalls++;
                throw Error("crop should not be called on pre-decoded bitmaps");
              },
            };
          },
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  let cacheDecodedImage, clearFrameCache, patchMatches;
  try {
    delete require.cache[require.resolve("../app/controls/review")];
    ({
      cacheDecodedImage,
      clearFrameCache,
      patchMatches,
    } = require("../app/controls/review"));
  } finally {
    Module._load = originalLoad;
  }

  const w = 20,
    h = 20;
  const bufA = Buffer.alloc(w * h * 4, 0x20);
  const bufB = Buffer.from(bufA);
  // Change pixel (1, 1) far outside the bottom-right area.
  const idx = (1 * w + 1) * 4;
  bufB[idx] = 0xff;
  bufB[idx + 1] = 0xff;
  bufB[idx + 2] = 0xff;

  const img = (bitmap) => ({
    isEmpty: () => false,
    getSize: () => ({ width: w, height: h }),
    toBitmap: () => bitmap,
    crop() {
      cropCalls++;
      throw Error("crop should not be called");
    },
  });
  const urlA = "data:image/jpeg;base64," + "X".repeat(300);
  const urlB = "data:image/jpeg;base64," + "Y".repeat(300);
  cacheDecodedImage(urlA, img(bufA), bufA);
  cacheDecodedImage(urlB, img(bufB), bufB);

  // Strict full-screen check with 1 changed pixel matches tolerance (limit=2).
  assert.equal(
    patchMatches(urlA, urlB, { action: "wait" }, { strict: true }),
    true,
  );
  // Paint a large block outside the target area.
  for (let y = 0; y < 6; y++) {
    for (let x = 0; x < 6; x++) {
      const i = (y * w + x) * 4;
      bufB[i] = bufB[i + 1] = bufB[i + 2] = 0xff;
    }
  }
  assert.equal(
    patchMatches(urlA, urlB, { action: "wait" }, { strict: true }),
    false,
  );
  // Bottom-right region ignores the change outside the active area.
  assert.equal(
    patchMatches(
      urlA,
      urlB,
      { action: "wait" },
      { x: 500, y: 500, w: 500, h: 500 },
    ),
    true,
  );
  assert.equal(decodeCalls, 0);
  assert.equal(cropCalls, 0);

  clearFrameCache();
});
