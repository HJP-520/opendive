const { workerData } = require("node:worker_threads");
const koffi = require("koffi");
const {
  SLOT,
  LLKHF_INJECTED,
  classifyKeyboard,
  classifyMouse,
  classifyRawMouse,
  classifyRawKeyboard,
  isDoubleEscape,
} = require("./win-hooks");

const WH_KEYBOARD_LL = 13;
const WH_MOUSE_LL = 14;
const WM_INPUT = 0x00ff;
const RID_INPUT = 0x10000003;
const RIDEV_INPUTSINK = 0x00000100;
const RAWINPUT_HEADER_SIZE = 24;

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
const DispatchMessageW = u32.func("intptr DispatchMessageW(const void *)");
const DefWindowProcW = u32.func(
  "intptr DefWindowProcW(void *, uint32, uintptr, intptr)",
);
const GetModuleHandleW = k32.func("void *GetModuleHandleW(str16)");
const WndProc = koffi.proto(
  "intptr __stdcall OpenskyRawWndProc(void *, uint32, uintptr, intptr)",
);
const WNDCLASSEXW = koffi.struct("WNDCLASSEXW", {
  cbSize: "uint32",
  style: "uint32",
  lpfnWndProc: "void *",
  cbClsExtra: "int",
  cbWndExtra: "int",
  hInstance: "void *",
  hIcon: "void *",
  hCursor: "void *",
  hbrBackground: "void *",
  lpszMenuName: "str16",
  lpszClassName: "str16",
  hIconSm: "void *",
});
const RegisterClassExW = u32.func(
  "uint16 RegisterClassExW(const WNDCLASSEXW *)",
);
const CreateWindowExW = u32.func(
  "void *CreateWindowExW(uint32, str16, str16, uint32, int, int, int, int, intptr, void *, void *, void *)",
);
const DestroyWindow = u32.func("int DestroyWindow(void *)");
const UnregisterClassW = u32.func("int UnregisterClassW(str16, void *)");
const RAWINPUTDEVICE = koffi.struct("RAWINPUTDEVICE", {
  usUsagePage: "uint16",
  usUsage: "uint16",
  dwFlags: "uint32",
  hwndTarget: "void *",
});
const RegisterRawInputDevices = u32.func(
  "int RegisterRawInputDevices(const void *, uint32, uint32)",
);
const GetRawInputData = u32.func(
  "uint32 GetRawInputData(intptr, uint32, void *, _Inout_ uint32 *, uint32)",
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
let rawActive = false;
let kbdHook = null;
let mouseHook = null;
let mouseCallback = null;
let hwnd = null;
let cls = null;
let hInst = null;
let wndProc = null;

const rawBuf = Buffer.alloc(64);
const rawSize = [64];

const kbdCallback = koffi.register((nCode, wParam, lParam) => {
  try {
    if (nCode >= 0 && lParam) {
      const info = koffi.decode(lParam, KbdStruct);
      if (rawActive) {
        const wp = Number(wParam);
        if (
          (wp === 0x0100 || wp === 0x0104) &&
          info.vkCode === 0x1b &&
          (info.flags & LLKHF_INJECTED) === 0 &&
          (!EVENT_TAG || BigInt(info.dwExtraInfo) !== EVENT_TAG)
        ) {
          Atomics.add(slots, SLOT.userInputSeq, 1);
          Atomics.add(slots, SLOT.escapeSeq, 1);
          const now = performance.now();
          if (isDoubleEscape(lastEscAt, now)) {
            Atomics.add(slots, SLOT.escapeDoubleSeq, 1);
            Atomics.add(slots, SLOT.epochSeq, 1);
            lastEscAt = -Infinity;
            return 1;
          }
          Atomics.add(slots, SLOT.epochSeq, 1);
          lastEscAt = now;
        }
        return CallNextHookEx(null, nCode, wParam, lParam);
      }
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

function setupRawInput(tid) {
  if (process.arch !== "x64" && process.arch !== "arm64") return false;
  try {
    hInst = GetModuleHandleW(null);
    cls = `OpenskyRawInput_${process.pid}_${tid}_${Date.now()}`;
    wndProc = koffi.register((h, m, w, l) => {
      try {
        if (m === WM_INPUT) {
          rawSize[0] = rawBuf.length;
          const bytes = GetRawInputData(
            l,
            RID_INPUT,
            rawBuf,
            rawSize,
            RAWINPUT_HEADER_SIZE,
          );
          if (bytes >= 40 && bytes !== 0xffffffff) {
            const dwType = rawBuf.readUInt32LE(0);
            const hDevice = rawBuf.readBigUInt64LE(8);
            if (dwType === 0 && bytes >= 48) {
              const buttonFlags = rawBuf.readUInt16LE(28);
              const lastX = rawBuf.readInt32LE(36);
              const lastY = rawBuf.readInt32LE(40);
              const extra = rawBuf.readUInt32LE(44);
              const hit = classifyRawMouse(
                { hDevice, buttonFlags, lastX, lastY, extra },
                EVENT_TAG,
              );
              if (hit?.mouseMove) Atomics.add(slots, SLOT.userMoveSeq, 1);
              else if (hit?.userInput) {
                Atomics.add(slots, SLOT.userInputSeq, 1);
                Atomics.add(slots, SLOT.epochSeq, 1);
              }
            } else if (dwType === 1) {
              const flags = rawBuf.readUInt16LE(26);
              const vkey = rawBuf.readUInt16LE(30);
              const message = rawBuf.readUInt32LE(32);
              const extra = rawBuf.readUInt32LE(36);
              const hit = classifyRawKeyboard(
                { hDevice, flags, vkey, message, extra },
                EVENT_TAG,
              );
              if (hit?.userInput) {
                if (kbdHook && hit.escape) {
                  // Escape is already tracked and filtered by the minimal LL hook.
                } else {
                  Atomics.add(slots, SLOT.userInputSeq, 1);
                  if (hit.escape) {
                    Atomics.add(slots, SLOT.escapeSeq, 1);
                    const now = performance.now();
                    if (isDoubleEscape(lastEscAt, now)) {
                      Atomics.add(slots, SLOT.escapeDoubleSeq, 1);
                      Atomics.add(slots, SLOT.epochSeq, 1);
                      lastEscAt = -Infinity;
                    } else {
                      Atomics.add(slots, SLOT.epochSeq, 1);
                      lastEscAt = now;
                    }
                  } else {
                    Atomics.add(slots, SLOT.epochSeq, 1);
                  }
                }
              }
            }
          }
        }
      } catch {}
      return DefWindowProcW(h, m, w, l);
    }, koffi.pointer(WndProc));
    const atom = RegisterClassExW({
      cbSize: koffi.sizeof(WNDCLASSEXW),
      style: 0,
      lpfnWndProc: wndProc,
      cbClsExtra: 0,
      cbWndExtra: 0,
      hInstance: hInst,
      hIcon: null,
      hCursor: null,
      hbrBackground: null,
      lpszMenuName: null,
      lpszClassName: cls,
      hIconSm: null,
    });
    if (!atom) return false;
    hwnd = CreateWindowExW(0, cls, "", 0, 0, 0, 0, 0, -3, null, hInst, null);
    if (!hwnd) return false;
    const ridSize = koffi.sizeof(RAWINPUTDEVICE);
    const devs = Buffer.alloc(ridSize * 2);
    const hwndAddr = BigInt(koffi.address(hwnd));
    // Mouse (1, 2) + Keyboard (1, 6) with RIDEV_INPUTSINK
    devs.writeUInt16LE(1, 0);
    devs.writeUInt16LE(2, 2);
    devs.writeUInt32LE(RIDEV_INPUTSINK, 4);
    devs.writeBigUInt64LE(hwndAddr, 8);
    devs.writeUInt16LE(1, ridSize);
    devs.writeUInt16LE(6, ridSize + 2);
    devs.writeUInt32LE(RIDEV_INPUTSINK, ridSize + 4);
    devs.writeBigUInt64LE(hwndAddr, ridSize + 8);
    return Boolean(RegisterRawInputDevices(devs, 2, ridSize));
  } catch {
    return false;
  }
}

const msgBuf = Buffer.alloc(48);
try {
  PeekMessageW(msgBuf, null, 0, 0, 0);
  const tid = GetCurrentThreadId();
  Atomics.store(slots, SLOT.threadId, tid);
  rawActive = setupRawInput(tid);
  if (rawActive) {
    kbdHook = SetWindowsHookExW(WH_KEYBOARD_LL, kbdCallback, null, 0);
    Atomics.store(slots, SLOT.mode, 1);
    Atomics.store(slots, SLOT.state, 1);
  } else {
    if (hwnd) {
      try {
        DestroyWindow(hwnd);
      } catch {}
      hwnd = null;
    }
    if (cls && hInst) {
      try {
        UnregisterClassW(cls, hInst);
      } catch {}
      cls = null;
    }
    if (wndProc) {
      try {
        koffi.unregister(wndProc);
      } catch {}
      wndProc = null;
    }
    mouseCallback = koffi.register((nCode, wParam, lParam) => {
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
    kbdHook = SetWindowsHookExW(WH_KEYBOARD_LL, kbdCallback, null, 0);
    mouseHook = SetWindowsHookExW(WH_MOUSE_LL, mouseCallback, null, 0);
    if (!kbdHook || !mouseHook) {
      Atomics.store(slots, SLOT.state, -1);
    } else {
      Atomics.store(slots, SLOT.mode, 2);
      Atomics.store(slots, SLOT.state, 1);
    }
  }
  if (Atomics.load(slots, SLOT.state) === 1) {
    for (;;) {
      const r = GetMessageW(msgBuf, null, 0, 0);
      if (r <= 0) {
        if (r === -1) Atomics.store(slots, SLOT.state, -1);
        break;
      }
      if (hwnd) DispatchMessageW(msgBuf);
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
  if (mouseCallback)
    try {
      koffi.unregister(mouseCallback);
    } catch {}
  if (hwnd)
    try {
      DestroyWindow(hwnd);
    } catch {}
  if (cls && hInst)
    try {
      UnregisterClassW(cls, hInst);
    } catch {}
  if (wndProc)
    try {
      koffi.unregister(wndProc);
    } catch {}
  if (Atomics.load(slots, SLOT.state) === 1) {
    Atomics.store(slots, SLOT.state, 2);
  }
}
