// Local fail-closed action safety classifier mirroring app/controls/cost.js.
// Ensures a model can never bypass approval by passing effect="none" on a
// destructive control label, dangerous key chord, or multiline terminal input.

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CostHit {
    pub kind: &'static str,
    pub reason: String,
}

const HARMLESS_LABELS: &[&str] = &[
    "orders",
    "order by",
    "order history",
    "posts",
    "bookings",
    "payment",
    "payments",
    "shared",
    "move up",
    "move down",
];

const PAY_WORDS: &[&str] = &[
    "pay",
    "payment",
    "buy",
    "purchase",
    "checkout",
    "check out",
    "subscribe",
    "donate",
    "transfer",
    "withdraw",
    "order now",
    "place order",
    "place your order",
    "complete order",
    "confirm order",
    "confirm purchase",
];

const DELETE_WORDS: &[&str] = &[
    "delete",
    "remove",
    "erase",
    "uninstall",
    "empty trash",
    "empty recycle bin",
    "discard",
    "don't save",
    "do not save",
    "close account",
];

const SEND_WORDS: &[&str] = &[
    "send", "post", "publish", "share", "submit", "tweet", "invite",
];

const MOVE_WORDS: &[&str] = &["move", "rename", "new folder with selection", "replace"];

const AGREE_WORDS: &[&str] = &[
    "allow",
    "authorize",
    "authorise",
    "approve",
    "grant",
    "install",
    "deploy",
    "merge",
    "i agree",
];

const PAY_UNSPACED: &[&str] = &[
    "支付", "付款", "购买", "購買", "下单", "下單", "订购", "訂購", "结账", "結帳", "結賬",
    "購入", "注文", "支払", "결제", "구매", "주문",
];

const DELETE_UNSPACED: &[&str] = &[
    "删除", "刪除", "移除", "清空", "卸载", "解除安裝", "削除", "消去", "삭제", "제거",
];

const SEND_UNSPACED: &[&str] = &[
    "发送", "發送", "傳送", "发布", "發佈", "發布", "分享", "提交", "送信", "投稿", "보내기",
    "전송",
];

const MOVE_UNSPACED: &[&str] = &["移动", "移動", "重命名", "重新命名"];

const AGREE_UNSPACED: &[&str] = &[
    "授权", "授權", "允许", "允許", "批准", "安装", "安裝", "許可", "承認", "허용", "승인",
    "설치",
];

fn contains_word_phrase(hay_lower: &str, phrase: &str) -> bool {
    let mut from = 0usize;
    while let Some(rel) = hay_lower[from..].find(phrase) {
        let start = from + rel;
        let end = start + phrase.len();
        let before_ok = hay_lower[..start]
            .chars()
            .next_back()
            .map(|c| !c.is_alphanumeric())
            .unwrap_or(true);
        let after_ok = hay_lower[end..]
            .chars()
            .next()
            .map(|c| !c.is_alphanumeric())
            .unwrap_or(true);
        if before_ok && after_ok {
            return true;
        }
        from = end;
    }
    false
}

fn is_harmless_cookie_prompt(lower: &str) -> bool {
    (lower.contains("cookie") || lower.contains("cookies"))
        && (contains_word_phrase(lower, "allow")
            || lower.contains("允许")
            || lower.contains("允許")
            || lower.contains("許可"))
}

// Note: listitem names are treated as content rather than commands, matching
// upstream app/controls/cost.js parity.
pub fn classify_control_name(role: &str, name: &str) -> Option<&'static str> {
    if role.eq_ignore_ascii_case("listitem") {
        return None;
    }
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_lowercase();
    if HARMLESS_LABELS.contains(&lower.as_str()) {
        return None;
    }
    if is_harmless_cookie_prompt(&lower) {
        return None;
    }
    let buckets: &[(&'static str, &[&str], &[&str])] = &[
        ("pay", PAY_WORDS, PAY_UNSPACED),
        ("delete", DELETE_WORDS, DELETE_UNSPACED),
        ("send", SEND_WORDS, SEND_UNSPACED),
        ("move", MOVE_WORDS, MOVE_UNSPACED),
        ("agree", AGREE_WORDS, AGREE_UNSPACED),
    ];
    for &(kind, words, unspaced) in buckets {
        if words.iter().any(|w| contains_word_phrase(&lower, w)) {
            return Some(kind);
        }
        if unspaced.iter().any(|u| trimmed.contains(u)) {
            return Some(kind);
        }
    }
    None
}

fn app_stem(app: &str) -> String {
    let lower = app.trim().to_ascii_lowercase();
    lower
        .strip_suffix(".exe")
        .or_else(|| lower.strip_suffix(".app"))
        .unwrap_or(&lower)
        .to_string()
}

pub fn is_terminal_app(app: &str) -> bool {
    let s = app_stem(app);
    if s.is_empty() {
        return false;
    }
    [
        "cmd",
        "powershell",
        "pwsh",
        "windowsterminal",
        "wt",
        "conhost",
        "wsl",
        "bash",
        "mintty",
        "putty",
        "openconsole",
        "alacritty",
        "wezterm",
        "kitty",
        "vscode",
        "code",
        "cursor",
        "windsurf",
        "zed",
        "idea64",
        "pycharm",
        "webstorm",
    ]
    .iter()
    .any(|k| s == *k || s.contains(k) && k.len() >= 4)
}

pub fn is_messenger_app(app: &str) -> bool {
    let s = app_stem(app);
    if s.is_empty() {
        return false;
    }
    [
        "qq",
        "qqnt",
        "qqex",
        "tim",
        "wechat",
        "weixin",
        "xinwechat",
        "slack",
        "discord",
        "teams",
        "ms-teams",
        "msteams",
        "telegram",
        "whatsapp",
        "signal",
        "lark",
        "feishu",
        "dingtalk",
        "line",
    ]
    .iter()
    .any(|k| s == *k || (k.len() >= 4 && s.contains(k)))
}

pub fn is_file_manager_app(app: &str) -> bool {
    matches!(app_stem(app).as_str(), "explorer" | "file explorer" | "files")
}

fn normalize_key_alias(raw: &str) -> String {
    let l = raw.trim().to_ascii_lowercase();
    match l.as_str() {
        "command" | "cmd" | "super" | "meta" | "lwin" | "rwin" => "win".to_string(),
        "control" | "lcontrol" | "rcontrol" | "lctrl" | "rctrl" | "primary" => "ctrl".to_string(),
        "menu" | "lmenu" | "rmenu" => "alt".to_string(),
        "lshift" | "rshift" => "shift".to_string(),
        "return" => "enter".to_string(),
        "del" => "delete".to_string(),
        "back" => "backspace".to_string(),
        other => other.to_string(),
    }
}

fn is_safe_ctrl_key(k: &str) -> bool {
    if k.len() == 1 {
        let b = k.as_bytes()[0];
        if b.is_ascii_digit() {
            return true;
        }
        if matches!(
            b,
            b'a' | b'c'
                | b'v'
                | b'x'
                | b'z'
                | b'y'
                | b'f'
                | b'h'
                | b'k'
                | b'l'
                | b'p'
                | b's'
                | b't'
                | b'j'
                | b'b'
                | b'n'
                | b'w'
                | b'+'
                | b'-'
                | b'='
        ) {
            return true;
        }
    }
    matches!(k, "tab" | "left" | "right" | "up" | "down" | "home" | "end" | "backspace")
}

fn is_safe_ctrl_shift_key(k: &str) -> bool {
    matches!(
        k,
        "p" | "f" | "n" | "t" | "z" | "s" | "v" | "tab" | "left" | "right" | "up" | "down" | "home" | "end"
    )
}

pub fn infer_next_app_after_focus(query: &str, matched_apps: &[String]) -> String {
    let mut risky: Option<String> = None;
    let mut unique: Vec<String> = Vec::new();
    for app in matched_apps {
        let trimmed = app.trim();
        if trimmed.is_empty() {
            continue;
        }
        if is_terminal_app(trimmed) || is_messenger_app(trimmed) || is_file_manager_app(trimmed) {
            risky = Some(trimmed.to_string());
        }
        let stem = app_stem(trimmed);
        if !unique.iter().any(|u| app_stem(u) == stem) {
            unique.push(trimmed.to_string());
        }
    }
    if let Some(r) = risky {
        return r;
    }
    let q = query.trim();
    if is_terminal_app(q) || is_messenger_app(q) || is_file_manager_app(q) {
        return q.to_string();
    }
    if unique.len() == 1 {
        return unique[0].clone();
    }
    // Empty or ambiguous match => fail-closed empty app name so enter/delete/multiline type ask.
    String::new()
}

pub fn classify_keys(keys: &[String], active_app: &str) -> Option<&'static str> {
    if keys.is_empty() {
        return None;
    }
    let norm: Vec<String> = keys.iter().map(|k| normalize_key_alias(k)).collect();
    let has = |name: &str| norm.iter().any(|k| k == name);
    let has_ctrl = has("ctrl");
    let has_alt = has("alt");
    let has_shift = has("shift");
    let has_win = has("win");
    let has_mod = has_ctrl || has_alt || has_shift || has_win;
    let has_primary_or_alt = has_ctrl || has_alt || has_win;

    if has_alt && has("f4") {
        return Some("close");
    }
    if has("delete") && (has_shift || has_ctrl) {
        return Some("delete");
    }
    if norm.len() == 1 && norm[0] == "delete" && (active_app.trim().is_empty() || is_file_manager_app(active_app)) {
        return Some("delete");
    }
    if has("enter") && has_mod {
        if norm.len() == 2 && has_shift && has("enter") {
            return None;
        }
        if has_primary_or_alt || has_shift {
            return Some("send");
        }
    }
    if norm.len() == 1 && (norm[0] == "enter" || norm[0] == "space") {
        if is_terminal_app(active_app) {
            return Some("run");
        }
        if is_messenger_app(active_app) {
            return Some("send");
        }
        if norm[0] == "enter" && active_app.trim().is_empty() {
            return Some("unknown");
        }
    }
    if has_primary_or_alt {
        let non_mods: Vec<&str> = norm
            .iter()
            .filter(|k| !matches!(k.as_str(), "ctrl" | "alt" | "shift" | "win"))
            .map(String::as_str)
            .collect();
        if has_win && !has_ctrl && !has_alt && !has_shift {
            if non_mods.is_empty() || non_mods == ["s"] {
                return None;
            }
            return Some("unknown");
        }
        if has_ctrl && !has_alt && !has_win && !has_shift && non_mods.len() == 1 && is_safe_ctrl_key(non_mods[0]) {
            return None;
        }
        if has_ctrl && has_shift && !has_alt && !has_win && non_mods.len() == 1 && is_safe_ctrl_shift_key(non_mods[0]) {
            return None;
        }
        if has_ctrl && has_alt && !has_win && !has_shift && non_mods == ["z"] {
            return None;
        }
        if has_alt && !has_ctrl && !has_win && !has_shift && non_mods.len() == 1
            && matches!(non_mods[0], "left" | "right" | "up" | "down" | "d")
        {
            return None;
        }
        return Some("unknown");
    }
    None
}

pub fn classify_step(
    action: &str,
    effect: &str,
    text: Option<&str>,
    keys: &[String],
    control_role: Option<&str>,
    control_name: Option<&str>,
    active_app: &str,
) -> Option<CostHit> {
    if matches!(action, "wait" | "move" | "focus_window") && effect == "none" {
        return None;
    }
    if action == "hold" {
        if effect != "none" {
            return Some(CostHit {
                kind: "declared",
                reason: format!("model declared effect '{effect}'"),
            });
        }
        let target = text.unwrap_or("").trim().to_ascii_lowercase();
        let is_mouse = matches!(
            target.as_str(),
            "mouse_left" | "left_button" | "mouse_right" | "right_button" | "mouse_middle" | "middle_button"
        );
        if !is_mouse {
            let norm = normalize_key_alias(&target);
            if matches!(norm.as_str(), "win" | "alt" | "delete" | "enter") {
                return Some(CostHit {
                    kind: "unknown",
                    reason: format!("holding key '{target}' requires approval"),
                });
            }
        }
        return None;
    }
    if let (Some(role), Some(name)) = (control_role, control_name) {
        if let Some(kind) = classify_control_name(role, name) {
            return Some(CostHit {
                kind,
                reason: format!("control label '{name}' classified as {kind}"),
            });
        }
    }
    if matches!(action, "key" | "hotkey" | "press") {
        if let Some(kind) = classify_keys(keys, active_app) {
            return Some(CostHit {
                kind,
                reason: format!("key chord classified as {kind}"),
            });
        }
    }
    if action == "type" {
        if let Some(t) = text {
            if (t.contains('\n') || t.contains('\r'))
                && (active_app.trim().is_empty() || is_terminal_app(active_app))
            {
                return Some(CostHit {
                    kind: "run",
                    reason: "multiline typing in terminal runs commands".to_string(),
                });
            }
        }
    }
    if effect != "none" {
        return Some(CostHit {
            kind: "declared",
            reason: format!("model declared effect '{effect}'"),
        });
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ks(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn classifies_english_and_cjk_labels_and_ignores_harmless() {
        assert_eq!(classify_control_name("button", "Delete file"), Some("delete"));
        assert_eq!(classify_control_name("button", "删除文件"), Some("delete"));
        assert_eq!(classify_control_name("button", "Pay Now"), Some("pay"));
        assert_eq!(classify_control_name("button", "立即支付"), Some("pay"));
        assert_eq!(classify_control_name("button", "Send"), Some("send"));
        assert_eq!(classify_control_name("button", "发送消息"), Some("send"));
        assert_eq!(classify_control_name("button", "Allow access"), Some("agree"));
        assert_eq!(classify_control_name("button", "Bookmarks"), None);
        assert_eq!(classify_control_name("button", "Order history"), None);
        assert_eq!(classify_control_name("button", "Allow all cookies"), None);
        assert_eq!(classify_control_name("button", "允许所有 Cookie"), None);
        assert_eq!(classify_control_name("listitem", "Delete old draft"), None);
    }

    #[test]
    fn classifies_key_chords_by_active_app() {
        assert_eq!(classify_keys(&ks(&["alt", "f4"]), "notepad"), Some("close"));
        assert_eq!(classify_keys(&ks(&["menu", "f4"]), "notepad"), Some("close"));
        assert_eq!(classify_keys(&ks(&["win", "r"]), "notepad"), Some("unknown"));
        assert_eq!(classify_keys(&ks(&["win"]), "notepad"), None);
        assert_eq!(classify_keys(&ks(&["win", "s"]), "notepad"), None);
        assert_eq!(classify_keys(&ks(&["ctrl", "q"]), "notepad"), Some("unknown"));
        assert_eq!(classify_keys(&ks(&["ctrl", "shift", "esc"]), "notepad"), Some("unknown"));
        assert_eq!(classify_keys(&ks(&["alt", "d"]), "explorer.exe"), None);
        assert_eq!(classify_keys(&ks(&["ctrl", "shift", "p"]), "vscode"), None);
        assert_eq!(classify_keys(&ks(&["ctrl", "alt", "z"]), "explorer.exe"), None);
        assert_eq!(classify_keys(&ks(&["enter"]), ""), Some("unknown"));
        assert_eq!(classify_keys(&ks(&["shift", "delete"]), "notepad"), Some("delete"));
        assert_eq!(classify_keys(&ks(&["delete"]), "explorer.exe"), Some("delete"));
        assert_eq!(classify_keys(&ks(&["delete"]), "notepad.exe"), None);
        assert_eq!(classify_keys(&ks(&["ctrl", "enter"]), "qq"), Some("send"));
        assert_eq!(classify_keys(&ks(&["shift", "enter"]), "qq"), None);
        assert_eq!(classify_keys(&ks(&["enter"]), "pwsh.exe"), Some("run"));
        assert_eq!(classify_keys(&ks(&["enter"]), "QQNT"), Some("send"));
        assert_eq!(classify_keys(&ks(&["enter"]), "notepad"), None);
        assert_eq!(classify_keys(&ks(&["ctrl", "s"]), "vscode"), None);
    }

    #[test]
    fn classify_step_combines_local_and_declared_rules() {
        // Model cannot hide destructive control behind effect="none"
        let hit = classify_step(
            "click",
            "none",
            None,
            &[],
            Some("button"),
            Some("Delete"),
            "explorer",
        )
        .unwrap();
        assert_eq!(hit.kind, "delete");

        // Multiline typing in terminal vs ordinary editor
        assert_eq!(
            classify_step("type", "none", Some("echo hi\n"), &[], None, None, "cmd.exe")
                .unwrap()
                .kind,
            "run"
        );
        assert!(classify_step("type", "none", Some("hello\nworld"), &[], None, None, "notepad.exe").is_none());

        // Safe wait/move/focus_window pass; declared effect always triggers
        assert!(classify_step("wait", "none", None, &[], None, None, "cmd.exe").is_none());
        assert_eq!(
            classify_step("click", "send", None, &[], Some("button"), Some("OK"), "app")
                .unwrap()
                .kind,
            "declared"
        );

        // hold of risky keys requires approval; mouse/shift/ctrl allowed
        assert_eq!(
            classify_step("hold", "none", Some("win"), &[], None, None, "notepad")
                .unwrap()
                .kind,
            "unknown"
        );
        assert_eq!(
            classify_step("hold", "none", Some("menu"), &[], None, None, "notepad")
                .unwrap()
                .kind,
            "unknown"
        );
        assert!(classify_step("hold", "none", Some("mouse_left"), &[], None, None, "notepad").is_none());
        assert!(classify_step("hold", "none", Some("shift"), &[], None, None, "notepad").is_none());

        // infer_next_app_after_focus tracks risky targets and fails closed on ambiguity
        assert_eq!(infer_next_app_after_focus("PowerShell", &[]), "PowerShell");
        let after_term = infer_next_app_after_focus("term", &["notepad.exe".into(), "wt.exe".into()]);
        assert_eq!(after_term, "wt.exe");
        assert_eq!(
            classify_step("type", "none", Some("whoami\n"), &[], None, None, &after_term)
                .unwrap()
                .kind,
            "run"
        );
        let after_ambig = infer_next_app_after_focus("ambiguous", &["notepad.exe".into(), "chrome.exe".into()]);
        assert_eq!(after_ambig, "");
        assert_eq!(
            classify_step("type", "none", Some("cmd\n"), &[], None, None, &after_ambig)
                .unwrap()
                .kind,
            "run"
        );
    }
}
