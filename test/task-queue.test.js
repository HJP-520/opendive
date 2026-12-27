const test = require("node:test");
const assert = require("node:assert/strict");
const { splitTaskList, runTaskQueue } = require("../app/task-queue");

test("splitTaskList splits explicit English and Chinese task lists and rejects procedural steps", () => {
  assert.deepEqual(
    splitTaskList(
      "Tasks:\n1. Open calculator\n2. Click 5\nkeep going if one fails",
    ),
    {
      items: ["Open calculator", "Click 5"],
      keepGoing: true,
    },
  );
  assert.deepEqual(
    splitTaskList("任务：\n- 打开记事本\n- 输入你好\n失败继续"),
    {
      items: ["打开记事本", "输入你好"],
      keepGoing: true,
    },
  );
  assert.equal(splitTaskList("Steps:\n1. Open app\n2. Click save"), null);
  assert.equal(splitTaskList("步骤：\n1. 打开软件\n2. 点击保存"), null);
  assert.equal(splitTaskList("1. Only one task"), null);
});

test("runTaskQueue stops on takeover/pause even with keepGoing and continues only on regular errors", async () => {
  const ran = [];
  const res1 = await runTaskQueue(
    { items: ["a", "b", "c"], keepGoing: true },
    {
      runOne: async (item) => {
        ran.push(item);
        if (item === "a") return { ok: false, message: "boom" };
        if (item === "b")
          return {
            ok: false,
            paused: true,
            message: "Paused · You took control",
          };
        return { ok: true };
      },
    },
  );
  assert.deepEqual(ran, ["a", "b"]);
  assert.equal(res1.aborted, true);
  assert.equal(res1.ok, false);

  const ran2 = [];
  const res2 = await runTaskQueue(
    { items: ["a", "b"], keepGoing: true },
    {
      runOne: async (item) => {
        ran2.push(item);
        if (item === "a") return { ok: false, message: "missing" };
        return { ok: true };
      },
    },
  );
  assert.deepEqual(ran2, ["a", "b"]);
  assert.equal(res2.aborted, false);
  assert.equal(res2.completed, 1);
});

test("runTaskQueue isolates parent queue token from child epoch bumps and stops cleanly on hard-stop", async () => {
  let queueToken = 1;
  let activeQueueToken = 1;
  let childEpoch = 1;
  const ran = [];
  const ended = [];

  const myQueue = activeQueueToken;
  const finishChild = (msg, kind, { suppressEnd = false } = {}) => {
    if (!suppressEnd) ended.push({ msg, kind });
    return {
      ok: kind === "done",
      kind,
      paused: kind === "paused",
      message: msg,
    };
  };

  const okRes = await runTaskQueue(
    { items: ["first", "second"], keepGoing: false },
    {
      isStopped: () => activeQueueToken !== myQueue,
      runOne: async (item) => {
        ran.push(item);
        // Simulate child internal epoch bump (must not cancel parent queue)
        childEpoch++;
        return finishChild(`completed ${item} @${childEpoch}`, "done", {
          suppressEnd: true,
        });
      },
    },
  );
  assert.deepEqual(ran, ["first", "second"]);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.completed, 2);
  assert.equal(okRes.aborted, false);
  assert.equal(ended.length, 0);
  ended.push({ msg: "2/2 done", kind: "done" });
  assert.equal(ended.length, 1);

  // Hard-stop / unverified aborts queue cleanly with one final settlement
  const ranAbort = [];
  const endedAbort = [];
  const myQueue2 = ++queueToken;
  activeQueueToken = myQueue2;
  const abortRes = await runTaskQueue(
    { items: ["one", "two"], keepGoing: true },
    {
      isStopped: () => activeQueueToken !== myQueue2,
      runOne: async (item) => {
        ranAbort.push(item);
        if (item === "one") {
          return {
            ok: false,
            paused: true,
            kind: "notice",
            message: "Unverified click",
          };
        }
        return { ok: true };
      },
    },
  );
  endedAbort.push({
    msg: abortRes.aborted ? "stopped" : "done",
    kind: abortRes.aborted ? "paused" : "done",
  });
  assert.deepEqual(ranAbort, ["one"]);
  assert.equal(abortRes.aborted, true);
  assert.equal(abortRes.ok, false);
  assert.equal(endedAbort.length, 1);
});
