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
