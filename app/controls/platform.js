const { Worker } = require("node:worker_threads");

function macAdapter() {
  let worker;
  function close() {
    const old = worker;
    if (!old) return;
    worker = null;
    old.postMessage({ method: "close" });
    const timeout = setTimeout(() => old.terminate(), 500);
    timeout.unref();
    old.once("exit", () => clearTimeout(timeout));
  }
  function invoke(method, { signal, check, ...target }) {
    if (signal.aborted || (!worker && !["snapshot", "focus"].includes(method)))
      return null;
    if (!worker) {
      worker = new Worker(require.resolve("./worker"), {
        env: {},
        stdout: true,
        stderr: true,
      });
      const created = worker;
      const reset = () => {
        if (created === worker) worker = null;
      };
      worker.on("error", reset).once("exit", reset);
    }
    const current = worker;
    const aborted = new Int32Array(new SharedArrayBuffer(4));
    return new Promise((resolve) => {
      const finish = (value) => {
        current.off("message", finish).off("error", abort).off("exit", abort);
        signal.removeEventListener("abort", abort);
        resolve(value);
      };
      const abort = () => {
        Atomics.store(aborted, 0, 1);
        if (current === worker) close();
        finish(null);
      };
      signal.addEventListener("abort", abort, { once: true });
      current.once("message", finish).once("error", abort).once("exit", abort);
      current.postMessage({ method, target, aborted });
    });
  }
  return {
    close,
    snapshot: (options) => invoke("snapshot", options),
    matches: (options) => invoke("matches", options),
    press: (options) => invoke("press", options),
    focus: (options) => invoke("focus", options),
  };
}

// Exactly one operation can access the active snapshot. A timeout invalidates
// subsequent targeting. Never replay input if the outcome is uncertain.
class Access {
  // `keys` is a second line for asking where keys go. Looking at the buttons
  // can take a while, and neither question may cancel the other.
  constructor(adapter, limit, keys, namedLimit) {
    this.namedLimit = namedLimit;
    this.adapter = adapter;
    this.limit = limit;
    this.keys = keys;
    this.focusVersion = 0;
  }
  close(options) {
    this.focusVersion++;
    this.pending?.abort();
    this.adapter?.close?.(options);
    this.keys?.close?.(options);
  }
  can(method) {
    return typeof this.adapter?.[method] === "function";
  }
  // The window and the control that would get a key now, and where they are.
  // Null when the system can't say. One question at a time, oldest first.
  focus() {
    // A queued request has no AbortController until it starts. Closing this
    // turn must also invalidate reads still waiting behind another request.
    const version = this.focusVersion;
    if (!this.keys) {
      return this.can("focus") && version === this.focusVersion
        ? this.run("focus")
        : null;
    }
    return (this.asked = Promise.resolve(this.asked).then(() =>
      version === this.focusVersion ? this.keys.run("focus") : null,
    ));
  }
  // Only a cold Windows reader needs time to start. In that case, return
  // a promise so an input can wait without delaying ordinary picture reads.
  warm(signal) {
    return this.keys?.adapter?.warm?.(signal) ?? this.adapter?.warm?.(signal);
  }
  // Capture screen pixels via the native Windows helper without aborting an
  // in-flight UIA lookup (windows.js serializes requests on its workerQueue).
  async capture(options = {}) {
    if (!this.can("capture")) return null;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      options.timeoutMs ?? 2500,
    );
    try {
      const result = await this.adapter.capture({
        ...options,
        signal: controller.signal,
      });
      return controller.signal.aborted ? null : result;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  async ocr(options = {}) {
    if (!this.can("ocr")) return [];
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      options.timeoutMs ?? 3000,
    );
    try {
      const result = await this.adapter.ocr({
        ...options,
        signal: controller.signal,
      });
      return controller.signal.aborted || !Array.isArray(result) ? [] : result;
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }
  async run(method, target = {}) {
    if (
      !this.adapter ||
      !this.can(method) ||
      (this.pending &&
        method !== "snapshot" &&
        method !== "probe" &&
        method !== "focus" &&
        method !== "ime")
    )
      return null;
    this.pending?.abort();
    const controller = (this.pending = new AbortController());
    const { signal } = controller;
    const walk = method === "snapshot" && target.named === true && !target.at;
    const limitMs =
      method === "ime"
        ? 250
        : ((walk ? this.namedLimit : undefined) ??
          this.limit ??
          (method === "snapshot" ? 310 : 520));
    const timer = setTimeout(() => controller.abort(), limitMs);
    try {
      const result = await this.adapter[method]({ ...target, signal });
      return signal.aborted ? null : result;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      if (this.pending === controller) this.pending = null;
    }
  }
}

function platformAccess() {
  switch (process.platform) {
    case "darwin":
      return new Access(macAdapter(), undefined, new Access(macAdapter(), 600));
    case "win32":
      // One initial compiler startup plus a complete read-only UIA walk.
      // Presses, point probes and keyboard checks keep the shorter limit.
      return new Access(require("./windows"), 2000, undefined, 4800);
    case "linux":
      return new Access(
        require("./linux"),
        900,
        new Access(require("./linux"), 900),
      );
    default:
      return new Access(null);
  }
}
module.exports = { Access, platformAccess };
