// The voice shape: a symmetrical sonar pulse envelope driven by live mic level.
const hash = (n) => {
  const s = Math.sin(n * 127.1) * 43758.5453;
  return s - Math.floor(s);
};
const noise = (x) => {
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3 - 2 * f);
  return hash(i) * (1 - u) + hash(i + 1) * u;
};
function ridge(x, seed) {
  let value = 0;
  let size = 0.56;
  let rate = 1;
  for (let octave = 0; octave < 6; octave++) {
    value +=
      size * (1 - Math.abs(2 * noise(x * rate + seed + octave * 17) - 1));
    size *= 0.46;
    rate *= 2.07;
  }
  return value;
}
const WAVE_LAYERS = [
  ["--color-ice", 0.38, 1.55, 1.0],
  ["--color-text", 0.95, 1.0, 0.62],
];
function drawWave(canvas, level, time, cache) {
  const ratio = Math.min(2, devicePixelRatio) || 1;
  const { clientWidth: width, clientHeight: height } = canvas;
  if (!width) return;
  if (canvas.width !== Math.round(width * ratio)) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }
  const context = (cache && cache.ctx) || canvas.getContext("2d");
  if (cache) cache.ctx = context;
  if (!cache || !cache.colors) {
    const style = getComputedStyle(canvas);
    const colors = WAVE_LAYERS.map(([name]) => style.getPropertyValue(name));
    if (cache) cache.colors = colors;
    else cache = { colors };
  }
  if (!cache.edge || cache.edgeWidth !== width) {
    const count = Math.floor(width / 2) + 1;
    const edge = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const u = Math.sin((Math.PI * (i * 2)) / width);
      edge[i] = u * u;
    }
    cache.edge = edge;
    cache.edgeWidth = width;
  }
  const edgeArr = cache.edge;
  const colors = cache.colors;
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);

  const mid = height / 2;
  const halfAmp = (2.5 + level * 11) * (height / 26);

  // Subtle sonar center baseline.
  context.globalAlpha = 0.25;
  context.strokeStyle = colors[0];
  context.lineWidth = 1;
  context.beginPath();
  context.moveTo(0, mid);
  context.lineTo(width, mid);
  context.stroke();

  // Symmetrical dual-envelope sonar pulse.
  for (let l = 0; l < WAVE_LAYERS.length; l++) {
    const [, alpha, pace, stretch] = WAVE_LAYERS[l];
    const pts = [];
    for (let i = 0, x = 0; x <= width; i++, x += 2) {
      const n =
        0.55 +
        0.45 *
          Math.sin(
            (x / width) * 14 + (time / (260 * pace)) * (l === 0 ? 1 : -1.2),
          );
      const r = ridge((x / width) * 4.2 + time / (850 * pace), 5 + pace * 9);
      const offset = Math.max(
        0.8,
        edgeArr[i] * (1.2 + r * halfAmp * 1.4) * n * stretch,
      );
      pts.push([x, offset]);
    }
    context.beginPath();
    context.moveTo(pts[0][0], mid - pts[0][1]);
    for (let i = 1; i < pts.length; i++)
      context.lineTo(pts[i][0], mid - pts[i][1]);
    for (let i = pts.length - 1; i >= 0; i--)
      context.lineTo(pts[i][0], mid + pts[i][1]);
    context.closePath();
    context.globalAlpha = alpha;
    context.fillStyle = colors[l];
    context.fill();
  }
  context.globalAlpha = 1;
}
// Draws only while the canvas is on screen. Levels arrive with the audio.
class Wave {
  constructor(canvas) {
    this.canvas = canvas;
    this.level = this.target = 0;
    this.still = matchMedia("(prefers-reduced-motion: reduce)");
    this.cache = { ctx: null, colors: null, edge: null, edgeWidth: 0 };
    this.drawn = false;
  }
  set(level) {
    this.target = Math.max(0, Math.min(1, level));
  }
  start() {
    if (this.frame) return;
    this.cache.colors = null;
    this.drawn = false;
    const step = (time) => {
      if (typeof document !== "undefined" && document.hidden) {
        this.frame = requestAnimationFrame(step);
        return;
      }
      this.level += (this.target - this.level) * 0.22;
      if (
        !this.still.matches ||
        !this.drawn ||
        Math.abs(this.target - this.level) >= 0.002
      ) {
        drawWave(
          this.canvas,
          this.level,
          this.still.matches ? 0 : time,
          this.cache,
        );
        this.drawn = true;
      }
      this.frame = requestAnimationFrame(step);
    };
    this.frame = requestAnimationFrame(step);
  }
  stop() {
    cancelAnimationFrame(this.frame);
    this.frame = null;
    this.level = this.target = 0;
    this.drawn = false;
  }
}
// Speech sits between about -50 and -15 dB. Map that range to the pulse.
function loudness(bytes) {
  const samples = new Int16Array(bytes.buffer ?? bytes);
  let power = 0;
  for (const sample of samples) power += sample * sample;
  const db = 10 * Math.log10(power / samples.length / 2 ** 30 + 1e-9);
  return Math.max(0, Math.min(1, (db + 52) / 36));
}
if (typeof module !== "undefined") module.exports = { loudness, ridge };
