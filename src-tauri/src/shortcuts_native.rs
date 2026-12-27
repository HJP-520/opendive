// Pure-Rust UFO²-inspired app-specific deterministic shortcut adapters.
// Mirrors app/runtime/app-shortcuts.js across 5 app families with bilingual
// English / Chinese exact-phrase matching and strict app scoping.

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppShortcut {
    pub family: &'static str,
    pub intent: &'static str,
    pub chord: &'static str,
    pub phrases: &'static [&'static str],
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedShortcut {
    pub action: &'static str,
    pub text: &'static str,
    pub effect: &'static str,
    pub family: &'static str,
    pub intent: &'static str,
}

struct AdapterDef {
    family: &'static str,
    apps: &'static [&'static str],
    shortcuts: &'static [(&'static str, &'static str, &'static [&'static str])],
}

const ADAPTERS: &[AdapterDef] = &[
    AdapterDef {
        family: "vscode",
        apps: &["vscode", "code", "vs code", "visual studio code", "cursor"],
        shortcuts: &[
            (
                "command_palette",
                "primary+shift+p",
                &[
                    "command palette",
                    "open command palette",
                    "命令面板",
                    "打开命令面板",
                    "開啟命令面板",
                ],
            ),
            (
                "quick_open",
                "primary+p",
                &["quick open", "open file picker", "快速打开", "快速打開"],
            ),
            (
                "toggle_panel",
                "primary+j",
                &[
                    "toggle panel",
                    "toggle terminal",
                    "切换面板",
                    "切換面板",
                    "切换终端",
                    "切換終端",
                ],
            ),
            (
                "toggle_sidebar",
                "primary+b",
                &["toggle sidebar", "切换侧边栏", "切換側邊欄"],
            ),
            (
                "find_in_files",
                "primary+shift+f",
                &["find in files", "global search", "全局搜索", "全局搜尋"],
            ),
            (
                "go_to_definition",
                "f12",
                &["go to definition", "转到定义", "轉到定義"],
            ),
            (
                "save",
                "primary+s",
                &["save", "save file", "保存", "保存文件", "儲存", "儲存檔案"],
            ),
        ],
    },
    AdapterDef {
        family: "explorer",
        apps: &["files", "explorer", "file explorer", "finder"],
        shortcuts: &[
            (
                "address_bar",
                "alt+d",
                &["address bar", "focus address bar", "地址栏", "地址欄"],
            ),
            (
                "parent_folder",
                "alt+up",
                &[
                    "parent folder",
                    "go up",
                    "up one folder",
                    "上一级",
                    "上一級",
                    "返回上级",
                    "返回上級",
                ],
            ),
            (
                "new_folder",
                "primary+shift+n",
                &["new folder", "create folder", "新建文件夹", "新建資料夾"],
            ),
            ("rename", "f2", &["rename", "重命名", "重新命名"]),
            ("refresh", "f5", &["refresh", "刷新", "重新整理"]),
            (
                "search_files",
                "primary+f",
                &["search files", "find files", "搜索文件", "搜尋檔案"],
            ),
        ],
    },
    AdapterDef {
        family: "eda",
        apps: &["lceda-pro", "lceda", "easyeda", "kicad"],
        shortcuts: &[
            (
                "rotate",
                "space",
                &[
                    "rotate",
                    "rotate part",
                    "rotate component",
                    "旋转",
                    "旋轉",
                    "旋转元件",
                    "旋轉元件",
                ],
            ),
            (
                "wire",
                "w",
                &["wire", "place wire", "放置导线", "放置導線", "画导线", "畫導線"],
            ),
            (
                "find_component",
                "primary+f",
                &["find component", "查找元件", "尋找元件"],
            ),
            (
                "save",
                "primary+s",
                &["save", "save project", "保存", "保存工程", "儲存", "儲存專案"],
            ),
            ("undo", "primary+z", &["undo", "撤销", "撤銷"]),
            ("redo", "primary+y", &["redo", "重做"]),
            ("zoom_in", "primary+=", &["zoom in", "放大画布", "放大畫布"]),
            ("zoom_out", "primary+-", &["zoom out", "缩小画布", "縮小畫布"]),
        ],
    },
    AdapterDef {
        family: "chat",
        apps: &["qq", "qqnt", "tencent qq", "wechat", "weixin"],
        shortcuts: &[
            (
                "search_chat",
                "primary+f",
                &[
                    "search chat",
                    "search contact",
                    "搜索联系人",
                    "搜尋聯絡人",
                    "搜索聊天",
                    "搜尋聊天",
                ],
            ),
            (
                "dismiss",
                "escape",
                &["dismiss", "close popup", "关闭弹窗", "關閉彈窗"],
            ),
        ],
    },
    AdapterDef {
        family: "office",
        apps: &["word", "winword", "excel", "powerpnt", "wps"],
        shortcuts: &[
            ("find", "primary+f", &["find", "查找", "尋找"]),
            ("replace", "primary+h", &["replace", "替换", "替換"]),
            ("save", "primary+s", &["save", "保存", "儲存"]),
            ("undo", "primary+z", &["undo", "撤销", "撤銷"]),
            ("redo", "primary+y", &["redo", "重做"]),
        ],
    },
];

fn normalize_app_key(raw: &str) -> String {
    let trimmed = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .trim()
        .to_lowercase();
    let stripped = trimmed
        .strip_suffix(".exe")
        .or_else(|| trimmed.strip_suffix(".app"))
        .unwrap_or(&trimmed);
    stripped.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn find_adapter(app: &str) -> Option<&'static AdapterDef> {
    let key = normalize_app_key(app);
    if key.is_empty() {
        return None;
    }
    ADAPTERS
        .iter()
        .find(|adapter| adapter.apps.iter().any(|&a| a == key))
}

fn normalize_phrase(input: &str) -> String {
    let mut s = input.trim().to_lowercase();
    for prefix in [
        "hey opensky, ",
        "hey opensky ",
        "hey opendive, ",
        "hey opendive ",
        "opensky, ",
        "opensky ",
        "opendive, ",
        "opendive ",
        "please can you ",
        "please could you ",
        "can you ",
        "could you ",
        "please ",
    ] {
        if let Some(rest) = s.strip_prefix(prefix) {
            s = rest.trim_start().to_string();
        }
    }
    s = s
        .trim_end_matches(|c: char| matches!(c, '。' | '！' | '!' | '.' | '?' | '？'))
        .trim()
        .to_string();
    if let Some(rest) = s.strip_suffix(", please") {
        s = rest.trim_end().to_string();
    } else if let Some(rest) = s.strip_suffix(" please") {
        s = rest.trim_end().to_string();
    }
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn supported_family_count() -> usize {
    ADAPTERS.len()
}

pub fn list_shortcuts_for_app(app: &str) -> Vec<AppShortcut> {
    let Some(adapter) = find_adapter(app) else {
        return Vec::new();
    };
    adapter
        .shortcuts
        .iter()
        .map(|&(intent, chord, phrases)| AppShortcut {
            family: adapter.family,
            intent,
            chord,
            phrases,
        })
        .collect()
}

pub fn resolve_shortcut_for_app(input: &str, active_app: &str) -> Option<ResolvedShortcut> {
    let adapter = find_adapter(active_app)?;
    let phrase = normalize_phrase(input);
    if phrase.is_empty() {
        return None;
    }
    for &(intent, chord, phrases) in adapter.shortcuts {
        if phrases.iter().any(|&p| p == phrase) {
            return Some(ResolvedShortcut {
                action: "press",
                text: chord,
                effect: "none",
                family: adapter.family,
                intent,
            });
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::input_native::{parse_chord_string, parse_vk};

    #[test]
    fn every_native_shortcut_chord_parses_via_input_native() {
        for adapter in ADAPTERS {
            let items = list_shortcuts_for_app(adapter.apps[0]);
            assert!(!items.is_empty(), "family {} empty", adapter.family);
            for item in items {
                let keys = parse_chord_string(item.chord);
                assert!(!keys.is_empty(), "empty keys for {}", item.chord);
                for k in &keys {
                    assert!(
                        parse_vk(k).is_some(),
                        "unsupported vk '{k}' in {}/{}",
                        adapter.family,
                        item.intent
                    );
                }
                let resolved = resolve_shortcut_for_app(item.phrases[0], adapter.apps[0])
                    .expect("should resolve own primary phrase");
                assert_eq!(resolved.text, item.chord);
                assert_eq!(resolved.effect, "none");
            }
        }
    }

    #[test]
    fn enforces_app_scoping_bilingual_matching_and_rejects_negations() {
        assert_eq!(
            resolve_shortcut_for_app("命令面板", "Code.exe").map(|s| s.text),
            Some("primary+shift+p")
        );
        assert_eq!(
            resolve_shortcut_for_app("Please open command palette!", "vscode").map(|s| s.text),
            Some("primary+shift+p")
        );
        assert!(resolve_shortcut_for_app("命令面板", "chrome").is_none());
        assert_eq!(
            resolve_shortcut_for_app("新建文件夹", "explorer.exe").map(|s| s.text),
            Some("primary+shift+n")
        );
        assert_eq!(
            resolve_shortcut_for_app("旋转元件", "lceda-pro.exe").map(|s| s.text),
            Some("space")
        );
        assert_eq!(
            resolve_shortcut_for_app("搜索联系人", "QQNT").map(|s| s.text),
            Some("primary+f")
        );
        assert_eq!(
            resolve_shortcut_for_app("替换", "WINWORD.EXE").map(|s| s.text),
            Some("primary+h")
        );

        for (phrase, app) in [
            ("不要保存", "vscode"),
            ("don't save", "vscode"),
            ("save and close", "lceda-pro"),
            ("delete folder", "explorer"),
            ("send message", "qq"),
            ("", "vscode"),
            ("save", "unknown-app"),
        ] {
            assert!(
                resolve_shortcut_for_app(phrase, app).is_none(),
                "false positive for {phrase}@{app}"
            );
        }
    }
}
