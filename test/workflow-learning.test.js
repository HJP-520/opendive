const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { learningCommand, WorkflowLesson } = require("../app/workflow-learning");
const {
  listWorkflows,
  formatWorkflowSkill,
  workflow,
} = require("../app/workflows");

test("learningCommand parses learn, review, cancel, and rejects malformed names", () => {
  assert.deepEqual(learningCommand("learn workflow Export PDF"), {
    action: "learn",
    name: "export-pdf",
  });
  assert.deepEqual(learningCommand("review workflow"), { action: "review" });
  assert.deepEqual(learningCommand("cancel workflow"), { action: "cancel" });
  assert.deepEqual(learningCommand("learn workflow 123bad"), {
    action: "invalid",
  });
  assert.equal(learningCommand("scroll down"), undefined);
});

test("WorkflowLesson parameterizes typed text and clicks without storing raw values", () => {
  const lesson = new WorkflowLesson("find-text");
  lesson.add([{ action: "press", text: "primary+f" }]);
  lesson.add([{ action: "type", text: "top-secret-value" }]);
  lesson.add([{ action: "click", x: 100, y: 200 }]);
  lesson.add([{ action: "scroll", dy: 360 }]);
  const draft = lesson.draft();
  assert.ok(!draft.includes("top-secret-value"));
  assert.ok(!draft.includes("100"));
  assert.equal(
    draft,
    'save workflow find-text ["find on page","type {{text}}","click {{control}}","scroll down 360"]',
  );
  // Unsupported steps invalidate the entire lesson cleanly.
  lesson.add([{ action: "drag", x: 1, y: 2, x2: 3, y2: 4 }]);
  assert.equal(lesson.draft(), undefined);
});

test("listWorkflows and formatWorkflowSkill return sanitized metadata", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-list-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(listWorkflows(dir), []);
  await workflow(
    'save workflow search-item ["find on page","type {{query}}"]',
    { directory: dir },
  );
  const list = listWorkflows(dir);
  assert.deepEqual(list, [
    {
      name: "search-item",
      steps: ["find on page", "type {{query}}"],
      fields: ["query"],
    },
  ]);
  const skill = formatWorkflowSkill(list[0].name, list[0].steps);
  assert.match(skill, /### Workflow: search-item/);
  assert.match(skill, /run workflow search-item with <query>/);
});
