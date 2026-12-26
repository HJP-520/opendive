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
