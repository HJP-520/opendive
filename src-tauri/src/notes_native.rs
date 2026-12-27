use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_APPS: usize = 200;
const MAX_NOTES_PER_APP: usize = 12;
const MAX_NOTE_CHARS: usize = 200;
const MAX_APP_CHARS: usize = 64;

const ALIAS_GROUPS: &[&[&str]] = &[
    &["calculator", "calculatorapp", "calc"],
    &["edge", "msedge", "microsoft edge"],
    &["chrome", "google chrome"],
    &["vscode", "code", "vs code", "visual studio code"],
    &["word", "winword", "microsoft word"],
    &["excel", "microsoft excel"],
    &["files", "explorer", "file explorer", "finder"],
    &["settings", "systemsettings", "system settings", "system preferences"],
    &["camera", "windowscamera", "photo booth"],
    &["teams", "ms-teams", "msteams", "microsoft teams"],
    &["qq", "qqnt", "tencent qq"],
    &["notepad", "textedit"],
    &["wechat", "weixin"],
];

pub fn notes_file_path() -> Option<PathBuf> {
    let app_data = std::env::var_os("APPDATA")?;
    Some(PathBuf::from(app_data).join("Opensky").join("app-notes.json"))
}

pub fn normalize_app(raw: &str) -> Result<String, String> {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let trimmed = cleaned.trim();
    let without_ext = if let Some(s) = trimmed.strip_suffix(".exe").or_else(|| trimmed.strip_suffix(".EXE")) {
        s
    } else if let Some(s) = trimmed.strip_suffix(".app").or_else(|| trimmed.strip_suffix(".APP")) {
        s
    } else {
        trimmed
    };
    let collapsed = without_ext
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    if collapsed.is_empty() || collapsed.chars().count() > MAX_APP_CHARS {
        return Err("Invalid app name.".to_string());
    }
    Ok(collapsed)
}

pub(crate) fn app_lookup_keys(key: &str) -> Vec<String> {
    let mut keys = vec![key.to_string()];
    for group in ALIAS_GROUPS {
        if group.contains(&key) {
            for alias in *group {
                if !keys.iter().any(|k| k == alias) {
                    keys.push((*alias).to_string());
                }
            }
        }
    }
    if let Some(stem) = key.strip_suffix("app") {
        if key.len() > 4 && !keys.iter().any(|k| k == stem) {
            keys.push(stem.to_string());
        }
    } else if key.len() >= 3
        && key
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
    {
        let with_app = format!("{key}app");
        if !keys.iter().any(|k| k == &with_app) {
            keys.push(with_app);
        }
    }
    keys
}

pub(crate) fn contains_secret_or_url(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    lower.contains("://")
        || lower.contains("sk-")
        || lower.contains("oc_sk_")
        || lower.contains("ghp_")
        || lower.contains("gho_")
        || lower.contains("ghu_")
        || lower.contains("ghs_")
        || lower.contains("ghr_")
        || lower.contains("xoxb-")
        || lower.contains("xoxp-")
        || lower.contains("password")
        || lower.contains("passcode")
        || lower.contains("secret")
        || lower.contains("bearer ")
        || lower.contains("api key")
        || lower.contains("api_key")
        || lower.contains("apikey")
        || lower.contains("token")
}

fn strip_markers(input: &str) -> String {
    let mut out = input
        .replace("```", " ")
        .replace("~~~", " ")
        .replace("[INST]", " ")
        .replace("[/INST]", " ")
        .replace("<<SYS>>", " ")
        .replace("<</SYS>>", " ");
    for tag in [
        "<system>", "</system>", "<user>", "</user>", "<assistant>", "</assistant>",
        "<developer>", "</developer>", "<instructions>", "</instructions>", "<tool>", "</tool>",
    ] {
        let lower = out.to_ascii_lowercase();
        if let Some(pos) = lower.find(tag) {
            out.replace_range(pos..pos + tag.len(), " ");
        }
    }
    // Strip <|...|> tokens.
    while let Some(start) = out.find("<|") {
        if let Some(end_rel) = out[start + 2..].find("|>") {
            out.replace_range(start..start + 2 + end_rel + 2, " ");
        } else {
            break;
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn sanitize_note(raw: &str) -> Result<String, String> {
    let base: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let mut cur = base.trim().to_string();
    loop {
        let next = strip_markers(&cur);
        if next == cur {
            break;
        }
        cur = next;
    }
    let cleaned = cur.trim().to_string();
    if cleaned.is_empty() {
        return Err("Note text is empty.".to_string());
    }
    if cleaned.chars().count() > MAX_NOTE_CHARS {
        return Err(format!("Note must be at most {MAX_NOTE_CHARS} characters."));
    }
    if contains_secret_or_url(&cleaned) {
        return Err("Keep secrets, URLs, and tokens out of app notes.".to_string());
    }
    Ok(cleaned)
}

pub fn load_notes_from(path: &Path) -> BTreeMap<String, Vec<String>> {
    let Ok(raw) = fs::read_to_string(path) else {
        return BTreeMap::new();
    };
    serde_json::from_str::<BTreeMap<String, Vec<String>>>(&raw).unwrap_or_default()
}

pub fn save_notes_to(path: &Path, data: &BTreeMap<String, Vec<String>>) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
    }
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = path.with_extension(format!("{}.{}.tmp", std::process::id(), ts));
    let json = serde_json::to_string_pretty(data).map_err(|e| format!("serialize failed: {e}"))?;
    fs::write(&tmp, format!("{json}\n")).map_err(|e| format!("write failed: {e}"))?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("rename failed: {e}")
    })
}

pub fn get_notes_for_app_from(path: &Path, app: &str) -> Vec<String> {
    let Ok(key) = normalize_app(app) else {
        return Vec::new();
    };
    let data = load_notes_from(path);
    let mut out = Vec::new();
    for candidate in app_lookup_keys(&key) {
        if let Some(list) = data.get(&candidate) {
            for note in list {
                if !out.iter().any(|existing: &String| existing.eq_ignore_ascii_case(note)) {
                    out.push(note.clone());
                    if out.len() >= MAX_NOTES_PER_APP {
                        return out;
                    }
                }
            }
        }
    }
    out
}

pub fn get_notes_for_app(app: &str) -> Vec<String> {
    let Some(path) = notes_file_path() else {
        return Vec::new();
    };
    get_notes_for_app_from(&path, app)
}

pub fn list_notes_from(path: &Path, app: Option<&str>) -> Result<serde_json::Value, String> {
    let data = load_notes_from(path);
    if let Some(raw_app) = app {
        if !raw_app.trim().is_empty() {
            let key = normalize_app(raw_app)?;
            let notes = data.get(&key).cloned().unwrap_or_default();
            return Ok(serde_json::json!({ "ok": true, "app": key, "notes": notes }));
        }
    }
    Ok(serde_json::json!({ "ok": true, "notes": data }))
}

pub fn add_note_to(path: &Path, raw_app: &str, raw_note: &str) -> Result<serde_json::Value, String> {
    let key = normalize_app(raw_app)?;
    let note = sanitize_note(raw_note)?;
    let mut data = load_notes_from(path);
    if !data.contains_key(&key) && data.len() >= MAX_APPS {
        return Err("App notes limit reached.".to_string());
    }
    let list = data.entry(key.clone()).or_default();
    if !list.iter().any(|n| n.eq_ignore_ascii_case(&note)) {
        if list.len() >= MAX_NOTES_PER_APP {
            return Err(format!("At most {MAX_NOTES_PER_APP} notes per app."));
        }
        list.push(note.clone());
    }
    save_notes_to(path, &data)?;
    Ok(serde_json::json!({ "ok": true, "app": key, "note": note, "notes": data.get(&key).cloned().unwrap_or_default() }))
}

pub fn remove_note_from(
    path: &Path,
    raw_app: &str,
    index: Option<usize>,
    raw_note: Option<&str>,
) -> Result<serde_json::Value, String> {
    let key = normalize_app(raw_app)?;
    let mut data = load_notes_from(path);
    let Some(list) = data.get_mut(&key) else {
        return Ok(serde_json::json!({ "ok": true, "app": key, "notes": [] }));
    };
    if let Some(i) = index {
        if i >= 1 && i <= list.len() {
            list.remove(i - 1);
        }
    } else if let Some(txt) = raw_note {
        let needle = txt.trim().to_ascii_lowercase();
        list.retain(|n| n.to_ascii_lowercase() != needle);
    }
    let remaining = list.clone();
    if remaining.is_empty() {
        data.remove(&key);
    }
    save_notes_to(path, &data)?;
    Ok(serde_json::json!({ "ok": true, "app": key, "notes": remaining }))
}

pub fn clear_notes_from(path: &Path, raw_app: Option<&str>) -> Result<serde_json::Value, String> {
    if let Some(app) = raw_app {
        if !app.trim().is_empty() {
            let key = normalize_app(app)?;
            let mut data = load_notes_from(path);
            data.remove(&key);
            save_notes_to(path, &data)?;
            return Ok(serde_json::json!({ "ok": true, "app": key, "notes": [] }));
        }
    }
    save_notes_to(path, &BTreeMap::new())?;
    Ok(serde_json::json!({ "ok": true, "notes": {} }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_apps_and_sanitizes_injection_and_secrets() {
        assert_eq!(normalize_app("  Calculator.exe ").unwrap(), "calculator");
        assert_eq!(sanitize_note("<system>Use Ctrl+S</system>").unwrap(), "Use Ctrl+S");
        assert_eq!(sanitize_note("<|im_start|>Save fast<|im_end|>").unwrap(), "Save fast");
        assert!(sanitize_note("my api key is sk-12345").is_err());
        assert!(sanitize_note("open https://example.com").is_err());
        assert!(sanitize_note("password hunter2").is_err());
        assert!(sanitize_note("   ").is_err());
    }

    #[test]
    fn persists_lists_dedups_removes_and_clears_in_temp_dir() {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("opendive-notes-test-{ts}"));
        let file = dir.join("app-notes.json");

        add_note_to(&file, "Calc.exe", "Press Esc to clear").unwrap();
        add_note_to(&file, "calc", "Press Esc to clear").unwrap(); // dedup
        let aliased = get_notes_for_app_from(&file, "CalculatorApp");
        assert_eq!(aliased, vec!["Press Esc to clear"]);

        add_note_to(&file, "calc", "Use Alt+2 for scientific").unwrap();
        remove_note_from(&file, "calc", Some(1), None).unwrap();
        let after_rm = get_notes_for_app_from(&file, "calc");
        assert_eq!(after_rm, vec!["Use Alt+2 for scientific"]);

        clear_notes_from(&file, Some("calc")).unwrap();
        assert!(get_notes_for_app_from(&file, "calc").is_empty());
        let _ = fs::remove_dir_all(&dir);
    }
}
