use serde::Serialize;
use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::c_void;
use std::time::Instant;
use windows::core::{BSTR, PWSTR};
use windows::Win32::Foundation::{BOOL, HWND, LPARAM, RECT};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::System::ProcessStatus::{
    K32EmptyWorkingSet, K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
};
use windows::Win32::System::Threading::{
    GetCurrentProcess, GetCurrentProcessId, OpenProcess, QueryFullProcessImageNameW,
    PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationCacheRequest, IUIAutomationElement,
    UIA_BoundingRectanglePropertyId, UIA_ButtonControlTypeId, UIA_CheckBoxControlTypeId,
    UIA_ClassNamePropertyId, UIA_ComboBoxControlTypeId, UIA_ControlTypePropertyId,
    UIA_EditControlTypeId, UIA_HyperlinkControlTypeId, UIA_IsEnabledPropertyId,
    UIA_IsOffscreenPropertyId, UIA_IsPasswordPropertyId, UIA_ListItemControlTypeId,
    UIA_MenuItemControlTypeId, UIA_NamePropertyId, UIA_ProcessIdPropertyId,
    UIA_RadioButtonControlTypeId, UIA_TabItemControlTypeId, UIA_TreeItemControlTypeId,
    UIA_WindowControlTypeId,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, FindWindowExW, GetClassNameW, GetForegroundWindow, GetWindowTextLengthW,
    GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowBounds {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VisibleWindow {
    pub app: String,
    pub title: String,
    pub foreground: bool,
    pub minimized: bool,
    pub bounds: WindowBounds,
    pub z_index: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeControl {
    pub role: String,
    pub name: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSnapshot {
    pub active_app: String,
    pub working_set_mb: f64,
    pub windows: Vec<VisibleWindow>,
    pub windows_ms: f64,
    pub controls: Vec<NativeControl>,
    pub controls_ms: f64,
    pub truncated: bool,
}

// Null-terminated UTF-16 "Windows.UI.Core.CoreWindow\0" to avoid per-call Vec allocation.
const CORE_WINDOW_CLASS_UTF16: &[u16] = &[
    b'W' as u16, b'i' as u16, b'n' as u16, b'd' as u16, b'o' as u16, b'w' as u16, b's' as u16,
    b'.' as u16, b'U' as u16, b'I' as u16, b'.' as u16, b'C' as u16, b'o' as u16, b'r' as u16,
    b'e' as u16, b'.' as u16, b'C' as u16, b'o' as u16, b'r' as u16, b'e' as u16, b'W' as u16,
    b'i' as u16, b'n' as u16, b'd' as u16, b'o' as u16, b'w' as u16, 0,
];

pub fn trim_working_set() {
    unsafe {
        let _ = K32EmptyWorkingSet(GetCurrentProcess());
    }
}

pub fn process_memory_mb() -> f64 {
    unsafe {
        let mut pmc = PROCESS_MEMORY_COUNTERS {
            cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
            ..Default::default()
        };
        let ok = K32GetProcessMemoryInfo(
            GetCurrentProcess(),
            &mut pmc,
            std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
        );
        if ok.as_bool() {
            ((pmc.WorkingSetSize as f64) / (1024.0 * 1024.0) * 10.0).round() / 10.0
        } else {
            0.0
        }
    }
}

fn process_name_for_pid(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 512];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len);
        let _ = windows::Win32::Foundation::CloseHandle(handle);
        if ok.is_err() || len == 0 {
            return None;
        }
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        let stem = std::path::Path::new(&full)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if stem.is_empty() {
            None
        } else {
            Some(stem)
        }
    }
}

fn class_name(hwnd: HWND) -> String {
    let mut buf = [0u16; 128];
    let n = unsafe { GetClassNameW(hwnd, &mut buf) };
    if n <= 0 {
        String::new()
    } else {
        String::from_utf16_lossy(&buf[..n as usize])
    }
}

fn resolve_real_pid(hwnd: HWND, known_pid: u32) -> u32 {
    let mut pid = known_pid;
    unsafe {
        if pid == 0 {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        if class_name(hwnd) == "ApplicationFrameWindow" {
            let child = FindWindowExW(
                hwnd,
                HWND::default(),
                windows::core::PCWSTR(CORE_WINDOW_CLASS_UTF16.as_ptr()),
                None,
            );
            if let Ok(ch) = child {
                if !ch.0.is_null() {
                    let mut cpid = 0u32;
                    GetWindowThreadProcessId(ch, Some(&mut cpid));
                    if cpid > 0 && cpid != pid {
                        return cpid;
                    }
                }
            }
        }
    }
    pid
}

fn window_title(hwnd: HWND) -> String {
    let len = unsafe { GetWindowTextLengthW(hwnd) };
    if len <= 0 {
        return String::new();
    }
    let cap = (len as usize).min(256);
    let mut buf = vec![0u16; cap + 1];
    let n = unsafe { GetWindowTextW(hwnd, &mut buf) };
    if n <= 0 {
        String::new()
    } else {
        let raw = String::from_utf16_lossy(&buf[..n as usize]);
        sanitize_label(&raw)
    }
}

pub fn front_app() -> String {
    unsafe {
        let fg = GetForegroundWindow();
        if fg.0.is_null() {
            return String::new();
        }
        let pid = resolve_real_pid(fg, 0);
        process_name_for_pid(pid).unwrap_or_default()
    }
}

struct EnumCtx {
    self_pid: u32,
    fg: HWND,
    rows: Vec<VisibleWindow>,
    pid_cache: HashMap<u32, Option<String>>,
}

unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = &mut *(lparam.0 as *mut EnumCtx);
    if !IsWindowVisible(hwnd).as_bool() {
        return BOOL(1);
    }
    let mut cloaked: u32 = 0;
    if DwmGetWindowAttribute(
        hwnd,
        DWMWA_CLOAKED,
        &mut cloaked as *mut u32 as *mut c_void,
        std::mem::size_of::<u32>() as u32,
    )
    .is_ok()
        && cloaked != 0
    {
        return BOOL(1);
    }
    let mut raw_pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut raw_pid));
    if raw_pid == 0 || raw_pid == ctx.self_pid {
        return BOOL(1);
    }
    let mut rect = RECT::default();
    if DwmGetWindowAttribute(
        hwnd,
        DWMWA_EXTENDED_FRAME_BOUNDS,
        &mut rect as *mut RECT as *mut c_void,
        std::mem::size_of::<RECT>() as u32,
    )
    .is_err()
    {
        return BOOL(1);
    }
    let w = rect.right - rect.left;
    let h = rect.bottom - rect.top;
    if w < 24 || h < 24 {
        return BOOL(1);
    }
    let pid = resolve_real_pid(hwnd, raw_pid);
    let app = match ctx.pid_cache.get(&pid) {
        Some(cached) => cached.clone(),
        None => {
            let resolved = process_name_for_pid(pid);
            ctx.pid_cache.insert(pid, resolved.clone());
            resolved
        }
    };
    let Some(app) = app else {
        return BOOL(1);
    };
    let lower_app = app.to_ascii_lowercase();
    let title = if ["1password", "bitwarden", "keepass", "lastpass"].contains(&lower_app.as_str()) {
        String::new()
    } else {
        window_title(hwnd)
    };
    ctx.rows.push(VisibleWindow {
        app,
        title,
        foreground: hwnd == ctx.fg,
        minimized: IsIconic(hwnd).as_bool(),
        bounds: WindowBounds {
            x: rect.left,
            y: rect.top,
            width: w,
            height: h,
        },
        z_index: 0,
    });
    if ctx.rows.len() >= 48 {
        return BOOL(0);
    }
    BOOL(1)
}

pub fn list_visible_windows() -> (Vec<VisibleWindow>, f64) {
    let start = Instant::now();
    let mut ctx = EnumCtx {
        self_pid: unsafe { GetCurrentProcessId() },
        fg: unsafe { GetForegroundWindow() },
        rows: Vec::new(),
        pid_cache: HashMap::new(),
    };
    unsafe {
        let _ = EnumWindows(Some(enum_proc), LPARAM(&mut ctx as *mut EnumCtx as isize));
    }
    let total = ctx.rows.len();
    for (i, row) in ctx.rows.iter_mut().enumerate() {
        row.z_index = total - i;
    }
    let ms = (start.elapsed().as_secs_f64() * 1000.0 * 10.0).round() / 10.0;
    (ctx.rows, ms)
}

pub fn role_for_control_type(control_type: i32) -> Option<&'static str> {
    match control_type {
        x if x == UIA_ButtonControlTypeId.0 => Some("button"),
        x if x == UIA_HyperlinkControlTypeId.0 => Some("link"),
        x if x == UIA_CheckBoxControlTypeId.0 => Some("checkbox"),
        x if x == UIA_TabItemControlTypeId.0 => Some("tab"),
        x if x == UIA_RadioButtonControlTypeId.0 => Some("radio"),
        x if x == UIA_MenuItemControlTypeId.0 => Some("menuitem"),
        x if x == UIA_EditControlTypeId.0 => Some("field"),
        x if x == UIA_ComboBoxControlTypeId.0 => Some("combobox"),
        x if x == UIA_ListItemControlTypeId.0 || x == UIA_TreeItemControlTypeId.0 => {
            Some("listitem")
        }
        _ => None,
    }
}

pub fn sanitize_label(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 200 {
        return String::new();
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("password")
        || lower.contains("passcode")
        || lower.contains("api key")
        || lower.contains("sk-")
        || lower.contains("bearer ")
        || trimmed.contains('@')
        || trimmed.contains("://")
    {
        return String::new();
    }
    trimmed
        .chars()
        .filter(|c| !c.is_control())
        .take(96)
        .collect::<String>()
        .trim()
        .to_string()
}

struct UiaSession {
    uia: IUIAutomation,
    walker: windows::Win32::UI::Accessibility::IUIAutomationTreeWalker,
    cache: IUIAutomationCacheRequest,
}

thread_local! {
    static UIA_SESSION: RefCell<Option<UiaSession>> = const { RefCell::new(None) };
}

unsafe fn get_uia_session() -> Option<(
    IUIAutomation,
    windows::Win32::UI::Accessibility::IUIAutomationTreeWalker,
    IUIAutomationCacheRequest,
)> {
    UIA_SESSION.with(|slot| {
        if let Some(ref s) = *slot.borrow() {
            return Some((s.uia.clone(), s.walker.clone(), s.cache.clone()));
        }
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let uia: IUIAutomation =
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
        let cache = uia.CreateCacheRequest().ok()?;
        for prop in [
            UIA_ControlTypePropertyId,
            UIA_NamePropertyId,
            UIA_BoundingRectanglePropertyId,
            UIA_IsEnabledPropertyId,
            UIA_IsOffscreenPropertyId,
            UIA_IsPasswordPropertyId,
            UIA_ProcessIdPropertyId,
            UIA_ClassNamePropertyId,
        ] {
            let _ = cache.AddProperty(prop);
        }
        let walker = uia.ControlViewWalker().ok()?;
        let result = (uia.clone(), walker.clone(), cache.clone());
        *slot.borrow_mut() = Some(UiaSession { uia, walker, cache });
        Some(result)
    })
}

unsafe fn walk_controls(
    walker: &windows::Win32::UI::Accessibility::IUIAutomationTreeWalker,
    cache: &IUIAutomationCacheRequest,
    node: &IUIAutomationElement,
    self_pid: i32,
    depth: usize,
    limit: usize,
    budget_nodes: &mut usize,
    start: Instant,
    out: &mut Vec<NativeControl>,
    truncated: &mut bool,
) {
    if out.len() >= limit || *budget_nodes == 0 || depth >= 24 || start.elapsed().as_millis() >= 250 {
        *truncated = true;
        return;
    }
    let Ok(first) = walker.GetFirstChildElementBuildCache(node, cache) else {
        return;
    };
    let mut cur = Some(first);
    while let Some(el) = cur {
        if out.len() >= limit || *budget_nodes == 0 || start.elapsed().as_millis() >= 250 {
            *truncated = true;
            return;
        }
        *budget_nodes -= 1;

        let pid = el.CachedProcessId().unwrap_or(0);
        let enabled = el.CachedIsEnabled().map(|b| b.as_bool()).unwrap_or(false);
        let offscreen = el.CachedIsOffscreen().map(|b| b.as_bool()).unwrap_or(true);
        let is_pw = el.CachedIsPassword().map(|b| b.as_bool()).unwrap_or(true);
        let ctype = el.CachedControlType().map(|c| c.0).unwrap_or(0);
        let is_core = if ctype == UIA_WindowControlTypeId.0 {
            let cls = el
                .CachedClassName()
                .unwrap_or_else(|_| BSTR::new())
                .to_string();
            cls == "Windows.UI.Core.CoreWindow"
        } else {
            false
        };

        if pid > 0 && pid != self_pid && enabled && !offscreen && !is_pw {
            if let Some(role) = role_for_control_type(ctype) {
                if let Ok(rect) = el.CachedBoundingRectangle() {
                    let w = rect.right - rect.left;
                    let h = rect.bottom - rect.top;
                    if w >= 4 && h >= 4 {
                        let name = sanitize_label(
                            &el.CachedName().unwrap_or_else(|_| BSTR::new()).to_string(),
                        );
                        if !name.is_empty() {
                            out.push(NativeControl {
                                role: role.to_string(),
                                name,
                                x: rect.left,
                                y: rect.top,
                                width: w,
                                height: h,
                            });
                        }
                    }
                }
            }
            if ctype != UIA_WindowControlTypeId.0 || is_core {
                walk_controls(
                    walker,
                    cache,
                    &el,
                    self_pid,
                    depth + 1,
                    limit,
                    budget_nodes,
                    start,
                    out,
                    truncated,
                );
            }
        }

        cur = walker.GetNextSiblingElementBuildCache(&el, cache).ok();
    }
}

pub fn snapshot_controls(limit: usize) -> (Vec<NativeControl>, f64, bool) {
    let start = Instant::now();
    let mut out = Vec::new();
    let mut truncated = false;
    unsafe {
        let fg = GetForegroundWindow();
        if fg.0.is_null() {
            return (out, 0.0, false);
        }
        let self_pid = GetCurrentProcessId() as i32;
        let Some((uia, walker, cache)) = get_uia_session() else {
            return (out, 0.0, false);
        };
        let Ok(root) = uia.ElementFromHandleBuildCache(fg, &cache) else {
            return (out, 0.0, false);
        };
        let mut budget_nodes = 320usize;
        walk_controls(
            &walker,
            &cache,
            &root,
            self_pid,
            0,
            limit,
            &mut budget_nodes,
            start,
            &mut out,
            &mut truncated,
        );
    }
    let ms = (start.elapsed().as_secs_f64() * 1000.0 * 10.0).round() / 10.0;
    (out, ms, truncated)
}

pub fn capture_snapshot(limit: usize) -> NativeSnapshot {
    let active_app = front_app();
    let (windows, windows_ms) = list_visible_windows();
    let (controls, controls_ms, truncated) = snapshot_controls(limit);
    let working_set_mb = process_memory_mb();
    NativeSnapshot {
        active_app,
        working_set_mb,
        windows,
        windows_ms,
        controls,
        controls_ms,
        truncated,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_expected_uia_roles() {
        assert_eq!(role_for_control_type(UIA_ButtonControlTypeId.0), Some("button"));
        assert_eq!(role_for_control_type(UIA_EditControlTypeId.0), Some("field"));
        assert_eq!(role_for_control_type(UIA_TabItemControlTypeId.0), Some("tab"));
        assert_eq!(role_for_control_type(UIA_WindowControlTypeId.0), None);
    }

    #[test]
    fn sanitizes_sensitive_labels() {
        assert_eq!(sanitize_label("  Save File  "), "Save File");
        assert_eq!(sanitize_label("user@example.com"), "");
        assert_eq!(sanitize_label("Password"), "");
        assert_eq!(sanitize_label("sk-123456"), "");
        assert_eq!(sanitize_label("https://secret.local"), "");
    }

    #[test]
    fn reads_positive_process_memory() {
        assert!(process_memory_mb() > 0.0);
    }
}
