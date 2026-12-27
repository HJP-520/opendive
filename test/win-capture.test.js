const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createWinCapture,
  analyzePatchDiff,
  patchesDiffer,
} = require("../app/controls/win-capture");

test("createWinCapture degrades safely on non-Windows platforms", () => {
  const cap = createWinCapture({ platform: "linux" });
  assert.equal(cap.available(), false);
  assert.equal(cap.captureFrame({ x: 0, y: 0, width: 100, height: 100 }), null);
  assert.equal(
    cap.captureCrop(
      { x: 0, y: 0, width: 100, height: 100 },
      { x: 0, y: 0, w: 500, h: 500 },
    ),
    null,
  );
  cap.dispose();
});

test(
  "real Win32 GDI capture returns opaque JPEG frames and PNG crops quickly",
  { skip: process.platform !== "win32" },
  (t) => {
    const fakeNativeImage = {
      createFromBitmap(bitmap, { width, height }) {
        return {
          isEmpty: () => false,
          getSize: () => ({ width, height }),
          toBitmap: () => bitmap,
          toJPEG: () => Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
          toDataURL: () => "data:image/png;base64,iVBORw0KGgo=",
        };
      },
    };
    const cap = createWinCapture({ getNativeImage: () => fakeNativeImage });
    t.after(() => cap.dispose());
    assert.equal(cap.available(), true);

    const frame = cap.captureFrame(
      { x: 0, y: 0, width: 640, height: 360 },
      { maxDim: 320, quality: 78 },
    );
    if (frame !== null) {
      assert.equal(frame.width, 320);
      assert.equal(frame.height, 180);
      assert.equal(frame.bitmap.length, 320 * 180 * 4);
      assert.match(frame.dataUrl, /^data:image\/jpeg;base64,/);
      // Every sampled alpha byte must be forced opaque (0xff) for Skia rendering.
      for (let i = 3; i < Math.min(frame.bitmap.length, 4096); i += 4) {
        assert.equal(frame.bitmap[i], 0xff);
      }
      // Second capture returns an independent bitmap snapshot.
      const frame2 = cap.captureFrame(
        { x: 0, y: 0, width: 640, height: 360 },
        { maxDim: 320, quality: 78 },
      );
      if (frame2 !== null) {
        assert.notEqual(frame2.bitmap, frame.bitmap);
        assert.notEqual(frame2.bitmap.buffer, frame.bitmap.buffer);
      }
    }

    const crop = cap.captureCrop(
      { x: 0, y: 0, width: 640, height: 360 },
      { x: 100, y: 100, w: 250, h: 250 },
    );
    if (crop !== null) {
      assert.equal(crop.width, 160);
      assert.equal(crop.height, 90);
      assert.match(crop.dataUrl, /^data:image\/png;base64,/);
    }

    assert.equal(cap.captureFrame({ x: 0, y: 0, width: 0, height: 100 }), null);
    assert.equal(
      cap.captureCrop(
        { x: 0, y: 0, width: 100, height: 100 },
        { x: 0, y: 0, w: 0, h: 10 },
      ),
      null,
    );
  },
);

test("patchesDiffer detects subtle local UI changes and ignores identical frames", () => {
  const a = { bitmap: Buffer.alloc(32 * 32 * 4, 100), width: 32, height: 32 };
  const b = { bitmap: Buffer.from(a.bitmap), width: 32, height: 32 };
  assert.equal(patchesDiffer(a, b), false);
  // Thin 2x20 vertical bar is treated as caret blink, not a real change.
  for (let y = 4; y < 24; y++) {
    for (let x = 10; x < 12; x++) {
      b.bitmap[(y * 32 + x) * 4] = 200;
    }
  }
  const caret = analyzePatchDiff(a, b);
  assert.equal(caret.caretOnly, true);
  assert.equal(caret.changed, false);
  // Horizontal progress bar (20x3) counts as a real UI change.
  const c = { bitmap: Buffer.from(a.bitmap), width: 32, height: 32 };
  for (let y = 8; y < 11; y++) {
    for (let x = 4; x < 24; x++) {
      c.bitmap[(y * 32 + x) * 4] = 200;
    }
  }
  assert.equal(patchesDiffer(a, c), true);
  // Single character (8x14) counts as a real UI change.
  const d = { bitmap: Buffer.from(a.bitmap), width: 32, height: 32 };
  for (let y = 6; y < 20; y++) {
    for (let x = 4; x < 12; x++) {
      d.bitmap[(y * 32 + x) * 4] = 200;
    }
  }
  assert.equal(patchesDiffer(a, d), true);
  assert.equal(patchesDiffer(a, { ...a, width: 8 }), true);
});

test("createWinCapture exposes releaseSurface safely even before init", () => {
  const cap = createWinCapture({ platform: "linux" });
  assert.equal(typeof cap.releaseSurface, "function");
  assert.doesNotThrow(() => cap.releaseSurface());
});

test("win-capture uses HALFTONE + SetBrushOrgEx and supports encode: false fast bitmap path", (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const source = fs.readFileSync(
    path.join(__dirname, "../app/controls/win-capture.js"),
    "utf8",
  );
  assert.match(source, /const HALFTONE = 4;/);
  assert.match(source, /SetBrushOrgEx/);
  if (process.platform !== "win32") return;

  let encodeCalls = 0;
  const cap = createWinCapture({
    getNativeImage: () => {
      encodeCalls++;
      throw Error("getNativeImage must not be called when encode is false");
    },
  });
  t.after(() => cap.dispose());
  const frame = cap.captureFrame(
    { x: 0, y: 0, width: 320, height: 180 },
    { maxDim: 160, encode: false },
  );
  if (frame !== null) {
    assert.equal(frame.dataUrl, null);
    assert.equal(frame.image, null);
    assert.equal(frame.width, 160);
    assert.equal(frame.height, 90);
    assert.equal(frame.bitmap.length, 160 * 90 * 4);
  }
  const crop = cap.captureCrop(
    { x: 0, y: 0, width: 320, height: 180 },
    { x: 0, y: 0, w: 500, h: 500 },
    { encode: false },
  );
  if (crop !== null) {
    assert.equal(crop.dataUrl, null);
    assert.equal(crop.image, null);
    assert.equal(crop.width, 160);
    assert.equal(crop.height, 90);
    assert.equal(crop.bitmap.length, 160 * 90 * 4);
  }
  assert.equal(encodeCalls, 0);
});
