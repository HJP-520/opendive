// Look for white UI text on a colored surface. Runs in an isolated worker that
// stays alive between requests. Never download the engine or model.
const { parentPort } = require("node:worker_threads");
const { spawn } = require("node:child_process");
const { existsSync, readFileSync } = require("node:fs");
const { dirname, join, resolve } = require("node:path");
const { gunzipSync } = require("node:zlib");

function mask({ data, width: w, height: h }) {
  // A summed-area table gives a constant-time local contrast check per pixel.
  const stride = w + 1;
  const sum = new Uint32Array(stride * (h + 1));
  const gray = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      const i = y * w + x,
        k = i * 4;
      // Electron's native image bitmap uses BGRA on little-endian desktops.
      gray[i] = (data[k] + data[k + 1] * 6 + data[k + 2] * 3) / 10;
      row += gray[i];
      sum[(y + 1) * stride + x + 1] = sum[y * stride + x + 1] + row;
    }
  }
  const radius = 16;
  for (let y = 0; y < h; y++) {
    const top = Math.max(0, y - radius),
      bottom = Math.min(y + radius, h);
    const a = top * stride,
      b = bottom * stride;
    for (let x = 0; x < w; x++) {
      const left = Math.max(0, x - radius),
        right = Math.min(x + radius, w);
      const mean =
        (sum[b + right] - sum[b + left] - sum[a + right] + sum[a + left]) /
        ((right - left) * (bottom - top));
      const i = y * w + x;
      const ink = gray[i] > 194 && gray[i] > mean + 33 && mean < 165;
      data.fill(ink ? 0 : 255, i * 4, i * 4 + 3);
    }
  }
}

let engine;
let loading;

function resolveHelperExe() {
  if (process.platform !== "win32") return null;
  const candidates = [];
  if (process.resourcesPath) {
    candidates.push(join(process.resourcesPath, "helper", "OpenskyHelper.exe"));
  }
  candidates.push(
    resolve(__dirname, "..", "..", "helper", "OpenskyHelper.exe"),
    resolve(
      __dirname,
      "..",
      "vendor",
      "helper",
      "win-" + process.arch,
      "OpenskyHelper.exe",
    ),
  );
  return candidates.find((file) => existsSync(file)) || null;
}

function createWinRtEngine(helperPath) {
  const sysRoot = process.env.SystemRoot || "C:\\Windows";
  const child = spawn(helperPath, [], {
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
    cwd: dirname(helperPath),
    env: {
      SystemRoot: sysRoot,
      WINDIR: sysRoot,
    },
  });
  let buffer = "";
  let pending = null;
  let currentImage = null;
  let closed = false;
  const fail = () => {
    closed = true;
    const wait = pending;
    pending = null;
    wait?.resolve([]);
  };
  child.once("error", fail);
  child.once("close", fail);
  child.stdin.once("error", fail);
  child.stdout.once("error", fail);
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    buffer += chunk;
    if (buffer.length > 2 * 1024 * 1024) {
      buffer = "";
      return fail();
    }
    const nl = buffer.indexOf("\n");
    if (nl === -1) return;
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    const wait = pending;
    pending = null;
    try {
      const parsed = JSON.parse(line);
      wait?.resolve(Array.isArray(parsed) ? parsed : []);
    } catch {
      wait?.resolve([]);
    }
  });
  return {
    loadImage(img) {
      currentImage = img;
    },
    async getTextBoxes() {
      if (closed || !currentImage || !currentImage.data) return [];
      const bgra = Buffer.from(
        currentImage.data.buffer,
        currentImage.data.byteOffset,
        currentImage.data.byteLength,
      ).toString("base64");
      return new Promise((resolve) => {
        pending = { resolve };
        try {
          child.stdin.write(
            JSON.stringify({
              ocr: true,
              width: currentImage.width,
              height: currentImage.height,
              bgra,
            }) + "\n",
          );
        } catch {
          fail();
        }
      });
    },
    clearImage() {
      currentImage = null;
    },
    destroy() {
      closed = true;
      try {
        child.stdin.end();
      } catch {}
      try {
        if (child.exitCode === null) child.kill();
      } catch {}
    },
  };
}

async function createEngine() {
  const helper = resolveHelperExe();
  if (helper) return createWinRtEngine(helper);
  try {
    const { createOCREngine, supportsFastBuild } =
      await import("tesseract-wasm");
    const wasm = supportsFastBuild()
      ? "tesseract-core.wasm"
      : "tesseract-core-fallback.wasm";
    const instance = await createOCREngine({
      wasmBinary: readFileSync(
        join(dirname(require.resolve("tesseract-wasm")), wasm),
      ),
    });
    try {
      instance.loadModel(
        gunzipSync(
          readFileSync(
            require.resolve("@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz"),
          ),
        ),
      );
      instance.setVariable("tessedit_pageseg_mode", "11");
      return instance;
    } catch (error) {
      instance.destroy();
      throw error;
    }
  } catch {
    return {
      loadImage() {},
      getTextBoxes: () => [],
      clearImage() {},
      destroy() {},
    };
  }
}

function getEngine(create = createEngine) {
  if (engine) return Promise.resolve(engine);
  if (!loading) {
    loading = create().then(
      (instance) => {
        engine = instance;
        loading = null;
        return instance;
      },
      (error) => {
        loading = null;
        throw error;
      },
    );
  }
  return loading;
}

function resetEngine() {
  const instance = engine;
  engine = null;
  try {
    instance?.destroy();
  } catch {}
}

// Run one OCR job against a reused engine. The loaded model survives across
// jobs; the image and its OCR results are released as soon as the boxes have
// been read. The engine getter is injectable so tests can use a fake engine.
async function run(job, get = getEngine) {
  let instance;
  try {
    instance = await get();
  } catch {
    return [];
  }
  let words = [];
  try {
    mask(job);
    instance.loadImage({
      data: job.data,
      width: job.width,
      height: job.height,
    });
    words = await instance.getTextBoxes("word");
  } catch {
    resetEngine();
    words = [];
  } finally {
    try {
      instance.clearImage?.();
    } catch {}
  }
  return words;
}

async function handle(job) {
  const words = await run(job).catch(() => []);
  parentPort.postMessage({ id: job.id, words });
}

let queue = Promise.resolve();
parentPort?.on("message", (job) => {
  queue = queue.then(() => handle(job)).catch(() => {});
});

module.exports = { run, handle, getEngine, resetEngine };
