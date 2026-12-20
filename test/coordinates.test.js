const test = require("node:test");
const assert = require("node:assert/strict");
const {
  clamp,
  displayPixels,
  gridPixel,
  normalizedToDip,
  normalizedToPoint,
  roiToNormalized,
  expandRegion,
  normalizedToCropPixels,
} = require("../app/coordinates");

test("normalizedToDip and normalizedToPoint handle 100/125/150/200% scaling and negative secondary monitors", () => {
  assert.equal(clamp(1200, 0, 1000), 1000);
  assert.equal(clamp(-5, 0, 1000), 0);

  const primary100 = normalizedToPoint(500, 500, {
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    scaleFactor: 1,
  });
  assert.deepEqual(primary100.dip, { x: 960, y: 540 });
  assert.deepEqual(primary100.screen, { x: 960, y: 540 });

  for (const scaleFactor of [1.25, 1.5, 2]) {
    const scaled = normalizedToPoint(250, 500, {
      bounds: { x: 0, y: 0, width: 1600, height: 900 },
      scaleFactor,
    });
    assert.deepEqual(scaled.dip, { x: 400, y: 450 });
    assert.deepEqual(scaled.screen, {
      x: Math.round(400 * scaleFactor),
      y: Math.round(450 * scaleFactor),
    });
  }

  const secondaryLeft = normalizedToPoint(500, 500, {
    bounds: { x: -1920, y: 120, width: 1920, height: 1080 },
    dipToScreenPoint: (p) => ({
      x: Math.round(p.x * 1.5),
      y: Math.round(p.y * 1.5),
    }),
  });
  assert.deepEqual(secondaryLeft.dip, { x: -960, y: 660 });
  assert.deepEqual(secondaryLeft.screen, { x: -1440, y: 990 });

  const dipOnly = normalizedToPoint(1000, 1000, {
    bounds: { x: 0, y: 0, width: 1000, height: 800 },
    scaleFactor: 2,
    useDip: true,
  });
  assert.deepEqual(dipOnly.dip, { x: 999, y: 799 });
  assert.deepEqual(dipOnly.screen, { x: 999, y: 799 });

  assert.equal(normalizedToDip(100, 100, null), null);
  assert.equal(
    normalizedToDip(NaN, 100, { x: 0, y: 0, width: 100, height: 100 }),
    null,
  );
});

test("roiToNormalized, expandRegion, and normalizedToCropPixels handle edge clamping and downsampling", () => {
  const mapped = roiToNormalized(500, 250, {
    x: 100,
    y: 200,
    w: 200,
    h: 400,
  });
  assert.deepEqual(mapped, { x: 200, y: 300 });

  const padded = expandRegion(
    { x: 10, y: 20, w: 100, h: 100 },
    { padding: 0.25 },
  );
  assert.equal(padded.x, 0);
  assert.equal(padded.y, 0);
  assert.ok(padded.w > 100 && padded.x + padded.w <= 1000);

  const crop = normalizedToCropPixels(
    { x: 0, y: 0, w: 500, h: 500 },
    3840,
    2160,
    { maxSide: 1024 },
  );
  assert.deepEqual(crop, {
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    effectiveScale: 1024 / 1920,
    outWidth: 1024,
    outHeight: 576,
  });
});

test("displayPixels, gridPixel, and physicalBounds avoid 150% DIP double-rounding drift", () => {
  const screenMock = {
    dipToScreenRect: (_win, rect) => ({
      x: 0,
      y: 0,
      width: Math.round(rect.width * 1.5),
      height: Math.round(rect.height * 1.5),
    }),
  };
  const display = {
    bounds: { x: 0, y: 0, width: 1707, height: 960 },
    scaleFactor: 1.5,
  };
  // 1707 * 1.5 = 2560.5 -> 2561 estimate, but real monitor is 2560 wide
  const exactDriver = {
    monitorPixels: () => ({ x: 0, y: 0, width: 2560, height: 1440 }),
  };
  const physical = displayPixels(screenMock, exactDriver, display);
  assert.deepEqual(physical, { x: 0, y: 0, width: 2560, height: 1440 });

  assert.deepEqual(displayPixels(screenMock, {}, display), {
    x: 0,
    y: 0,
    width: 2561,
    height: 1440,
  });

  assert.throws(
    () =>
      displayPixels(
        screenMock,
        { monitorPixels: () => ({ x: 0, y: 0, width: 1920, height: 1080 }) },
        display,
      ),
    /Display changed/,
  );

  assert.deepEqual(gridPixel(physical, { x: 1000, y: 1000 }), {
    x: 2559,
    y: 1439,
  });

  const mapped = normalizedToPoint(1000, 500, {
    bounds: display.bounds,
    physicalBounds: physical,
    scaleFactor: 1.5,
  });
  assert.deepEqual(mapped.screen, { x: 2559, y: 720 });
});
