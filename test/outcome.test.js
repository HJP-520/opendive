const test = require("node:test");
const assert = require("node:assert/strict");
const { scrollMoved, scrollCheck } = require("../app/controls/outcome");

function makeFrame(width, height, draw) {
  const bytes = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const [r, g, b] = draw(x, y);
      bytes[i] = r;
      bytes[i + 1] = g;
      bytes[i + 2] = b;
      bytes[i + 3] = 255;
    }
  }
  return { width, height, bytes };
}

function stripeBand(y, shift = 0) {
  const sy = y + shift;
  if (sy >= 30 && sy < 42) return [10, 20, 200];
  if (sy >= 78 && sy < 88) return [200, 30, 30];
  if (sy >= 122 && sy < 134) return [20, 140, 40];
  return [255, 255, 255];
}

test("scrollMoved confirms motion matching dy direction and rejects opposite or unchanged frames", () => {
  const width = 120;
  const height = 200;
  const before = makeFrame(width, height, (_x, y) => stripeBand(y, 0));
  const down = makeFrame(width, height, (_x, y) => stripeBand(y, 24));
  const up = makeFrame(width, height, (_x, y) => stripeBand(y, -24));
  assert.equal(scrollMoved(before, down, { x: 500, y: 500, dy: 240 }), true);
  assert.equal(scrollMoved(before, down, { x: 500, y: 500, dy: -240 }), false);
  assert.equal(scrollMoved(before, up, { x: 500, y: 500, dy: -240 }), true);
  assert.equal(scrollMoved(before, before, { x: 500, y: 500, dy: 240 }), false);
  assert.equal(scrollMoved(before, down, { x: 1200, y: 500, dy: 240 }), false);
  assert.equal(scrollMoved(before, down, { x: 500, y: 500, dy: 0 }), false);
});

test("scrollMoved rejects localized clock flicker and scrollCheck decodes via nativeImage", () => {
  const width = 120;
  const height = 200;
  const before = makeFrame(width, height, (_x, y) => stripeBand(y, 0));
  const flicker = makeFrame(width, height, (x, y) =>
    x > 95 && y < 18 ? [0, 0, 0] : stripeBand(y, 0),
  );
  assert.equal(
    scrollMoved(before, flicker, { x: 500, y: 500, dy: 240 }),
    false,
  );
  const down = makeFrame(width, height, (_x, y) => stripeBand(y, 24));
  const frames = new Map([
    ["before", before],
    ["down", down],
  ]);
  const check = scrollCheck({
    createFromDataURL: (key) => {
      const f = frames.get(key);
      return f
        ? {
            isEmpty: () => false,
            getSize: () => ({ width: f.width, height: f.height }),
            toBitmap: () => f.bytes,
          }
        : { isEmpty: () => true };
    },
  });
  assert.equal(check("before", "down", { x: 500, y: 500, dy: 120 }), true);
  assert.equal(check("missing", "down", { x: 500, y: 500, dy: 120 }), false);
});

test("scrollMoved confirms blank-margin scroll over left-aligned text and rejects opposite dy", () => {
  const width = 400;
  const height = 240;
  const before = makeFrame(width, height, (x, y) =>
    x >= 30 && x <= 110 ? stripeBand(y, 0) : [255, 255, 255],
  );
  const down = makeFrame(width, height, (x, y) =>
    x >= 30 && x <= 110 ? stripeBand(y, 28) : [255, 255, 255],
  );
  assert.equal(scrollMoved(before, down, { x: 750, y: 500, dy: 240 }), true);
  assert.equal(scrollMoved(before, down, { x: 750, y: 500, dy: -240 }), false);
});

test("scrollMoved handles repeating-prefix numbered lines for integer and fractional shifts and rejects periodic zebra", () => {
  const width = 400;
  const height = 360;
  const lineH = 16;
  const drawNumberedLines = (shift) =>
    makeFrame(width, height, (x, y) => {
      const sy = y + shift;
      if (sy < 0) return [255, 255, 255];
      const lineIdx = Math.floor(sy / lineH);
      const localY = sy % lineH;
      if (localY < 4 || localY > 12) return [255, 255, 255];
      // Unique narrow line-number strip (x = 12..30)
      if (x >= 12 && x <= 30) {
        const bit = (x - 12) >> 1;
        const on =
          ((lineIdx >> (bit % 6)) & 1) === 1 || (lineIdx * 3 + bit) % 5 === 0;
        return on ? [20 + ((lineIdx * 37) % 180), 40, 200] : [255, 255, 255];
      }
      // Identical repeating prefix on every line (x = 36..160)
      if (x >= 36 && x <= 160 && (x - 36) % 8 < 4) return [30, 30, 30];
      return [255, 255, 255];
    });

  const before = drawNumberedLines(0);
  const intDown = drawNumberedLines(6 * lineH);
  assert.equal(scrollMoved(before, intDown, { x: 200, y: 500, dy: 240 }), true);
  assert.equal(
    scrollMoved(before, intDown, { x: 200, y: 500, dy: -240 }),
    false,
  );
  assert.equal(scrollMoved(before, intDown, { x: 750, y: 500, dy: 240 }), true);
  assert.equal(
    scrollMoved(before, intDown, { x: 750, y: 500, dy: -240 }),
    false,
  );

  const fracDown = drawNumberedLines(Math.round(6.6 * lineH));
  assert.equal(
    scrollMoved(before, fracDown, { x: 200, y: 500, dy: 240 }),
    true,
  );
  assert.equal(
    scrollMoved(before, fracDown, { x: 200, y: 500, dy: -240 }),
    false,
  );

  // Strictly identical periodic zebra stripes shifted by half period stay rejected
  const zebra = (shift) =>
    makeFrame(width, height, (x, y) =>
      x >= 40 && x <= 200 && Math.floor((y + shift) / 12) % 2 === 0
        ? [10, 10, 10]
        : [255, 255, 255],
    );
  assert.equal(
    scrollMoved(zebra(0), zebra(12), { x: 250, y: 500, dy: 240 }),
    false,
  );
});

test("scrollMoved gives up within its 250ms patience budget so Stop stays responsive", (t) => {
  const before = makeFrame(240, 240, (x, y) =>
    x % 7 < 3 && y % 11 < 4 ? [20, 20, 20] : [255, 255, 255],
  );
  const after = makeFrame(240, 240, (x, y) =>
    x % 7 < 3 && (y + 30) % 11 < 4 ? [20, 20, 20] : [255, 255, 255],
  );
  let now = 0;
  t.mock.method(performance, "now", () => (now += 300));
  assert.equal(scrollMoved(before, after, { x: 500, y: 500, dy: 240 }), false);
});

test("scrollCheck uses custom decodeFrame callback without calling createFromDataURL", () => {
  const before = makeFrame(120, 200, (_x, y) => stripeBand(y, 0));
  const down = makeFrame(120, 200, (_x, y) => stripeBand(y, 24));
  let nativeCalls = 0;
  let customCalls = 0;
  const check = scrollCheck(
    {
      createFromDataURL: () => {
        nativeCalls++;
        throw Error("should not decode via createFromDataURL");
      },
    },
    (key) => {
      customCalls++;
      return key === "a" ? before : down;
    },
  );
  assert.equal(check("a", "b", { x: 500, y: 500, dy: 240 }), true);
  assert.equal(nativeCalls, 0);
  assert.equal(customCalls, 2);
});
