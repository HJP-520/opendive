// UFO²-inspired app-specific deterministic shortcut adapters.
// Maps exact non-destructive user intents to validated local press chords
// scoped strictly to the currently active application family.
const { normalizeApp, appLookupKeys } = require("../app-notes");
const { withoutCommandPrefix } = require("../commands");

const ADAPTERS = [
  {
    family: "vscode",
    apps: ["vscode", "code", "vs code", "visual studio code", "cursor"],
    shortcuts: [
      {
        intent: "command_palette",
        chord: "primary+shift+p",
        phrases: [
          "command palette",
          "open command palette",
          "命令面板",
          "打开命令面板",
          "開啟命令面板",
        ],
      },
      {
        intent: "quick_open",
        chord: "primary+p",
        phrases: ["quick open", "open file picker", "快速打开", "快速打開"],
      },
      {
        intent: "toggle_panel",
        chord: "primary+j",
        phrases: [
          "toggle panel",
          "toggle terminal",
          "切换面板",
          "切換面板",
          "切换终端",
          "切換終端",
        ],
      },
      {
        intent: "toggle_sidebar",
        chord: "primary+b",
        phrases: ["toggle sidebar", "切换侧边栏", "切換側邊欄"],
      },
      {
        intent: "find_in_files",
        chord: "primary+shift+f",
        phrases: ["find in files", "global search", "全局搜索", "全局搜尋"],
      },
      {
        intent: "go_to_definition",
        chord: "f12",
        phrases: ["go to definition", "转到定义", "轉到定義"],
      },
      {
        intent: "save",
        chord: "primary+s",
        phrases: ["save", "save file", "保存", "保存文件", "儲存", "儲存檔案"],
      },
    ],
  },
  {
    family: "explorer",
    apps: ["files", "explorer", "file explorer", "finder"],
    shortcuts: [
      {
        intent: "address_bar",
        chord: "alt+d",
        phrases: ["address bar", "focus address bar", "地址栏", "地址欄"],
      },
      {
        intent: "parent_folder",
        chord: "alt+up",
        phrases: [
          "parent folder",
          "go up",
          "up one folder",
          "上一级",
          "上一級",
          "返回上级",
          "返回上級",
        ],
      },
      {
        intent: "new_folder",
        chord: "primary+shift+n",
        phrases: ["new folder", "create folder", "新建文件夹", "新建資料夾"],
      },
      {
        intent: "rename",
        chord: "f2",
        phrases: ["rename", "重命名", "重新命名"],
      },
      {
        intent: "refresh",
        chord: "f5",
        phrases: ["refresh", "刷新", "重新整理"],
      },
      {
        intent: "search_files",
        chord: "primary+f",
        phrases: ["search files", "find files", "搜索文件", "搜尋檔案"],
      },
    ],
  },
  {
    family: "eda",
    apps: ["lceda-pro", "lceda", "easyeda", "kicad"],
    shortcuts: [
      {
        intent: "rotate",
        chord: "space",
        phrases: [
          "rotate",
          "rotate part",
          "rotate component",
          "旋转",
          "旋轉",
          "旋转元件",
          "旋轉元件",
        ],
      },
      {
        intent: "wire",
        chord: "w",
        phrases: [
          "wire",
          "place wire",
          "放置导线",
          "放置導線",
          "画导线",
          "畫導線",
        ],
      },
      {
        intent: "find_component",
        chord: "primary+f",
        phrases: ["find component", "查找元件", "尋找元件"],
      },
      {
        intent: "save",
        chord: "primary+s",
        phrases: [
          "save",
          "save project",
          "保存",
          "保存工程",
          "儲存",
          "儲存專案",
        ],
      },
      {
        intent: "undo",
        chord: "primary+z",
        phrases: ["undo", "撤销", "撤銷"],
      },
      {
        intent: "redo",
        chord: "primary+y",
        phrases: ["redo", "重做"],
      },
      {
        intent: "zoom_in",
        chord: "primary+=",
        phrases: ["zoom in", "放大画布", "放大畫布"],
      },
      {
        intent: "zoom_out",
        chord: "primary+-",
        phrases: ["zoom out", "缩小画布", "縮小畫布"],
      },
    ],
  },
  {
    family: "chat",
    apps: ["qq", "qqnt", "tencent qq", "wechat", "weixin"],
    shortcuts: [
      {
        intent: "search_chat",
        chord: "primary+f",
        phrases: [
          "search chat",
          "search contact",
          "搜索联系人",
          "搜尋聯絡人",
          "搜索聊天",
          "搜尋聊天",
        ],
      },
      {
        intent: "dismiss",
        chord: "escape",
        phrases: ["dismiss", "close popup", "关闭弹窗", "關閉彈窗"],
      },
    ],
  },
  {
    family: "office",
    apps: ["word", "winword", "excel", "powerpnt", "wps"],
    shortcuts: [
      {
        intent: "find",
        chord: "primary+f",
        phrases: ["find", "查找", "尋找"],
      },
      {
        intent: "replace",
        chord: "primary+h",
        phrases: ["replace", "替换", "替換"],
      },
      {
        intent: "save",
        chord: "primary+s",
        phrases: ["save", "保存", "儲存"],
      },
      {
        intent: "undo",
        chord: "primary+z",
        phrases: ["undo", "撤销", "撤銷"],
      },
      {
        intent: "redo",
        chord: "primary+y",
        phrases: ["redo", "重做"],
      },
    ],
  },
];

function findAdapter(appName) {
  if (typeof appName !== "string" || !appName.trim()) return null;
  let norm;
  try {
    norm = normalizeApp(appName);
  } catch {
    return null;
  }
  const keys = new Set(appLookupKeys(norm));
  for (const adapter of ADAPTERS) {
    if (adapter.apps.some((a) => keys.has(a))) return adapter;
  }
  return null;
}

function normalizePhrase(input) {
  if (typeof input !== "string") return "";
  const stripped = withoutCommandPrefix(input.trim())
    .toLowerCase()
    .replace(/[。！!.?？]+$/u, "")
    .replace(/\s+/g, " ")
    .replace(/,? please$/i, "")
    .trim();
  return stripped;
}

function resolveAppShortcut(input, activeApp) {
  const adapter = findAdapter(activeApp);
  if (!adapter) return null;
  const phrase = normalizePhrase(input);
  if (!phrase) return null;
  for (const entry of adapter.shortcuts) {
    if (entry.phrases.includes(phrase)) {
      return {
        action: "press",
        text: entry.chord,
        effect: "none",
        family: adapter.family,
        intent: entry.intent,
      };
    }
  }
  return null;
}

function listAppShortcuts(activeApp) {
  const adapter = findAdapter(activeApp);
  if (!adapter) return [];
  return adapter.shortcuts.map((s) => ({
    family: adapter.family,
    intent: s.intent,
    chord: s.chord,
    phrases: [...s.phrases],
  }));
}

function supportedApps() {
  return ADAPTERS.map((a) => ({ family: a.family, apps: [...a.apps] }));
}

module.exports = {
  resolveAppShortcut,
  listAppShortcuts,
  supportedApps,
};
