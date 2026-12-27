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

pub fn classify_keys(keys: &[String], active_app: &str) -> Option<&'static str> {
    if keys.is_empty() {
        return None;
    }
    let norm: Vec<String> = keys
        .iter()
        .map(|k| {
            let l = k.trim().to_ascii_lowercase();
            match l.as_str() {
                "command" | "cmd" | "super" | "meta" | "control" => "ctrl".to_string(),
                "primary" => "ctrl".to_string(),
                "return" => "enter".to_string(),
                "del" => "delete".to_string(),
                other => other.to_string(),
            }
        })
        .collect();
    let has = |name: &str| norm.iter().any(|k| k == name);
    let has_mod = has("ctrl") || has("alt") || has("shift") || has("win");
    let has_primary_or_alt = has("ctrl") || has("alt") || has("win");

    if has("alt") && has("f4") {
        return Some("close");
    }
    if has("delete") && (has("shift") || has("ctrl")) {
        return Some("delete");
    }
    if norm.len() == 1 && norm[0] == "delete" && (active_app.trim().is_empty() || is_file_manager_app(active_app)) {
        return Some("delete");
    }
    if has("enter") && has_mod {
        if norm.len() == 2 && has("shift") && has("enter") {
            return None;
        }
        if has_primary_or_alt || has("shift") {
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
    }
}
