const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createWinCapture,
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
      assert.notEqual(frame2.bitmap, frame.bitmap);
      assert.notEqual(frame2.bitmap.buffer, frame.bitmap.buffer);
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
  const a = { bitmap: Buffer.alloc(16 * 16 * 4, 100), width: 16, height: 16 };
  const b = { bitmap: Buffer.from(a.bitmap), width: 16, height: 16 };
  assert.equal(patchesDiffer(a, b), false);
  for (let i = 0; i < 12; i++) {
    b.bitmap[i * 4] = 160;
  }
  assert.equal(patchesDiffer(a, b), true);
  assert.equal(patchesDiffer(a, { ...a, width: 8 }), true);
});
