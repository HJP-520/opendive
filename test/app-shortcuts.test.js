const test = require("node:test");
const assert = require("node:assert/strict");
const { validate } = require("../app/commands");
const {
  resolveAppShortcut,
  listAppShortcuts,
  supportedApps,
} = require("../app/runtime/app-shortcuts");

test("every registered app shortcut passes commands.validate with effect=none", () => {
  const families = supportedApps();
  assert.ok(families.length >= 5);
  for (const { family, apps } of families) {
    assert.ok(apps.length > 0, `family ${family} has apps`);
    const items = listAppShortcuts(apps[0]);
    assert.ok(items.length > 0, `family ${family} has shortcuts`);
    for (const item of items) {
      const step = resolveAppShortcut(item.phrases[0], apps[0]);
      assert.ok(step, `failed resolving ${item.phrases[0]} for ${apps[0]}`);
      assert.equal(step.effect, "none");
      assert.equal(step.action, "press");
      assert.equal(step.text, item.chord);
      assert.doesNotThrow(
        () =>
          validate([
            { action: step.action, text: step.text, effect: step.effect },
          ]),
        `invalid chord ${item.chord} in ${family}/${item.intent}`,
      );
    }
  }
});

test("app shortcuts enforce strict app scoping and bilingual exact matching", () => {
  assert.equal(
    resolveAppShortcut("命令面板", "Code.exe")?.text,
    "primary+shift+p",
  );
  assert.equal(
    resolveAppShortcut("Open command palette please!", "vscode")?.text,
    "primary+shift+p",
  );
  assert.equal(resolveAppShortcut("命令面板", "chrome"), null);
  assert.equal(resolveAppShortcut("命令面板", "notepad"), null);

  assert.equal(
    resolveAppShortcut("新建文件夹", "explorer.exe")?.text,
    "primary+shift+n",
  );
  assert.equal(
    resolveAppShortcut("parent folder", "File Explorer")?.text,
    "alt+up",
  );
  assert.equal(resolveAppShortcut("new folder", "vscode"), null);

  assert.equal(resolveAppShortcut("旋转元件", "lceda-pro.exe")?.text, "space");
  assert.equal(resolveAppShortcut("放置導線", "KiCad")?.text, "w");
  assert.equal(resolveAppShortcut("搜索联系人", "QQNT")?.text, "primary+f");
  assert.equal(resolveAppShortcut("替换", "WINWORD.EXE")?.text, "primary+h");
});

test("negated, compound, and unknown phrases never trigger shortcuts", () => {
  for (const [phrase, app] of [
    ["不要保存", "vscode"],
    ["don't save", "vscode"],
    ["save and close", "vscode"],
    ["保存并退出", "lceda-pro"],
    ["delete folder", "explorer"],
    ["rename file to foo", "explorer"],
    ["send message", "qq"],
    ["", "vscode"],
    ["save", "unknown-app"],
  ]) {
    assert.equal(resolveAppShortcut(phrase, app), null, `${phrase} @ ${app}`);
  }
});
