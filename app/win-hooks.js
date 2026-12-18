const path = require("node:path");
const { Worker } = require("node:worker_threads");
const { setTimeout: delay } = require("node:timers/promises");

const WM_KEYDOWN = 0x0100;
const WM_SYSKEYDOWN = 0x0104;
const WM_MOUSEMOVE = 0x0200;
const WM_LBUTTONDOWN = 0x0201;
const WM_RBUTTONDOWN = 0x0204;
const WM_MBUTTONDOWN = 0x0207;
const WM_XBUTTONDOWN = 0x020b;
const WM_MOUSEWHEEL = 0x020a;
const WM_MOUSEHWHEEL = 0x020e;
const WM_QUIT = 0x0012;
const VK_ESCAPE = 0x1b;
const RI_KEY_BREAK = 0x01;
const LLKHF_INJECTED = 0x10;
const RAW_MOUSE_INPUT_MASK = 0x0d55;

const SLOT = {
  threadId: 0,
  state: 1,
  escapeSeq: 2,
  escapeDoubleSeq: 3,
  userInputSeq: 4,
  userMoveSeq: 5,
  epochSeq: 6,
  mode: 7,
};

function classifyKeyboard(wParam, vkCode, extra, eventTag = 0n) {
  if (eventTag && BigInt(extra || 0) === BigInt(eventTag)) return null;
  if (wParam !== WM_KEYDOWN && wParam !== WM_SYSKEYDOWN) return null;
  return {
    userInput: true,
    escape: vkCode === VK_ESCAPE,
  };
}

function classifyMouse(wParam, extra, eventTag = 0n) {
  if (eventTag && BigInt(extra || 0) === BigInt(eventTag)) return null;
  if (wParam === WM_MOUSEMOVE) {
    return { userInput: false, mouseMove: true };
  }
  if (
    wParam === WM_LBUTTONDOWN ||
    wParam === WM_RBUTTONDOWN ||
    wParam === WM_MBUTTONDOWN ||
    wParam === WM_XBUTTONDOWN ||
    wParam === WM_MOUSEWHEEL ||
    wParam === WM_MOUSEHWHEEL
  ) {
    return { userInput: true, mouseMove: false };
  }
  return null;
}

function isDoubleEscape(prevMs, nowMs, windowMs = 1000) {
  return (
    Number.isFinite(prevMs) &&
    Number.isFinite(nowMs) &&
    nowMs >= prevMs &&
    nowMs - prevMs <= windowMs
  );
}

function classifyRawMouse(
  { hDevice, buttonFlags = 0, lastX = 0, lastY = 0, extra = 0 } = {},
  eventTag = 0n,
) {
  if (eventTag && BigInt((extra ?? 0) >>> 0) === BigInt(eventTag)) return null;
  if (BigInt(hDevice || 0) === 0n) return null;
  if ((buttonFlags & RAW_MOUSE_INPUT_MASK) !== 0) {
    return { userInput: true, mouseMove: false };
  }
  if (lastX !== 0 || lastY !== 0) {
    return { userInput: false, mouseMove: true };
  }
  return null;
}

function classifyRawKeyboard(
  { hDevice, flags = 0, vkey = 0, message = 0, extra = 0 } = {},
  eventTag = 0n,
) {
  if (eventTag && BigInt((extra ?? 0) >>> 0) === BigInt(eventTag)) return null;
  if (BigInt(hDevice || 0) === 0n) return null;
  if (
    (flags & RI_KEY_BREAK) !== 0 ||
    (message !== WM_KEYDOWN && message !== WM_SYSKEYDOWN)
  ) {
    return null;
  }
  return {
    userInput: true,
    escape: vkey === VK_ESCAPE,
  };
}

let postThreadMessage;
function postQuit(threadId) {
  if (process.platform !== "win32" || threadId <= 0) return;
  try {
    if (!postThreadMessage) {
      const koffi = require("koffi");
      const user32 = koffi.load("user32.dll");
      postThreadMessage = user32.func(
        "int PostThreadMessageW(uint32, uint32, uintptr, intptr)",
      );
    }
    postThreadMessage(threadId, WM_QUIT, 0, 0);
  } catch {}
}

function createHookMonitor({
  enabled = process.platform === "win32",
  eventTag = 0n,
  workerPath = path.join(__dirname, "win-hooks-worker.js"),
  onDoubleEscape,
  onFailed,
} = {}) {
  const sab = new SharedArrayBuffer(64);
  const slots = new Int32Array(sab);
  const eventTagHex = BigInt(eventTag || 0n)
    .toString(16)
    .padStart(16, "0");

  let worker = null;
  let watcher = null;
  let onExit = null;
  let lastEscapeDoubleSeq = 0;
  let reportedFail = false;

  function clearTimers() {
    clearInterval(watcher);
    watcher = null;
    if (onExit) {
      process.off("exit", onExit);
      onExit = null;
    }
  }

  function start() {
    if (!enabled) return;
    if (worker) return;
    reportedFail = false;
    Atomics.store(slots, SLOT.threadId, 0);
    Atomics.store(slots, SLOT.state, 0);
    Atomics.store(slots, SLOT.mode, 0);
    lastEscapeDoubleSeq = Atomics.load(slots, SLOT.escapeDoubleSeq);
    try {
      worker = new Worker(workerPath, {
        workerData: { sab, eventTagHex },
        stdout: false,
        stderr: false,
      });
    } catch {
      Atomics.store(slots, SLOT.state, -1);
      reportedFail = true;
      onFailed?.();
      return;
    }
    const current = worker;
    current.unref?.();
    onExit = () => {
      const tid = Atomics.load(slots, SLOT.threadId) >>> 0;
      if (tid > 0) postQuit(tid);
    };
    process.once("exit", onExit);
    current.on("error", () => {
      if (worker !== current) return;
      Atomics.store(slots, SLOT.state, -1);
      worker = null;
      clearTimers();
      if (!reportedFail) {
        reportedFail = true;
        onFailed?.();
      }
    });
    current.on("exit", (code) => {
      if (worker !== current) return;
      worker = null;
      clearTimers();
      if (code !== 0 || Atomics.load(slots, SLOT.state) === -1) {
        Atomics.store(slots, SLOT.state, -1);
        if (!reportedFail) {
          reportedFail = true;
          onFailed?.();
        }
      }
    });
    watcher = setInterval(() => {
      const seq = Atomics.load(slots, SLOT.escapeDoubleSeq);
      if (seq !== lastEscapeDoubleSeq) {
        lastEscapeDoubleSeq = seq;
        onDoubleEscape?.();
      }
      if (Atomics.load(slots, SLOT.state) === -1 && !reportedFail) {
        reportedFail = true;
        onFailed?.();
      }
    }, 40);
    watcher.unref?.();
  }

  function snapshot() {
    return {
      userInputSeq: Atomics.load(slots, SLOT.userInputSeq),
      escapeDoubleSeq: Atomics.load(slots, SLOT.escapeDoubleSeq),
      epochSeq: Atomics.load(slots, SLOT.epochSeq),
    };
  }

  function epochSeq() {
    return Atomics.load(slots, SLOT.epochSeq);
  }

  function bumpEpoch() {
    return Atomics.add(slots, SLOT.epochSeq, 1) + 1;
  }

  function epochMatches(snap) {
    return (
      !snap ||
      snap.epochSeq === undefined ||
      Atomics.load(slots, SLOT.epochSeq) === snap.epochSeq
    );
  }

  function userInputSince(snap) {
    return Boolean(
      snap && Atomics.load(slots, SLOT.userInputSeq) !== snap.userInputSeq,
    );
  }

  function failed() {
    return enabled && Atomics.load(slots, SLOT.state) === -1;
  }

  function ready() {
    return enabled && Atomics.load(slots, SLOT.state) === 1;
  }

  function mode() {
    return enabled ? Atomics.load(slots, SLOT.mode) : 0;
  }

  async function waitReady(timeoutMs = 1000) {
    if (!enabled) return true;
    const initial = Atomics.load(slots, SLOT.state);
    if (initial === 1) return true;
    if (initial === -1 || !worker) return false;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (Date.now() < deadline) {
      await delay(10);
      const state = Atomics.load(slots, SLOT.state);
      if (state === 1) return true;
      if (state === -1 || !worker) return false;
    }
    return Atomics.load(slots, SLOT.state) === 1;
  }

  function stop() {
    clearTimers();
    const current = worker;
    worker = null;
    if (!current) return;
    const tid = Atomics.load(slots, SLOT.threadId) >>> 0;
    if (tid > 0) postQuit(tid);
    const timer = setTimeout(() => {
      try {
        current.terminate();
      } catch {}
    }, 250);
    timer.unref?.();
    current.once("exit", () => clearTimeout(timer));
  }

  return {
    start,
    stop,
    ready,
    mode,
    waitReady,
    snapshot,
    userInputSince,
    failed,
    epochSeq,
    bumpEpoch,
    epochMatches,
  };
}

module.exports = {
  SLOT,
  LLKHF_INJECTED,
  RAW_MOUSE_INPUT_MASK,
  classifyKeyboard,
  classifyMouse,
  classifyRawMouse,
  classifyRawKeyboard,
  isDoubleEscape,
  createHookMonitor,
};
