const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const OPEN_ALWAYS = 4;
const FILE_ATTRIBUTE_NORMAL = 0x80;
const ERROR_SHARING_VIOLATION = 32;
const INVALID_64 = 0xffffffffffffffffn;
const INVALID_32 = 0xffffffffn;

let winKernel;
function kernel() {
  if (winKernel) return winKernel;
  const koffi = require("koffi");
  const lib = koffi.load("kernel32.dll");
  winKernel = {
    koffi,
    CreateFileW: lib.func(
      "void *CreateFileW(str16, uint32, uint32, void *, uint32, uint32, void *)",
    ),
    CloseHandle: lib.func("int CloseHandle(void *)"),
    GetLastError: lib.func("uint32 GetLastError()"),
  };
  return winKernel;
}

function defaultLockPath() {
  return path.join(os.homedir(), ".opensky", "acting.lock");
}

function busyError() {
  return Error(
    "Paused · Another OpenDive instance is acting on this computer.",
  );
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function acquireWindowsLock(lockPath) {
  const { koffi, CreateFileW, CloseHandle, GetLastError } = kernel();
  const handle = CreateFileW(
    lockPath,
    (GENERIC_READ | GENERIC_WRITE) >>> 0,
    0,
    null,
    OPEN_ALWAYS,
    FILE_ATTRIBUTE_NORMAL,
    null,
  );
  const addr = handle ? koffi.address(handle) : INVALID_64;
  if (!handle || addr === INVALID_64 || addr === INVALID_32) {
    if (GetLastError() === ERROR_SHARING_VIOLATION) throw busyError();
    throw Error("Paused · Cannot acquire acting lock.");
  }
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      try {
        CloseHandle(handle);
      } catch {}
      try {
        fs.rmSync(lockPath, { force: true });
      } catch {}
    },
  };
}

function acquirePosixLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeSync(fd, `${process.pid}\n`);
      let released = false;
      return {
        release() {
          if (released) return;
          released = true;
          try {
            fs.closeSync(fd);
          } catch {}
          try {
            const owner = Number(fs.readFileSync(lockPath, "utf8").trim());
            if (owner === process.pid) fs.unlinkSync(lockPath);
          } catch {}
        },
      };
    } catch (err) {
      if (err?.code !== "EEXIST")
        throw Error("Paused · Cannot acquire acting lock.");
      let owner = NaN;
      try {
        owner = Number(fs.readFileSync(lockPath, "utf8").trim());
      } catch {}
      if (isPidAlive(owner)) throw busyError();
      try {
        fs.unlinkSync(lockPath);
      } catch {}
    }
  }
  throw busyError();
}

function acquireActingLock(
  lockPath = defaultLockPath(),
  { platform = process.platform } = {},
) {
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  } catch {
    throw Error("Paused · Cannot acquire acting lock.");
  }
  if (platform === "win32") return acquireWindowsLock(lockPath);
  return acquirePosixLock(lockPath);
}

module.exports = { acquireActingLock, defaultLockPath };
