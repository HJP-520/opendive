// The depth field in OpenDive setup. One number (0 → 1) transitions from
// the deep abyssal trench with sonar contours to sunlit turquoise surface water.
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const css = (c, a = 1) => `rgba(${c.map(Math.round)},${a})`;
const smooth = (from, to, x) => {
  const t = Math.max(0, Math.min(1, (x - from) / (to - from)));
  return t * t * (3 - 2 * t);
};
// Depth gradient stops: top, middle, horizon glow, and bathymetric contour ink.
const palette = [
  ["#030a0d", "#08242b", "#13585d", "#061418"],
  ["#072d36", "#0f6e6e", "#47c4b4", "#08242b"],
  ["#0c7c72", "#38c6b4", "#d6f5ee", "#104c52"],
].map((row) => row.map(hex));

const contours = [
  [270, 34, 0.014, 0.9, 1.0],
  [325, 30, 0.011, 2.2, 0.85],
  [382, 26, 0.013, 3.7, 0.72],
  [444, 22, 0.009, 5.1, 0.62],
  [512, 18, 0.012, 0.4, 0.52],
].map(([y, amp, freq, phase, speed]) => ({ y, amp, freq, phase, speed }));

class Sky {
  constructor(canvas) {
    this.canvas = canvas;
    this.height = this.target = 0;
    this.still = matchMedia("(prefers-reduced-motion: reduce)");
    this.last = 0;
    this.bubbles = Array.from({ length: 42 }, (_, i) => ({
      x: hash(i * 11 + 3) * 720,
      y: hash(i * 19 + 7) * 596,
      r: 0.9 + hash(i * 23 + 13) * 2.4,
      speed: 8 + hash(i * 29 + 5) * 18,
      drift: hash(i * 31 + 17) * Math.PI * 2,
      alpha: 0.14 + hash(i * 37 + 1) * 0.34,
    }));
    document.addEventListener("visibilitychange", () => this.run());
  }
  climb(to) {
    this.from = this.height;
    this.target = to;
    this.began = performance.now();
    this.run();
  }
  run() {
    if (this.frame || document.hidden) return;
    const step = (time) => {
      this.frame = null;
      if (document.hidden) return;
      if (time - this.last > 30) {
        this.last = time;
        const t = this.still.matches
          ? 1
          : Math.min(1, (time - (this.began ?? 0)) / 1400);
        const ease = 1 - (1 - t) ** 3;
        this.height =
          (this.from ?? 0) + (this.target - (this.from ?? 0)) * ease;
        this.draw(this.still.matches ? 52000 : time);
        if (this.still.matches) return;
      }
      this.frame = requestAnimationFrame(step);
    };
    this.frame = requestAnimationFrame(step);
  }
  draw(time) {
    const { canvas, height: up } = this;
    const ratio = Math.min(2, devicePixelRatio) || 1;
    const width = Math.round(720 * ratio);
    if (canvas.width !== width) {
      canvas.width = width;
      canvas.height = Math.round(596 * ratio);
    }
    const c = canvas.getContext("2d");
    const half = up < 0.5 ? 0 : 1;
    const t = (up - half * 0.5) / 0.5;
    const [top, middle, horizon, ink] = palette[half].map((color, i) =>
      mix(color, palette[half + 1][i], t),
    );
    c.setTransform(ratio, 0, 0, ratio, 0, 0);

    let g = c.createLinearGradient(0, 0, 0, 596);
    g.addColorStop(0, css(top));
    g.addColorStop(0.55, css(middle));
    g.addColorStop(1, css(horizon));
    c.fillStyle = g;
    c.fillRect(0, 0, 720, 596);

    // Subtle sonar range arcs centered near the top-right telemetry anchor.
    const arcX = 560;
    const arcY = 230 - up * 50;
    const pulse = (time / 1000) % 4;
    c.save();
    for (let ring = 0; ring < 4; ring++) {
      const r = 90 + ring * 108 + pulse * 18;
      const alpha = Math.max(0, 0.14 - ring * 0.025) * (1 - up * 0.35);
      c.beginPath();
      c.arc(arcX, arcY, r, 0, Math.PI * 2);
      c.strokeStyle = css(mix(horizon, [62, 240, 199], 0.55), alpha);
      c.lineWidth = 1;
      c.stroke();
    }
    c.restore();

    // Soft caustic/lightwell glow from the surface above.
    const glowY = 120 - up * 60;
    g = c.createRadialGradient(480, glowY, 0, 480, glowY, 440);
    g.addColorStop(
      0,
      css(mix(horizon, [214, 245, 238], 0.55), 0.32 + up * 0.16),
    );
    g.addColorStop(1, css(horizon, 0));
    c.fillStyle = g;
    c.fillRect(0, 0, 720, 596);

    // Faint bathymetric grid lines for instrument depth feel.
    c.save();
    c.strokeStyle = css([62, 240, 199], 0.045 * (1 - up * 0.4));
    c.lineWidth = 1;
    for (let y = 72; y < 560; y += 72) {
      c.beginPath();
      c.moveTo(0, y);
      c.lineTo(720, y);
      c.stroke();
    }
    c.restore();

    // Smooth sonar contour layers (replaces jagged mountain ridges).
    const sec = time / 1000;
    const fall = smooth(0.7, 1, up);
    for (const [depth, layer] of contours.entries()) {
      const baseY = layer.y + up * 24 * depth + fall * (110 + depth * 68);
      const fillCol = mix(
        mix(middle, horizon, 0.22),
        ink,
        [0.24, 0.44, 0.62, 0.8, 0.94][depth],
      );
      c.beginPath();
      c.moveTo(0, 596);
      for (let x = 0; x <= 720; x += 6) {
        const wave =
          Math.sin(x * layer.freq + layer.phase + sec * 0.22 * layer.speed) *
            layer.amp +
          Math.cos(x * layer.freq * 0.45 - sec * 0.14 * layer.speed) *
            (layer.amp * 0.45);
        c.lineTo(x, baseY + wave);
      }
      c.lineTo(720, 596);
      c.closePath();
      c.fillStyle = css(fillCol, 0.72 + depth * 0.05);
      c.fill();
      c.strokeStyle = css(
        mix(fillCol, [62, 240, 199], 0.45),
        0.24 - depth * 0.03,
      );
      c.lineWidth = 1.1;
      c.stroke();
    }

    // Drifting bioluminescent depth particles / micro-bubbles.
    for (const b of this.bubbles) {
      const y = (((b.y - sec * b.speed) % 596) + 596) % 596;
      const x = b.x + Math.sin(sec * 0.7 + b.drift) * 9;
      c.beginPath();
      c.arc(x, y, b.r, 0, Math.PI * 2);
      c.fillStyle = css([178, 247, 232], b.alpha * (1 - up * 0.3));
      c.fill();
    }

    const cover = smooth(0.68, 0.98, up);
    if (cover <= 0) return;
    g = c.createLinearGradient(0, 380, 0, 596);
    g.addColorStop(0, "rgba(228,247,242,0)");
    g.addColorStop(1, `rgba(228,247,242,${0.94 * cover})`);
    c.fillStyle = g;
    c.fillRect(0, 380, 720, 216);
  }
}
