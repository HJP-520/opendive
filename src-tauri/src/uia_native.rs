use serde::Serialize;
use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::ffi::c_void;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use windows::core::{BSTR, PWSTR};
use windows::Win32::Foundation::{BOOL, HWND, LPARAM, POINT, RECT};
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
    CUIAutomation, ExpandCollapseState_Collapsed, ExpandCollapseState_Expanded, IUIAutomation,
    IUIAutomationCacheRequest, IUIAutomationElement, IUIAutomationExpandCollapsePattern,
    IUIAutomationInvokePattern, IUIAutomationSelectionItemPattern, IUIAutomationTogglePattern,
    IUIAutomationValuePattern, ToggleState_Indeterminate, ToggleState_Off, ToggleState_On,
    UIA_BoundingRectanglePropertyId, UIA_ButtonControlTypeId, UIA_CheckBoxControlTypeId,
    UIA_ClassNamePropertyId, UIA_ComboBoxControlTypeId, UIA_ControlTypePropertyId,
    UIA_EditControlTypeId, UIA_ExpandCollapseExpandCollapseStatePropertyId,
    UIA_ExpandCollapsePatternId, UIA_GroupControlTypeId, UIA_HyperlinkControlTypeId,
    UIA_ImageControlTypeId, UIA_InvokePatternId, UIA_IsEnabledPropertyId,
    UIA_IsOffscreenPropertyId, UIA_IsPasswordPropertyId, UIA_ListControlTypeId,
    UIA_ListItemControlTypeId, UIA_MenuBarControlTypeId, UIA_MenuItemControlTypeId,
    UIA_NamePropertyId, UIA_PaneControlTypeId, UIA_ProcessIdPropertyId,
    UIA_RadioButtonControlTypeId, UIA_SelectionItemIsSelectedPropertyId,
    UIA_SelectionItemPatternId, UIA_TabControlTypeId, UIA_TabItemControlTypeId,
    UIA_TextControlTypeId, UIA_TogglePatternId, UIA_ToggleToggleStatePropertyId,
    UIA_ToolBarControlTypeId, UIA_TreeControlTypeId, UIA_TreeItemControlTypeId,
    UIA_ValuePatternId, UIA_WindowControlTypeId,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, FindWindowExW, GetAncestor, GetClassNameW, GetForegroundWindow,
    GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindow,
    IsWindowVisible, SetForegroundWindow, ShowWindow, GA_ROOT, SW_RESTORE,
};
use crate::input_native::{check_uipi_allowed, epoch_seq, monitor_bounds_for_window};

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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub control_id: Option<String>,
    pub role: String,
    pub name: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub nx: f64,
    pub ny: f64,
    pub left: f64,
    pub top: f64,
    pub w: f64,
    pub h: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct LeasedControl {
    pub control_id: String,
    pub role: String,
    pub name: String,
    pub control_type: i32,
    pub rect: RECT,
    pub nx: f64,
    pub ny: f64,
    pub left: f64,
    pub top: f64,
    pub w: f64,
    pub h: f64,
    pub hwnd: isize,
    pub epoch: u64,
    pub captured_at: Instant,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HeadlessOutcome {
    Invoked(&'static str),
    PointerFallback,
    Stale,
}

const MAX_LEASE_SESSIONS: usize = 16;
const MAX_LEASES_PER_SESSION: usize = 8;
const LEASE_TTL: Duration = Duration::from_secs(15);

static LEASE_COUNTER: AtomicU64 = AtomicU64::new(1);

fn next_lease_id() -> u64 {
    LEASE_COUNTER.fetch_add(1, Ordering::AcqRel)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlDiff {
    pub added: Vec<NativeControl>,
    pub removed: Vec<NativeControl>,
    pub moved: Vec<NativeControl>,
    pub unchanged_count: usize,
}

#[allow(dead_code)]
struct ControlLease {
    lease_id: u64,
    frame_id: Option<u64>,
    epoch: u64,
    captured_at: Instant,
    mode: String,
    truncated: bool,
    controls_vec: Vec<NativeControl>,
    controls: HashMap<String, LeasedControl>,
}

struct SessionLeaseRing {
    last_used: Instant,
    leases: VecDeque<ControlLease>,
}

static SESSION_LEASES: OnceLock<Mutex<HashMap<String, SessionLeaseRing>>> = OnceLock::new();

fn lease_store() -> &'static Mutex<HashMap<String, SessionLeaseRing>> {
    SESSION_LEASES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

fn normalize_rect(rect: RECT, monitor: (i32, i32, i32, i32)) -> (f64, f64, f64, f64, f64, f64) {
    let (mx, my, mw, mh) = monitor;
    let fw = mw.max(1) as f64;
    let fh = mh.max(1) as f64;
    let left = (((rect.left - mx) as f64) / fw * 1000.0).clamp(0.0, 1000.0);
    let top = (((rect.top - my) as f64) / fh * 1000.0).clamp(0.0, 1000.0);
    let w = (((rect.right - rect.left) as f64) / fw * 1000.0).clamp(0.0, 1000.0 - left);
    let h = (((rect.bottom - rect.top) as f64) / fh * 1000.0).clamp(0.0, 1000.0 - top);
    let nx = (left + w / 2.0).clamp(0.0, 1000.0);
    let ny = (top + h / 2.0).clamp(0.0, 1000.0);
    (round1(nx), round1(ny), round1(left), round1(top), round1(w), round1(h))
}

pub fn invalidate_session_leases(keep_session: &str) {
    if let Ok(mut map) = lease_store().lock() {
        for (id, ring) in map.iter_mut() {
            if id != keep_session {
                ring.leases.clear();
            }
        }
    }
}

pub fn invalidate_single_session_leases(session_id: &str) {
    if let Ok(mut map) = lease_store().lock() {
        map.remove(session_id);
    }
}

pub fn clear_all_leases() {
    if let Ok(mut map) = lease_store().lock() {
        map.clear();
    }
}

pub fn active_lease_session_count() -> usize {
    lease_store()
        .lock()
        .map(|m| m.values().filter(|r| !r.leases.is_empty()).count())
        .unwrap_or(0)
}

pub fn resolve_lease_checked(
    session_id: &str,
    control_id: &str,
    expected_epoch: u64,
    lease_id: Option<u64>,
    source_frame_id: Option<u64>,
) -> Result<LeasedControl, &'static str> {
    let map = lease_store().lock().map_err(|_| "missing")?;
    let ring = map.get(session_id).ok_or("missing")?;
    let lease = if let Some(lid) = lease_id {
        let found = ring
            .leases
            .iter()
            .rev()
            .find(|l| l.lease_id == lid)
            .ok_or("missing")?;
        if let (Some(lfid), Some(sfid)) = (found.frame_id, source_frame_id) {
            if lfid != sfid {
                return Err("frame_mismatch");
            }
        }
        found
    } else if let Some(sfid) = source_frame_id {
        ring.leases
            .iter()
            .rev()
            .find(|l| l.frame_id == Some(sfid))
            .ok_or("frame_mismatch")?
    } else {
        ring.leases.back().ok_or("missing")?
    };
    if lease.epoch != expected_epoch || lease.captured_at.elapsed() > LEASE_TTL {
        return Err("expired");
    }
    let item = lease.controls.get(control_id).ok_or("missing")?;
    if item.epoch != expected_epoch || item.captured_at.elapsed() > LEASE_TTL {
        return Err("expired");
    }
    Ok(item.clone())
}

pub fn resolve_lease(
    session_id: &str,
    control_id: &str,
    expected_epoch: u64,
) -> Option<LeasedControl> {
    resolve_lease_checked(session_id, control_id, expected_epoch, None, None).ok()
}

pub fn latest_controls_for_session(session_id: &str) -> Option<Vec<NativeControl>> {
    let map = lease_store().lock().ok()?;
    let ring = map.get(session_id)?;
    ring.leases.back().map(|l| l.controls_vec.clone())
}

pub fn diff_controls(prev: &[NativeControl], next: &[NativeControl]) -> ControlDiff {
    let mut prev_buckets: HashMap<(String, String), VecDeque<&NativeControl>> = HashMap::new();
    for c in prev {
        prev_buckets
            .entry((c.role.clone(), c.name.clone()))
            .or_default()
            .push_back(c);
    }
    let mut added = Vec::new();
    let mut moved = Vec::new();
    let mut unchanged_count = 0usize;
    for c in next {
        let key = (c.role.clone(), c.name.clone());
        if let Some(q) = prev_buckets.get_mut(&key) {
            if let Some(old) = q.pop_front() {
                if (old.nx - c.nx).abs() > 16.0 || (old.ny - c.ny).abs() > 16.0 {
                    moved.push(c.clone());
                } else {
                    unchanged_count += 1;
                }
                continue;
            }
        }
        added.push(c.clone());
    }
    let mut removed = Vec::new();
    for q in prev_buckets.into_values() {
        for c in q {
            removed.push(c.clone());
        }
    }
    ControlDiff {
        added,
        removed,
        moved,
        unchanged_count,
    }
}

fn save_session_lease(
    session_id: &str,
    epoch: u64,
    frame_id: Option<u64>,
    mode: &str,
    truncated: bool,
    controls_vec: Vec<NativeControl>,
    controls: HashMap<String, LeasedControl>,
) -> u64 {
    let lease_id = next_lease_id();
    if let Ok(mut map) = lease_store().lock() {
        let ring = map.entry(session_id.to_string()).or_insert_with(|| SessionLeaseRing {
            last_used: Instant::now(),
            leases: VecDeque::new(),
        });
        ring.last_used = Instant::now();
        ring.leases
            .retain(|l| l.captured_at.elapsed() <= LEASE_TTL);
        ring.leases.push_back(ControlLease {
            lease_id,
            frame_id,
            epoch,
            captured_at: Instant::now(),
            mode: mode.to_string(),
            truncated,
            controls_vec,
            controls,
        });
        while ring.leases.len() > MAX_LEASES_PER_SESSION {
            ring.leases.pop_front();
        }
        while map.len() > MAX_LEASE_SESSIONS {
            let oldest = map
                .iter()
                .min_by_key(|(_, v)| v.last_used)
                .map(|(k, _)| k.clone());
            if let Some(k) = oldest {
                map.remove(&k);
            } else {
                break;
            }
        }
    }
    lease_id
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

#[derive(Debug, Clone)]
pub struct WindowCandidate {
    pub hwnd: isize,
    pub app: String,
    pub title: String,
    #[allow(dead_code)]
    pub foreground: bool,
    pub minimized: bool,
}

struct MatchCtx {
    self_pid: u32,
    fg: HWND,
    query_lower: String,
    rows: Vec<WindowCandidate>,
    pid_cache: HashMap<u32, Option<String>>,
}

unsafe extern "system" fn match_enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = &mut *(lparam.0 as *mut MatchCtx);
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
    let title_lower = title.to_ascii_lowercase();
    if lower_app.contains(&ctx.query_lower) || title_lower.contains(&ctx.query_lower) {
        ctx.rows.push(WindowCandidate {
            hwnd: hwnd.0 as isize,
            app,
            title,
            foreground: hwnd == ctx.fg,
            minimized: IsIconic(hwnd).as_bool(),
        });
        if ctx.rows.len() >= 16 {
            return BOOL(0);
        }
    }
    BOOL(1)
}

pub fn match_visible_windows(query: &str) -> Vec<WindowCandidate> {
    let q = query.trim().to_ascii_lowercase();
    if q.is_empty() {
        return Vec::new();
    }
    let mut ctx = MatchCtx {
        self_pid: unsafe { GetCurrentProcessId() },
        fg: unsafe { GetForegroundWindow() },
        query_lower: q,
        rows: Vec::new(),
        pid_cache: HashMap::new(),
    };
    unsafe {
        let _ = EnumWindows(
            Some(match_enum_proc),
            LPARAM(&mut ctx as *mut MatchCtx as isize),
        );
    }
    ctx.rows
}

pub fn select_unique_window<'a>(
    candidates: &'a [WindowCandidate],
    query: &str,
) -> Result<&'a WindowCandidate, String> {
    let q = query.trim().to_ascii_lowercase();
    if candidates.is_empty() {
        return Err(format!("No visible window matched '{query}'."));
    }
    if candidates.len() == 1 {
        return Ok(&candidates[0]);
    }
    let exact: Vec<&WindowCandidate> = candidates
        .iter()
        .filter(|c| {
            c.app.to_ascii_lowercase() == q
                || (!c.title.is_empty() && c.title.to_ascii_lowercase() == q)
        })
        .collect();
    if exact.len() == 1 {
        return Ok(exact[0]);
    }
    let summary = candidates
        .iter()
        .take(4)
        .map(|c| c.app.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    Err(format!(
        "Ambiguous window match ({} candidates): {summary}",
        candidates.len()
    ))
}

pub fn focus_window_by_query(query: &str, expected_epoch: u64) -> Result<String, String> {
    if epoch_seq() != expected_epoch {
        return Err("Cancelled: epoch changed".to_string());
    }
    let candidates = match_visible_windows(query);
    let chosen = select_unique_window(&candidates, query)?;
    let hwnd = HWND(chosen.hwnd as *mut c_void);
    if hwnd.0.is_null() || !unsafe { IsWindow(hwnd).as_bool() } {
        return Err("Matched window is no longer valid.".to_string());
    }
    if !check_uipi_allowed(hwnd) {
        return Err("Target window runs at a higher integrity level.".to_string());
    }
    if epoch_seq() != expected_epoch {
        return Err("Cancelled: epoch changed".to_string());
    }
    unsafe {
        if chosen.minimized {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        if !SetForegroundWindow(hwnd).as_bool() {
            return Err(format!("Failed to focus window '{}'.", chosen.app));
        }
    }
    Ok(format!("focused:{}", chosen.app))
}

pub fn role_for_control_type_mode(
    control_type: i32,
    include_containers: bool,
) -> Option<&'static str> {
    if let Some(r) = role_for_control_type(control_type) {
        return Some(r);
    }
    if !include_containers {
        return None;
    }
    match control_type {
        x if x == UIA_PaneControlTypeId.0 => Some("pane"),
        x if x == UIA_ToolBarControlTypeId.0 => Some("toolbar"),
        x if x == UIA_MenuBarControlTypeId.0 => Some("menubar"),
        x if x == UIA_ListControlTypeId.0 => Some("list"),
        x if x == UIA_TabControlTypeId.0 => Some("tablist"),
        x if x == UIA_TreeControlTypeId.0 => Some("tree"),
        x if x == UIA_GroupControlTypeId.0 => Some("group"),
        _ => None,
    }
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
    if [
        "password",
        "passcode",
        "api key",
        "secret",
        "token",
        "sk-",
        "oc_sk_",
        "ghp_",
        "gho_",
        "aiza",
        "akia",
        "asia",
        "gsk_",
        "vck_",
        "private key",
        "bearer ",
        "密码",
        "口令",
        "验证码",
        "密钥",
    ]
    .iter()
    .any(|p| lower.contains(p))
        || trimmed.contains('@')
        || trimmed.contains("://")
    {
        return String::new();
    }
    let has_otp = lower.contains("otp") || lower.contains("2fa") || lower.contains("code");
    if has_otp {
        let mut run = 0usize;
        let chars: Vec<char> = trimmed.chars().collect();
        for (i, &c) in chars.iter().enumerate() {
            if c.is_ascii_digit() {
                run += 1;
                let next_digit = chars.get(i + 1).map(|n| n.is_ascii_digit()).unwrap_or(false);
                if run == 6 && !next_digit {
                    return String::new();
                }
            } else {
                run = 0;
            }
        }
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
        let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
        // Accept S_OK (0), S_FALSE (1), or RPC_E_CHANGED_MODE (thread already STA).
        if hr.is_err() && hr.0 != 0x80010106u32 as i32 {
            return None;
        }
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
            UIA_ToggleToggleStatePropertyId,
            UIA_ExpandCollapseExpandCollapseStatePropertyId,
            UIA_SelectionItemIsSelectedPropertyId,
        ] {
            let _ = cache.AddProperty(prop);
        }
        for pat in [
            UIA_TogglePatternId,
            UIA_ExpandCollapsePatternId,
            UIA_SelectionItemPatternId,
        ] {
            let _ = cache.AddPattern(pat);
        }
        let walker = uia.ControlViewWalker().ok()?;
        let result = (uia.clone(), walker.clone(), cache.clone());
        *slot.borrow_mut() = Some(UiaSession { uia, walker, cache });
        Some(result)
    })
}

unsafe fn extract_cached_state(el: &IUIAutomationElement, role: &str) -> Option<String> {
    if role == "checkbox" {
        if let Ok(pat) = el.GetCachedPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) {
            if let Ok(ts) = pat.CachedToggleState() {
                if ts == ToggleState_On {
                    return Some("checked".to_string());
                }
                if ts == ToggleState_Off {
                    return Some("unchecked".to_string());
                }
                if ts == ToggleState_Indeterminate {
                    return Some("indeterminate".to_string());
                }
            }
        }
    }
    if matches!(role, "tab" | "radio" | "listitem") {
        if let Ok(pat) =
            el.GetCachedPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)
        {
            if let Ok(sel) = pat.CachedIsSelected() {
                if sel.as_bool() {
                    return Some("selected".to_string());
                }
            }
        }
    }
    if matches!(role, "combobox" | "menuitem" | "button") {
        if let Ok(pat) =
            el.GetCachedPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId)
        {
            if let Ok(es) = pat.CachedExpandCollapseState() {
                if es == ExpandCollapseState_Expanded {
                    return Some("expanded".to_string());
                }
                if es == ExpandCollapseState_Collapsed {
                    return Some("collapsed".to_string());
                }
            }
        }
    }
    None
}

unsafe fn walk_controls(
    walker: &windows::Win32::UI::Accessibility::IUIAutomationTreeWalker,
    cache: &IUIAutomationCacheRequest,
    node: &IUIAutomationElement,
    self_pid: i32,
    fg_hwnd: isize,
    monitor: (i32, i32, i32, i32),
    epoch: u64,
    include_containers: bool,
    depth: usize,
    limit: usize,
    budget_nodes: &mut usize,
    start: Instant,
    out: &mut Vec<NativeControl>,
    leased: &mut Option<HashMap<String, LeasedControl>>,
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
            if let Some(role) = role_for_control_type_mode(ctype, include_containers) {
                if let Ok(rect) = el.CachedBoundingRectangle() {
                    let w = rect.right - rect.left;
                    let h = rect.bottom - rect.top;
                    if w >= 4 && h >= 4 {
                        let name = sanitize_label(
                            &el.CachedName().unwrap_or_else(|_| BSTR::new()).to_string(),
                        );
                        if !name.is_empty() {
                            let (nx, ny, left, top, nw, nh) = normalize_rect(rect, monitor);
                            let control_id = if let Some(ref mut map) = leased {
                                let id = format!("c{}", out.len() + 1);
                                map.insert(
                                    id.clone(),
                                    LeasedControl {
                                        control_id: id.clone(),
                                        role: role.to_string(),
                                        name: name.clone(),
                                        control_type: ctype,
                                        rect,
                                        nx,
                                        ny,
                                        left,
                                        top,
                                        w: nw,
                                        h: nh,
                                        hwnd: fg_hwnd,
                                        epoch,
                                        captured_at: Instant::now(),
                                    },
                                );
                                Some(id)
                            } else {
                                None
                            };
                            out.push(NativeControl {
                                control_id,
                                role: role.to_string(),
                                name,
                                x: rect.left,
                                y: rect.top,
                                width: w,
                                height: h,
                                nx,
                                ny,
                                left,
                                top,
                                w: nw,
                                h: nh,
                                state: extract_cached_state(&el, role),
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
                    fg_hwnd,
                    monitor,
                    epoch,
                    include_containers,
                    depth + 1,
                    limit,
                    budget_nodes,
                    start,
                    out,
                    leased,
                    truncated,
                );
            }
        }

        cur = walker.GetNextSiblingElementBuildCache(&el, cache).ok();
    }
}

fn control_priority(role: &str) -> u8 {
    match role {
        "button" | "field" | "combobox" | "checkbox" | "tab" | "radio" | "menuitem" | "link" => 0,
        "listitem" => 1,
        _ => 2,
    }
}

#[allow(dead_code)]
pub fn merge_adjacent_word_nodes(controls: Vec<NativeControl>) -> Vec<NativeControl> {
    let mut out: Vec<NativeControl> = Vec::with_capacity(controls.len());
    for cur in controls {
        let merge_with_prev = if let Some(prev) = out.last() {
            prev.role == "link"
                && cur.role == "link"
                && !prev.name.is_empty()
                && !cur.name.is_empty()
                && prev.name.len() + 1 + cur.name.len() <= 80
                && (prev.ny - cur.ny).abs() <= 6.0
                && (cur.left - (prev.left + prev.w)) >= -2.0
                && (cur.left - (prev.left + prev.w)) <= 14.0
        } else {
            false
        };
        if merge_with_prev {
            if let Some(prev) = out.last_mut() {
                let left = prev.left.min(cur.left);
                let top = prev.top.min(cur.top);
                let right = (prev.left + prev.w).max(cur.left + cur.w);
                let bottom = (prev.top + prev.h).max(cur.top + cur.h);
                let x = prev.x.min(cur.x);
                let y = prev.y.min(cur.y);
                let px_right = (prev.x + prev.width).max(cur.x + cur.width);
                let px_bottom = (prev.y + prev.height).max(cur.y + cur.height);
                prev.name = format!("{} {}", prev.name, cur.name);
                prev.x = x;
                prev.y = y;
                prev.width = (px_right - x).max(1);
                prev.height = (px_bottom - y).max(1);
                prev.left = round1(left);
                prev.top = round1(top);
                prev.w = round1(right - left);
                prev.h = round1(bottom - top);
                prev.nx = round1(left + (right - left) / 2.0);
                prev.ny = round1(top + (bottom - top) / 2.0);
            }
        } else {
            out.push(cur);
        }
    }
    out
}

#[allow(dead_code)]
pub fn prioritize_controls(controls: &mut [NativeControl]) {
    controls.sort_by_key(|c| control_priority(&c.role));
}

pub fn filter_controls(controls: &[NativeControl], query: &str) -> Vec<NativeControl> {
    let tokens: Vec<String> = query
        .trim()
        .split_whitespace()
        .map(|s| s.to_ascii_lowercase())
        .collect();
    if tokens.is_empty() {
        return controls.to_vec();
    }
    controls
        .iter()
        .filter(|c| {
            let role_l = c.role.to_ascii_lowercase();
            let name_l = c.name.to_lowercase();
            let state_l = c.state.as_deref().unwrap_or("").to_ascii_lowercase();
            tokens.iter().all(|tok| {
                if let Some(raw_role) = tok.strip_prefix("role:") {
                    let target = match raw_role {
                        "btn" => "button",
                        "chk" => "checkbox",
                        "input" => "field",
                        "menu" => "menuitem",
                        "combo" => "combobox",
                        "item" => "listitem",
                        other => other,
                    };
                    role_l == target || role_l.starts_with(target)
                } else if let Some(target_state) = tok.strip_prefix("state:") {
                    state_l == target_state
                } else {
                    name_l.contains(tok) || role_l.contains(tok) || state_l.contains(tok)
                }
            })
        })
        .cloned()
        .collect()
}

pub fn format_compact_controls(controls: &[NativeControl]) -> String {
    let mut lines = Vec::with_capacity(controls.len());
    for (i, c) in controls.iter().enumerate() {
        let short_role = match c.role.as_str() {
            "button" => "btn",
            "checkbox" => "chk",
            "menuitem" => "menu",
            "listitem" => "item",
            "combobox" => "combo",
            "field" => "input",
            other => other,
        };
        let fallback_id = format!("c{}", i + 1);
        let id = c.control_id.as_deref().unwrap_or(&fallback_id);
        let label = c.name.replace('"', "'");
        let state_part = match c.state.as_deref() {
            Some(st) if !st.is_empty() => format!(" ({st})"),
            _ => String::new(),
        };
        lines.push(format!(
            "{id} [{short_role}] \"{label}\"{state_part} @({},{})",
            c.nx.round() as i32,
            c.ny.round() as i32
        ));
    }
    lines.join("\n")
}

pub fn snapshot_controls_for_session(
    session_id: &str,
    limit: usize,
    epoch: u64,
    frame_id: Option<u64>,
    include_containers: bool,
) -> (Vec<NativeControl>, f64, bool, u64) {
    snapshot_controls_inner(Some(session_id), limit, epoch, frame_id, include_containers)
}

pub fn snapshot_controls(limit: usize) -> (Vec<NativeControl>, f64, bool) {
    let (controls, ms, truncated, _) = snapshot_controls_inner(None, limit, 0, None, false);
    (controls, ms, truncated)
}

pub fn probe_controls(limit: usize, include_containers: bool) -> Vec<NativeControl> {
    snapshot_controls_inner(None, limit, 0, None, include_containers).0
}

fn snapshot_controls_inner(
    session_id: Option<&str>,
    limit: usize,
    epoch: u64,
    frame_id: Option<u64>,
    include_containers: bool,
) -> (Vec<NativeControl>, f64, bool, u64) {
    let start = Instant::now();
    let mut raw_out = Vec::new();
    let mut truncated = false;
    let mut raw_leased: Option<HashMap<String, LeasedControl>> = session_id.map(|_| HashMap::new());
    let collect_limit = limit.saturating_mul(2).min(192);
    unsafe {
        let fg = GetForegroundWindow();
        if fg.0.is_null() {
            return (raw_out, 0.0, false, 0);
        }
        let monitor = monitor_bounds_for_window(fg);
        let self_pid = GetCurrentProcessId() as i32;
        let Some((uia, walker, cache)) = get_uia_session() else {
            return (raw_out, 0.0, false, 0);
        };
        let Ok(root) = uia.ElementFromHandleBuildCache(fg, &cache) else {
            return (raw_out, 0.0, false, 0);
        };
        let mut budget_nodes = 320usize;
        walk_controls(
            &walker,
            &cache,
            &root,
            self_pid,
            fg.0 as isize,
            monitor,
            epoch,
            include_containers,
            0,
            collect_limit,
            &mut budget_nodes,
            start,
            &mut raw_out,
            &mut raw_leased,
            &mut truncated,
        );
    }
    // Pair raw controls with their leased metadata, merge adjacent word links,
    // prioritize interactive elements before structural containers, then assign c1..cN.
    let mut paired: Vec<(NativeControl, Option<LeasedControl>)> = raw_out
        .into_iter()
        .map(|ctrl| {
            let meta = raw_leased
                .as_mut()
                .and_then(|m| ctrl.control_id.as_deref().and_then(|k| m.remove(k)));
            (ctrl, meta)
        })
        .collect();
    let mut merged: Vec<(NativeControl, Option<LeasedControl>)> = Vec::with_capacity(paired.len());
    for (cur, meta) in paired.drain(..) {
        let can_merge = if let Some((prev, _)) = merged.last() {
            prev.role == "link"
                && cur.role == "link"
                && !prev.name.is_empty()
                && !cur.name.is_empty()
                && prev.name.len() + 1 + cur.name.len() <= 80
                && (prev.ny - cur.ny).abs() <= 6.0
                && (cur.left - (prev.left + prev.w)) >= -2.0
                && (cur.left - (prev.left + prev.w)) <= 14.0
        } else {
            false
        };
        if can_merge {
            if let Some((prev, prev_meta)) = merged.last_mut() {
                let left = prev.left.min(cur.left);
                let top = prev.top.min(cur.top);
                let right = (prev.left + prev.w).max(cur.left + cur.w);
                let bottom = (prev.top + prev.h).max(cur.top + cur.h);
                prev.name = format!("{} {}", prev.name, cur.name);
                prev.left = round1(left);
                prev.top = round1(top);
                prev.w = round1(right - left);
                prev.h = round1(bottom - top);
                prev.nx = round1(left + (right - left) / 2.0);
                prev.ny = round1(top + (bottom - top) / 2.0);
                if let Some(pm) = prev_meta.as_mut() {
                    pm.name = prev.name.clone();
                    pm.left = prev.left;
                    pm.top = prev.top;
                    pm.w = prev.w;
                    pm.h = prev.h;
                    pm.nx = prev.nx;
                    pm.ny = prev.ny;
                    pm.rect = RECT {
                        left: pm.rect.left.min(cur.x),
                        top: pm.rect.top.min(cur.y),
                        right: pm.rect.right.max(cur.x + cur.width),
                        bottom: pm.rect.bottom.max(cur.y + cur.height),
                    };
                }
            }
        } else {
            merged.push((cur, meta));
        }
    }
    merged.sort_by_key(|(c, _)| control_priority(&c.role));
    if merged.len() > limit {
        truncated = true;
        merged.truncate(limit);
    }
    let mut out = Vec::with_capacity(merged.len());
    let mut final_lease_map = session_id.map(|_| HashMap::new());
    for (idx, (mut ctrl, meta)) in merged.into_iter().enumerate() {
        let id = format!("c{}", idx + 1);
        if let (Some(ref mut map), Some(mut m)) = (final_lease_map.as_mut(), meta) {
            m.control_id = id.clone();
            map.insert(id.clone(), m);
            ctrl.control_id = Some(id);
        } else {
            ctrl.control_id = None;
        }
        out.push(ctrl);
    }
    let mode = if include_containers {
        "skeleton"
    } else {
        "interactive"
    };
    let lease_id = if let (Some(sid), Some(map)) = (session_id, final_lease_map) {
        save_session_lease(sid, epoch, frame_id, mode, truncated, out.clone(), map)
    } else {
        0
    };
    let ms = (start.elapsed().as_secs_f64() * 1000.0 * 10.0).round() / 10.0;
    (out, ms, truncated, lease_id)
}

/// Single-point UIA probe for local cost classification of raw coordinate clicks.
/// Returns `(role, raw_name)` strictly for in-process safety checks (never sent over IPC).
pub fn probe_control_at(nx: f64, ny: f64, monitor: (i32, i32, i32, i32)) -> Option<(String, String)> {
    let (mx, my, mw, mh) = monitor;
    if mw <= 0 || mh <= 0 || !nx.is_finite() || !ny.is_finite() {
        return None;
    }
    let px = mx + ((nx.clamp(0.0, 1000.0) / 1000.0) * (mw as f64)).round() as i32;
    let py = my + ((ny.clamp(0.0, 1000.0) / 1000.0) * (mh as f64)).round() as i32;
    unsafe {
        let (uia, _walker, cache) = get_uia_session()?;
        let el = uia
            .ElementFromPointBuildCache(POINT { x: px, y: py }, &cache)
            .ok()?;
        let is_pw = el.CachedIsPassword().map(|b| b.as_bool()).unwrap_or(false);
        if is_pw {
            return Some(("password".to_string(), "password".to_string()));
        }
        let ctype = el.CachedControlType().map(|c| c.0).unwrap_or(0);
        let role = role_for_control_type(ctype).unwrap_or("").to_string();
        let name = el
            .CachedName()
            .unwrap_or_else(|_| BSTR::new())
            .to_string();
        if role.is_empty() && name.trim().is_empty() {
            return None;
        }
        Some((role, name))
    }
}

pub fn lease_rect_matches(expected: RECT, live: RECT, tol_px: i32) -> bool {
    (live.left - expected.left).abs() <= tol_px
        && (live.top - expected.top).abs() <= tol_px
        && (live.right - expected.right).abs() <= tol_px
        && (live.bottom - expected.bottom).abs() <= tol_px
}

unsafe fn match_element_at_lease(target: &LeasedControl) -> Option<IUIAutomationElement> {
    let hwnd = HWND(target.hwnd as *mut c_void);
    if hwnd.0.is_null() || !IsWindow(hwnd).as_bool() {
        return None;
    }
    let (uia, walker, cache) = get_uia_session()?;
    let cx = (target.rect.left + target.rect.right) / 2;
    let cy = (target.rect.top + target.rect.bottom) / 2;
    let mut expected_pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut expected_pid));
    let mut el = uia
        .ElementFromPointBuildCache(POINT { x: cx, y: cy }, &cache)
        .ok()?;
    for _ in 0..4 {
        let root_hwnd = GetAncestor(hwnd, GA_ROOT);
        if root_hwnd.0.is_null() {
            return None;
        }
        let ctype = el.CachedControlType().map(|c| c.0).unwrap_or(0);
        if ctype == target.control_type {
            if let Ok(r) = el.CachedBoundingRectangle() {
                if lease_rect_matches(target.rect, r, 4) {
                    let enabled = el.CachedIsEnabled().map(|b| b.as_bool()).unwrap_or(false);
                    let is_pw = el.CachedIsPassword().map(|b| b.as_bool()).unwrap_or(true);
                    let el_pid = el.CachedProcessId().unwrap_or(0) as u32;
                    if !enabled || is_pw {
                        return None;
                    }
                    if expected_pid > 0 && el_pid > 0 && el_pid != expected_pid {
                        // Allow UWP CoreWindow child PID mismatch only if parent is ApplicationFrameWindow.
                        if class_name(hwnd) != "ApplicationFrameWindow" {
                            return None;
                        }
                    }
                    if !target.name.is_empty() {
                        let live_name = sanitize_label(
                            &el.CachedName().unwrap_or_else(|_| BSTR::new()).to_string(),
                        );
                        if !live_name.is_empty() && live_name != target.name {
                            return None;
                        }
                    }
                    return Some(el);
                }
            }
        }
        if ctype != UIA_TextControlTypeId.0
            && ctype != UIA_ImageControlTypeId.0
            && ctype != UIA_GroupControlTypeId.0
        {
            break;
        }
        match walker.GetParentElementBuildCache(&el, &cache) {
            Ok(p) => el = p,
            Err(_) => break,
        }
    }
    None
}

pub fn headless_click_leased(target: &LeasedControl, expected_epoch: u64) -> HeadlessOutcome {
    if epoch_seq() != expected_epoch
        || target.epoch != expected_epoch
        || target.captured_at.elapsed() > LEASE_TTL
    {
        return HeadlessOutcome::Stale;
    }
    unsafe {
        let Some(el) = match_element_at_lease(target) else {
            return HeadlessOutcome::PointerFallback;
        };
        if epoch_seq() != expected_epoch {
            return HeadlessOutcome::Stale;
        }
        if let Ok(pat) = el.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) {
            if pat.Invoke().is_ok() {
                return HeadlessOutcome::Invoked("invoke");
            }
        }
        if let Ok(pat) = el.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) {
            if pat.Toggle().is_ok() {
                return HeadlessOutcome::Invoked("toggle");
            }
        }
        if let Ok(pat) =
            el.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)
        {
            if pat.Select().is_ok() {
                return HeadlessOutcome::Invoked("select");
            }
        }
        if let Ok(pat) =
            el.GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId)
        {
            if let Ok(state) = pat.CurrentExpandCollapseState() {
                let res = if state == ExpandCollapseState_Collapsed {
                    pat.Expand()
                } else {
                    pat.Collapse()
                };
                if res.is_ok() {
                    return HeadlessOutcome::Invoked("expand_collapse");
                }
            }
        }
        HeadlessOutcome::PointerFallback
    }
}

#[allow(dead_code)]
pub fn headless_click(
    session_id: &str,
    control_id: &str,
    expected_epoch: u64,
) -> HeadlessOutcome {
    let Some(target) = resolve_lease(session_id, control_id, expected_epoch) else {
        return HeadlessOutcome::Stale;
    };
    headless_click_leased(&target, expected_epoch)
}

pub fn headless_set_value_leased(
    target: &LeasedControl,
    text: &str,
    expected_epoch: u64,
) -> HeadlessOutcome {
    if epoch_seq() != expected_epoch
        || target.epoch != expected_epoch
        || target.captured_at.elapsed() > LEASE_TTL
    {
        return HeadlessOutcome::Stale;
    }
    unsafe {
        let Some(el) = match_element_at_lease(target) else {
            return HeadlessOutcome::PointerFallback;
        };
        let Ok(pat) = el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) else {
            return HeadlessOutcome::PointerFallback;
        };
        if pat.CurrentIsReadOnly().map(|b| b.as_bool()).unwrap_or(true) {
            return HeadlessOutcome::PointerFallback;
        }
        if epoch_seq() != expected_epoch {
            return HeadlessOutcome::Stale;
        }
        if pat.SetValue(&BSTR::from(text)).is_ok() {
            HeadlessOutcome::Invoked("value_set")
        } else {
            HeadlessOutcome::PointerFallback
        }
    }
}

#[allow(dead_code)]
pub fn headless_set_value(
    session_id: &str,
    control_id: &str,
    text: &str,
    expected_epoch: u64,
) -> HeadlessOutcome {
    let Some(target) = resolve_lease(session_id, control_id, expected_epoch) else {
        return HeadlessOutcome::Stale;
    };
    headless_set_value_leased(&target, text, expected_epoch)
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

    #[test]
    fn ring_lease_store_evicts_and_checks_frame_mismatch() {
        let make_ctrl = |id: &str, name: &str, epoch: u64| {
            let mut m = HashMap::new();
            m.insert(
                id.to_string(),
                LeasedControl {
                    control_id: id.to_string(),
                    role: "button".to_string(),
                    name: name.to_string(),
                    control_type: UIA_ButtonControlTypeId.0,
                    rect: RECT { left: 10, top: 10, right: 60, bottom: 40 },
                    nx: 35.0,
                    ny: 25.0,
                    left: 10.0,
                    top: 10.0,
                    w: 50.0,
                    h: 30.0,
                    hwnd: 0,
                    epoch,
                    captured_at: Instant::now(),
                },
            );
            m
        };
        let sid_a = "ring-test-a";
        let sid_b = "ring-test-b";
        let mut last_id = 0u64;
        for i in 1..=(MAX_LEASES_PER_SESSION + 2) {
            let lid = save_session_lease(
                sid_a,
                10,
                Some(i as u64),
                "interactive",
                false,
                Vec::new(),
                make_ctrl("c1", &format!("Btn{i}"), 10),
            );
            assert!(lid > last_id);
            last_id = lid;
        }
        let lid_b = save_session_lease(
            sid_b,
            10,
            Some(99),
            "skeleton",
            false,
            Vec::new(),
            make_ctrl("c1", "Other", 10),
        );
        assert!(lid_b > last_id);

        // Latest lease matches frame 10; frame 11 mismatches.
        let ok = resolve_lease_checked(sid_a, "c1", 10, Some(last_id), Some(10));
        assert!(ok.is_ok());
        assert_eq!(ok.unwrap().name, "Btn10");
        assert_eq!(
            resolve_lease_checked(sid_a, "c1", 10, Some(last_id), Some(999)).unwrap_err(),
            "frame_mismatch"
        );
        assert_eq!(
            resolve_lease_checked(sid_a, "c1", 11, Some(last_id), Some(10)).unwrap_err(),
            "expired"
        );

        // Invalidating others clears sid_b while keeping sid_a.
        invalidate_session_leases(sid_a);
        assert!(resolve_lease_checked(sid_a, "c1", 10, Some(last_id), Some(10)).is_ok());
        assert_eq!(
            resolve_lease_checked(sid_b, "c1", 10, Some(lid_b), Some(99)).unwrap_err(),
            "missing"
        );

        // Skeleton mode exposes container roles while interactive mode hides them.
        assert_eq!(role_for_control_type_mode(UIA_ToolBarControlTypeId.0, false), None);
        assert_eq!(
            role_for_control_type_mode(UIA_ToolBarControlTypeId.0, true),
            Some("toolbar")
        );
    }

    #[test]
    fn merges_word_links_prioritizes_controls_and_formats_compact() {
        let mk = |role: &str, name: &str, left: f64, w: f64, top: f64| NativeControl {
            control_id: None,
            role: role.to_string(),
            name: name.to_string(),
            x: left as i32,
            y: top as i32,
            width: w as i32,
            height: 20,
            nx: left + w / 2.0,
            ny: top + 10.0,
            left,
            top,
            w,
            h: 20.0,
            state: None,
        };
        let merged = merge_adjacent_word_nodes(vec![
            mk("link", "Open", 10.0, 30.0, 40.0),
            mk("link", "Docs", 44.0, 32.0, 40.0),
            mk("button", "Save", 120.0, 50.0, 40.0),
        ]);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].name, "Open Docs");
        assert!((merged[0].w - 66.0).abs() < 0.2);

        let mut list = vec![
            mk("pane", "Main", 0.0, 200.0, 0.0),
            mk("listitem", "Row 1", 0.0, 100.0, 20.0),
            mk("button", "OK", 10.0, 40.0, 60.0),
        ];
        prioritize_controls(&mut list);
        assert_eq!(list[0].role, "button");
        assert_eq!(list[1].role, "listitem");
        assert_eq!(list[2].role, "pane");

        list[0].control_id = Some("c1".to_string());
        let compact = format_compact_controls(&list[..1]);
        assert_eq!(compact, "c1 [btn] \"OK\" @(30,70)");
    }

    #[test]
    fn diffs_control_snapshots_cleanly() {
        let mk = |role: &str, name: &str, nx: f64, ny: f64| NativeControl {
            control_id: None,
            role: role.to_string(),
            name: name.to_string(),
            x: 0,
            y: 0,
            width: 40,
            height: 20,
            nx,
            ny,
            left: nx - 20.0,
            top: ny - 10.0,
            w: 40.0,
            h: 20.0,
            state: None,
        };
        let prev = vec![
            mk("button", "Stay", 100.0, 100.0),
            mk("button", "Move", 200.0, 100.0),
            mk("button", "Gone", 300.0, 100.0),
        ];
        let next = vec![
            mk("button", "Stay", 104.0, 102.0),
            mk("button", "Move", 400.0, 100.0),
            mk("button", "New", 500.0, 100.0),
        ];
        let diff = diff_controls(&prev, &next);
        assert_eq!(diff.unchanged_count, 1);
        assert_eq!(diff.moved.len(), 1);
        assert_eq!(diff.moved[0].name, "Move");
        assert_eq!(diff.added.len(), 1);
        assert_eq!(diff.added[0].name, "New");
        assert_eq!(diff.removed.len(), 1);
        assert_eq!(diff.removed[0].name, "Gone");
    }

    #[test]
    fn select_unique_window_handles_empty_exact_and_ambiguous() {
        let mk = |hwnd: isize, app: &str, title: &str| WindowCandidate {
            hwnd,
            app: app.to_string(),
            title: title.to_string(),
            foreground: false,
            minimized: false,
        };
        assert!(select_unique_window(&[], "code").is_err());

        let one = vec![mk(1, "Code", "main.rs")];
        assert_eq!(select_unique_window(&one, "code").unwrap().hwnd, 1);

        let two_exact = vec![
            mk(1, "Code", "workspace"),
            mk(2, "CodeHelper", "Code helper window"),
        ];
        assert_eq!(select_unique_window(&two_exact, "code").unwrap().hwnd, 1);

        let two_ambig = vec![
            mk(1, "Chrome", "Docs Tab 1"),
            mk(2, "Chrome", "Docs Tab 2"),
        ];
        assert!(select_unique_window(&two_ambig, "chrome")
            .unwrap_err()
            .contains("Ambiguous"));
    }

    #[test]
    fn filters_controls_by_role_state_and_keywords_and_formats_state_compactly() {
        let mk = |id: &str, role: &str, name: &str, state: Option<&str>, nx: f64, ny: f64| {
            NativeControl {
                control_id: Some(id.to_string()),
                role: role.to_string(),
                name: name.to_string(),
                x: 0,
                y: 0,
                width: 40,
                height: 20,
                nx,
                ny,
                left: nx - 20.0,
                top: ny - 10.0,
                w: 40.0,
                h: 20.0,
                state: state.map(String::from),
            }
        };
        let list = vec![
            mk("c1", "checkbox", "Auto Save", Some("checked"), 100.0, 50.0),
            mk("c2", "checkbox", "Word Wrap", Some("unchecked"), 100.0, 80.0),
            mk("c3", "button", "Save Project", None, 200.0, 50.0),
            mk("c4", "tab", "Settings", Some("selected"), 300.0, 20.0),
        ];
        assert_eq!(filter_controls(&list, "").len(), 4);
        let checked = filter_controls(&list, "role:chk state:checked save");
        assert_eq!(checked.len(), 1);
        assert_eq!(checked[0].control_id.as_deref(), Some("c1"));
        assert_eq!(
            format_compact_controls(&checked),
            "c1 [chk] \"Auto Save\" (checked) @(100,50)"
        );
        let btns = filter_controls(&list, "role:btn project");
        assert_eq!(btns.len(), 1);
        assert_eq!(btns[0].control_id.as_deref(), Some("c3"));
        assert!(filter_controls(&list, "role:btn checked").is_empty());
    }

    #[test]
    fn lease_rect_matches_checks_tolerance_and_headless_rejects_stale_epoch() {
        let r = RECT {
            left: 100,
            top: 200,
            right: 220,
            bottom: 240,
        };
        assert!(lease_rect_matches(
            r,
            RECT {
                left: 104,
                top: 196,
                right: 218,
                bottom: 244,
            },
            4
        ));
        assert!(!lease_rect_matches(
            r,
            RECT {
                left: 105,
                top: 200,
                right: 220,
                bottom: 240,
            },
            4
        ));
        let cur = epoch_seq();
        let stale = LeasedControl {
            control_id: "c1".to_string(),
            role: "button".to_string(),
            name: "Save".to_string(),
            control_type: 50000,
            rect: r,
            nx: 100.0,
            ny: 100.0,
            left: 80.0,
            top: 80.0,
            w: 40.0,
            h: 40.0,
            hwnd: 0,
            epoch: cur.wrapping_add(999),
            captured_at: Instant::now(),
        };
        assert_eq!(headless_click_leased(&stale, cur), HeadlessOutcome::Stale);
        assert_eq!(
            headless_set_value_leased(&stale, "hi", cur),
            HeadlessOutcome::Stale
        );
    }
}
