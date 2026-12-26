// Compare vertical motion near the wheel, not the whole desktop. A clock,
// caret, hover or redraw can change a frame without scrolling the pane.
// Pixels stay local and are only sampled while checking this one action.
// The mouse pointer can be in the picture. It stays where it is, on top of what
// moves. An arrow points at the spot from below, and a text cursor is around it.
// `mouse` is where the person's own rests, if that isn't where Opensky scrolled.
const cursor = { left: 12, right: 24, above: 16, below: 28 };
const patience = 250; // Milliseconds. Bound CPU time so Stop stays responsive.

function scrollMoved(a, b, { x, y, dy, mouse }) {
  if (!a || !b || !(x >= 0 && y >= 0 && x <= 1000 && y <= 1000) || !dy)
    return false;
  const { width, height } = a;
  if (
    width !== b.width ||
    height !== b.height ||
    width < 32 ||
    height < 32 ||
    a.bytes.length !== width * height * 4 ||
    b.bytes.length !== a.bytes.length
  )
    return false;
  // Sample nine vertical lines around the pointer. Compare only where the
  // original pixel visibly changed. Matching blank space proves nothing.
  const pixel = (at) => [
    Math.round((at.x * (width - 1)) / 1000),
    Math.round((at.y * (height - 1)) / 1000),
  ];
  const [cx, cy] = pixel({ x, y });
  const arrows = [[cx, cy], ...(mouse ? [pixel(mouse)] : [])];
  const underCursor = (col, row) =>
    arrows.some(
      ([ax, ay]) =>
        col >= ax - cursor.left &&
        col <= ax + cursor.right &&
        row >= ay - cursor.above &&
        row <= ay + cursor.below,
    );
  const gap = Math.max(2, Math.floor(width / 55));
  const stride = width * 4;
  const samples = [];
  const distance = (i, j) =>
    Math.abs(a.bytes[i] - b.bytes[j]) +
    Math.abs(a.bytes[i + 1] - b.bytes[j + 1]) +
    Math.abs(a.bytes[i + 2] - b.bytes[j + 2]);
  const radius = Math.ceil(height * 0.38);
  const rowStart = Math.max(0, cy - radius);
  const rowEnd = Math.min(height, cy + radius);
  function evaluate(samples) {
    if (samples.length < 12) return false;
    const began = performance.now();
    // Text and images must reappear together over several rows and columns.
    // Reject ambiguous periodic patterns and motion in the opposite direction.
    function best(direction) {
      let score = 0;
      let bestRatio = 0;
      let bestRatioHits = 0;
      for (let shift = 2; shift < height * 0.88; shift++) {
        if (performance.now() - began >= patience) return null;
        const delta = shift * direction;
        let total = 0,
          hits = 0,
          firstCol = -1,
          twoCols = false,
          first = height,
          last = 0;
        for (const { i, row, col } of samples) {
          const from = row + delta;
          if (from < 0 || from >= height) continue;
          total++;
          if (distance(i + delta * stride, i) < 56) {
            hits++;
            if (firstCol === -1) firstCol = col;
            else if (col !== firstCol) twoCols = true;
            first = Math.min(row, first);
            last = Math.max(row, last);
          }
        }
        if (
          hits >= 12 &&
          twoCols &&
          last - first >= height * 0.08 &&
          hits >= total * 0.65
        ) {
          score = Math.max(score, hits);
          if (hits >= samples.length * 0.25) {
            const ratio = hits / total;
            if (
              ratio > bestRatio ||
              (ratio === bestRatio && hits > bestRatioHits)
            ) {
              bestRatio = ratio;
              bestRatioHits = hits;
            }
          }
        }
      }
      return { score, bestRatio, bestRatioHits };
    }
    const forward = best(Math.sign(dy));
    if (!forward) return false;
    const reverse = best(-Math.sign(dy));
    if (!reverse) return false;
    return (
      (forward.score >= samples.length * 0.25 &&
        forward.score > reverse.score * 1.12) ||
      (forward.bestRatio >= 0.92 &&
        forward.bestRatio >= reverse.bestRatio + 0.03) ||
      (forward.bestRatio >= 0.99 &&
        reverse.bestRatio < 0.99 &&
        forward.bestRatioHits >= reverse.bestRatioHits)
    );
  }
  const rowStep = Math.max(1, Math.ceil(height / 100));
  for (let row = rowStart; row < rowEnd; row += rowStep) {
    for (let line = -4; line <= 4; line++) {
      const column = cx + line * gap;
      if (column < 0 || column >= width) continue;
      if (underCursor(column, row)) continue;
      const i = row * stride + column * 4;
      if (distance(i, i) > 105) samples.push({ i, row, col: column });
    }
  }
  if (evaluate(samples)) return true;
  // Pass 2: wide column-major fallback for blank margins and narrow unique
  // strips (e.g. numbered lines with identical prefixes).
  const colStart = Math.floor(width * 0.04);
  const colEnd = Math.ceil(width * 0.96);
  const colStep = Math.max(2, Math.floor(width / 200));
  const wideRowStep = Math.max(1, Math.ceil(height / 120));
  const raw = [];
  for (let column = colStart; column < colEnd; column += colStep) {
    for (let row = rowStart; row < rowEnd; row += wideRowStep) {
      if (underCursor(column, row)) continue;
      const i = row * stride + column * 4;
      if (distance(i, i) > 105) raw.push({ i, row, col: column });
    }
  }
  const wideSamples =
    raw.length > 260
      ? Array.from(
          { length: 260 },
          (_, k) => raw[Math.floor((k * raw.length) / 260)],
        )
      : raw;
  return evaluate(wideSamples);
}
function scrollCheck(nativeImage, decodeFrame = null) {
  function decode(frame) {
    if (typeof decodeFrame === "function") return decodeFrame(frame);
    const image = nativeImage.createFromDataURL(frame);
    if (image.isEmpty()) return null;
    return { ...image.getSize(), bytes: image.toBitmap() };
  }
  return (before, after, at) => scrollMoved(decode(before), decode(after), at);
}
module.exports = { scrollCheck, scrollMoved };
