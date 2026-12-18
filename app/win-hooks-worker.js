const { workerData } = require("node:worker_threads");
const koffi = require("koffi");
const {
  SLOT,
  classifyKeyboard,
  classifyMouse,
  isDoubleEscape,
} = require("./win-hooks");

const WH_KEYBOARD_LL = 13;
const WH_MOUSE_LL = 14;

const { sab, eventTagHex } = workerData;
const slots = new Int32Array(sab);
const EVENT_TAG = BigInt("0x" + (eventTagHex || "0"));

const k32 = koffi.load("kernel32.dll");
const u32 = koffi.load("user32.dll");

const GetCurrentThreadId = k32.func("uint32 GetCurrentThreadId()");
const HookProc = koffi.proto(
  "intptr __stdcall HookProc(int nCode, uintptr wParam, void *lParam)",
);
const SetWindowsHookExW = u32.func("SetWindowsHookExW", "void *", [
  "int",
  koffi.pointer(HookProc),
  "void *",
  "uint32",
]);
const UnhookWindowsHookEx = u32.func("int UnhookWindowsHookEx(void *)");
const CallNextHookEx = u32.func(
  "intptr CallNextHookEx(void *, int, uintptr, void *)",
);
const GetMessageW = u32.func("int GetMessageW(void *, void *, uint32, uint32)");
const PeekMessageW = u32.func(
  "int PeekMessageW(void *, void *, uint32, uint32, uint32)",
);

const KbdStruct = koffi.struct("KBDLLHOOKSTRUCT", {
  vkCode: "uint32",
  scanCode: "uint32",
  flags: "uint32",
  time: "uint32",
  dwExtraInfo: "uint64",
});
const MouseStruct = koffi.struct("MSLLHOOKSTRUCT", {
  x: "int32",
  y: "int32",
  mouseData: "uint32",
  flags: "uint32",
  time: "uint32",
  dwExtraInfo: "uint64",
});

let lastEscAt = -Infinity;

const kbdCallback = koffi.register((nCode, wParam, lParam) => {
  try {
    if (nCode >= 0 && lParam) {
      const info = koffi.decode(lParam, KbdStruct);
      const hit = classifyKeyboard(
        Number(wParam),
        info.vkCode,
        BigInt(info.dwExtraInfo),
        EVENT_TAG,
      );
      if (hit?.userInput) {
        Atomics.add(slots, SLOT.userInputSeq, 1);
        Atomics.add(slots, SLOT.epochSeq, 1);
      }
      if (hit?.escape) {
        Atomics.add(slots, SLOT.escapeSeq, 1);
        const now = performance.now();
        if (isDoubleEscape(lastEscAt, now)) {
          Atomics.add(slots, SLOT.escapeDoubleSeq, 1);
          Atomics.add(slots, SLOT.epochSeq, 1);
          lastEscAt = -Infinity;
        } else {
          lastEscAt = now;
        }
      }
    }
  } catch {}
  return CallNextHookEx(null, nCode, wParam, lParam);
}, koffi.pointer(HookProc));

const mouseCallback = koffi.register((nCode, wParam, lParam) => {
  try {
    if (nCode >= 0 && lParam) {
      const info = koffi.decode(lParam, MouseStruct);
      const hit = classifyMouse(
        Number(wParam),
        BigInt(info.dwExtraInfo),
        EVENT_TAG,
      );
      if (hit?.mouseMove) Atomics.add(slots, SLOT.userMoveSeq, 1);
      else if (hit?.userInput) {
        Atomics.add(slots, SLOT.userInputSeq, 1);
        Atomics.add(slots, SLOT.epochSeq, 1);
      }
    }
  } catch {}
  return CallNextHookEx(null, nCode, wParam, lParam);
}, koffi.pointer(HookProc));

let kbdHook = null;
let mouseHook = null;
const msgBuf = Buffer.alloc(48);
try {
  PeekMessageW(msgBuf, null, 0, 0, 0);
  Atomics.store(slots, SLOT.threadId, GetCurrentThreadId());
  kbdHook = SetWindowsHookExW(WH_KEYBOARD_LL, kbdCallback, null, 0);
  mouseHook = SetWindowsHookExW(WH_MOUSE_LL, mouseCallback, null, 0);
  if (!kbdHook || !mouseHook) {
    Atomics.store(slots, SLOT.state, -1);
  } else {
    Atomics.store(slots, SLOT.state, 1);
    for (;;) {
      const r = GetMessageW(msgBuf, null, 0, 0);
      if (r <= 0) {
        if (r === -1) Atomics.store(slots, SLOT.state, -1);
        break;
      }
    }
  }
} catch {
  Atomics.store(slots, SLOT.state, -1);
} finally {
  if (kbdHook)
    try {
      UnhookWindowsHookEx(kbdHook);
    } catch {}
  if (mouseHook)
    try {
      UnhookWindowsHookEx(mouseHook);
    } catch {}
  try {
    koffi.unregister(kbdCallback);
  } catch {}
  try {
    koffi.unregister(mouseCallback);
  } catch {}
  if (Atomics.load(slots, SLOT.state) === 1) {
    Atomics.store(slots, SLOT.state, 2);
  }
}
