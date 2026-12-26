const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { acquireActingLock } = require("../app/acting-lock");

test("acquireActingLock enforces mutual exclusion and recovers after release", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-acting-lock-"));
  const lockPath = path.join(dir, "acting.lock");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const first = acquireActingLock(lockPath);
  t.after(() => first.release());

  assert.throws(() => acquireActingLock(lockPath), /Another OpenDive instance/);

  first.release();
  first.release();

  const second = acquireActingLock(lockPath);
  second.release();
});
