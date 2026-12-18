const test = require("node:test");
const assert = require("node:assert/strict");
const {
  SLOT,
  classifyKeyboard,
  classifyMouse,
  isDoubleEscape,
} = require("../app/win-hooks");

test("classifyKeyboard and classifyMouse ignore agent EVENT_TAG and exclude mouse moves from userInput", () => {
  const tag = 0x123456789abcdef0n;

  assert.equal(classifyKeyboard(0x0100, 0x1b, tag, tag), null);
  assert.equal(classifyMouse(0x0201, tag, tag), null);

  assert.deepEqual(classifyKeyboard(0x0100, 0x1b, 0n, tag), {
    userInput: true,
    escape: true,
  });
  assert.deepEqual(classifyKeyboard(0x0104, 0x41, 0n, tag), {
    userInput: true,
    escape: false,
  });
  assert.equal(classifyKeyboard(0x0101, 0x1b, 0n, tag), null);

  assert.deepEqual(classifyMouse(0x0200, 0n, tag), {
    userInput: false,
    mouseMove: true,
  });
  assert.deepEqual(classifyMouse(0x0201, 0n, tag), {
    userInput: true,
    mouseMove: false,
  });
  assert.deepEqual(classifyMouse(0x020a, 0n, tag), {
    userInput: true,
    mouseMove: false,
  });
});

test("isDoubleEscape triggers within 1000ms and exposes fixed slot indices", () => {
  assert.equal(isDoubleEscape(100, 1099), true);
  assert.equal(isDoubleEscape(100, 1101), false);
  assert.equal(isDoubleEscape(-Infinity, 100), false);
  assert.equal(typeof SLOT.userInputSeq, "number");
  assert.equal(typeof SLOT.escapeDoubleSeq, "number");
});

test("31-bit tags are ignored by classifiers while native driver tag fits positive 31 bits", () => {
  const tag31 = 0x4f50534bn;
  assert.equal(classifyKeyboard(0x0100, 0x41, tag31, tag31), null);
  assert.equal(classifyMouse(0x0201, tag31, tag31), null);
  assert.equal(classifyMouse(0x0201, 0n, tag31)?.userInput, true);
  assert.equal(
    classifyMouse(0x0201, 0x100000000n + tag31, tag31)?.userInput,
    true,
  );
  if (process.platform === "win32") {
    const driver = require("../app/native");
    assert.equal(typeof driver.eventTag, "bigint");
    assert.ok(driver.eventTag > 0n && driver.eventTag <= 0x7fffffffn);
  }
});
