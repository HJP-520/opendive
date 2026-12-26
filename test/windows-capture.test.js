const test = require("node:test");
const assert = require("node:assert/strict");
const {
  capturesOff,
  consent,
  localMachine,
  currentUser,
} = require("../app/windows-capture");

test("capturesOff allows capture when nothing is denied", () => {
  assert.equal(
    capturesOff(() => undefined),
    false,
  );
  assert.equal(
    capturesOff(() => "Allow"),
    false,
  );
});

test("capturesOff respects policy and consent store denials", () => {
  assert.equal(
    capturesOff((root, key, name) =>
      root === localMachine &&
      name === "LetAppsAccessGraphicsCaptureProgrammatic"
        ? 2
        : undefined,
    ),
    true,
  );
  assert.equal(
    capturesOff((root, key, name) =>
      root === currentUser &&
      key === consent + "\\NonPackaged" &&
      name === "Value"
        ? "Deny"
        : undefined,
    ),
    true,
  );
});

test("capturesOff fails closed when registry read throws", () => {
  assert.equal(
    capturesOff(() => {
      throw Error("Access denied");
    }),
    true,
  );
});
