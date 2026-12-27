// Pure-JS Set-of-Mark (SoM) BGRA annotator for Electron observe(annotate=true)
// matching Rust capture_native::annotate_som_bgra with zero native dependencies.

const DIGIT_FONT_5X7 = [
  [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110], // 0
  [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110], // 1
  [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111], // 2
  [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110], // 3
  [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010], // 4
  [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110], // 5
  [0b01110, 0b10000, 0b11110, 0b10001, 0b10001, 0b10001, 0b01110], // 6
  [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000], // 7
  [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110], // 8
  [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b11100], // 9
];

// Abyssal Telemetry palette in BGRA byte order.
const STROKE_BGRA = [0x9e, 0xb3, 0x19, 0xff]; // #19B39E sonar teal
const BADGE_BG_BGRA = [0x25, 0x20, 0x07, 0xff]; // #072025 dark navy-teal
const BADGE_BORDER_BGRA = [0xc7, 0xf0, 0x3e, 0xff]; // #3EF0C7 sonar accent
const BADGE_FG_BGRA = [0xf8, 0xfa, 0xf4, 0xff]; // #F4FAF8 crisp white
const MAX_SOM_BOXES = 64;

function parseControlIndex(controlId, fallback = 1) {
  if (typeof controlId === "string") {
    const match = /^c(\d+)$/i.exec(controlId.trim());
    if (match) {
      const n = Number(match[1]);
      if (Number.isInteger(n) && n >= 1) return n;
    }
  }
  return fallback;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function fillRect(buf, w, h, x0, y0, rw, rh, bgra) {
  const sx = Math.max(0, Math.trunc(x0));
  const sy = Math.max(0, Math.trunc(y0));
  const ex = Math.min(w, Math.trunc(x0 + rw));
  const ey = Math.min(h, Math.trunc(y0 + rh));
  const [b, g, r, a] = bgra;
  for (let y = sy; y < ey; y++) {
    let off = (y * w + sx) * 4;
    for (let x = sx; x < ex; x++) {
      buf[off] = b;
      buf[off + 1] = g;
      buf[off + 2] = r;
      buf[off + 3] = a;
      off += 4;
    }
  }
}

function drawRectOutline(buf, w, h, x0, y0, x1, y1, thickness, bgra) {
  const t = Math.max(1, Math.trunc(thickness));
  const rw = Math.max(1, x1 - x0);
  const rh = Math.max(1, y1 - y0);
  fillRect(buf, w, h, x0, y0, rw, t, bgra);
  fillRect(buf, w, h, x0, y1 - t, rw, t, bgra);
  fillRect(buf, w, h, x0, y0, t, rh, bgra);
  fillRect(buf, w, h, x1 - t, y0, t, rh, bgra);
}

function drawSomBadge(buf, w, h, x0, y0, labelNum) {
  const text = String(Math.max(0, Math.trunc(labelNum)));
  const digits = [];
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i) - 48;
    if (code >= 0 && code <= 9) digits.push(code);
  }
  if (!digits.length) return;
  const scale = w >= 1200 ? 2 : 1;
  const padX = 3 * scale;
  const padY = 2 * scale;
  const glyphW = 5 * scale;
  const glyphH = 7 * scale;
  const gap = scale;
  const badgeW = padX * 2 + digits.length * glyphW + (digits.length - 1) * gap;
  const badgeH = padY * 2 + glyphH;
  const bx = clamp(x0, 0, Math.max(0, w - badgeW));
  const by = clamp(y0 - badgeH, 0, Math.max(0, h - badgeH));

  fillRect(buf, w, h, bx, by, badgeW, badgeH, BADGE_BG_BGRA);
  drawRectOutline(
    buf,
    w,
    h,
    bx,
    by,
    bx + badgeW,
    by + badgeH,
    1,
    BADGE_BORDER_BGRA,
  );
  for (let di = 0; di < digits.length; di++) {
    const rows = DIGIT_FONT_5X7[digits[di]];
    const gx = bx + padX + di * (glyphW + gap);
    const gy = by + padY;
    for (let ry = 0; ry < 7; ry++) {
      const mask = rows[ry];
      for (let rx = 0; rx < 5; rx++) {
        if ((mask & (1 << (4 - rx))) !== 0) {
          fillRect(
            buf,
            w,
            h,
            gx + rx * scale,
            gy + ry * scale,
            scale,
            scale,
            BADGE_FG_BGRA,
          );
        }
      }
    }
  }
}

function annotateSomBgra(bgra, width, height, boxes) {
  const out = Buffer.from(bgra);
  const w = Math.trunc(width);
  const h = Math.trunc(height);
  if (w < 4 || h < 4 || out.length < w * h * 4 || !Array.isArray(boxes)) {
    return out;
  }
  const count = Math.min(MAX_SOM_BOXES, boxes.length);
  for (let i = 0; i < count; i++) {
    const b = boxes[i];
    if (!b || ![b.left, b.top, b.w, b.h].every(Number.isFinite)) continue;
    if (b.w <= 0 || b.h <= 0) continue;
    const x0 = Math.round((clamp(b.left, 0, 1000) / 1000) * w);
    const y0 = Math.round((clamp(b.top, 0, 1000) / 1000) * h);
    const x1 = Math.round((clamp(b.left + b.w, 0, 1000) / 1000) * w);
    const y1 = Math.round((clamp(b.top + b.h, 0, 1000) / 1000) * h);
    if (x1 <= x0 + 2 || y1 <= y0 + 2) continue;
    drawRectOutline(out, w, h, x0, y0, x1, y1, 2, STROKE_BGRA);
    drawSomBadge(out, w, h, x0, y0, b.labelNum ?? i + 1);
  }
  return out;
}

module.exports = {
  annotateSomBgra,
  parseControlIndex,
};
