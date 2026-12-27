use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{
    BOOL, CloseHandle, GetLastError, GlobalFree, HANDLE, HGLOBAL, HINSTANCE,
    HWND, LPARAM, LRESULT, RECT, WPARAM,
};
use windows::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    MonitorFromWindow,
};
use windows::Win32::Security::Cryptography::{BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG};
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel,
    TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
};
use windows::Win32::System::DataExchange::{
    CloseClipboard, CountClipboardFormats, EmptyClipboard, GetClipboardData,
    GetClipboardSequenceNumber, IsClipboardFormatAvailable, OpenClipboard, SetClipboardData,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Memory::{
    GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE,
};
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
use windows::Win32::UI::Input::{
    GetRawInputData, RegisterRawInputDevices, HRAWINPUT, RAWINPUT, RAWINPUTDEVICE, RAWINPUTHEADER,
    RIDEV_INPUTSINK, RID_INPUT, RIM_TYPEKEYBOARD, RIM_TYPEMOUSE,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    MapVirtualKeyW, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MAPVK_VK_TO_VSC,
    MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
    MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN,
    MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL, MOUSEINPUT, VIRTUAL_KEY,
    VK_BACK, VK_CONTROL, VK_DELETE, VK_DIVIDE, VK_DOWN, VK_END, VK_ESCAPE, VK_F1, VK_F10, VK_F11,
    VK_F12, VK_F2, VK_F3, VK_F4, VK_F5, VK_F6, VK_F7, VK_F8, VK_F9, VK_HOME, VK_INSERT, VK_LEFT,
    VK_LWIN, VK_MENU, VK_NEXT, VK_NUMLOCK, VK_OEM_1, VK_OEM_2, VK_OEM_3, VK_OEM_4, VK_OEM_5,
    VK_OEM_6, VK_OEM_7, VK_OEM_COMMA, VK_OEM_MINUS, VK_OEM_PERIOD, VK_OEM_PLUS, VK_PRIOR,
    VK_RCONTROL, VK_RETURN, VK_RIGHT, VK_RMENU, VK_RWIN, VK_SHIFT, VK_SNAPSHOT, VK_SPACE, VK_TAB,
    VK_UP,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, GetForegroundWindow, GetMessageW,
    GetSystemMetrics, GetWindowThreadProcessId, RegisterClassW, TranslateMessage, HWND_MESSAGE,
    MSG, SM_CXSCREEN, SM_CXVIRTUALSCREEN, SM_CYSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
    SM_YVIRTUALSCREEN, WINDOW_EX_STYLE, WINDOW_STYLE, WM_INPUT, WNDCLASSW,
};
use serde::Serialize;

const DRIFT_THRESHOLD_PX: f64 = 6.0;
const DRIFT_WINDOW_MS: u64 = 500;
const MONITORINFOF_PRIMARY_FLAG: u32 = 1;
const RAW_INPUT_CLASS: &[u16] = &[
    b'O' as u16, b'p' as u16, b'e' as u16, b'n' as u16, b's' as u16, b'k' as u16, b'y' as u16,
    b'R' as u16, b'a' as u16, b'w' as u16, b'I' as u16, b'n' as u16, b'p' as u16, b'u' as u16,
    b't' as u16, 0,
];

static EVENT_TAG: OnceLock<usize> = OnceLock::new();
static EPOCH_SEQ: AtomicU64 = AtomicU64::new(1);
static USER_INPUT_SEQ: AtomicU64 = AtomicU64::new(0);
static USER_MOVE_SEQ: AtomicU64 = AtomicU64::new(0);
static RAW_INPUT_ACTIVE: AtomicBool = AtomicBool::new(false);
static RAW_INPUT_STARTED: OnceLock<bool> = OnceLock::new();
static DRIFT_BITS: AtomicU64 = AtomicU64::new(0);
static DRIFT_LAST_MS: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
struct HeldInputs {
    keys: Vec<u16>,
    mouse_left: bool,
    mouse_right: bool,
    mouse_middle: bool,
}

static HELD_INPUTS: OnceLock<Mutex<HeldInputs>> = OnceLock::new();

fn held_store() -> &'static Mutex<HeldInputs> {
    HELD_INPUTS.get_or_init(|| Mutex::new(HeldInputs::default()))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayInfo {
    pub id: i64,
    pub primary: bool,
    pub bounds: (i32, i32, i32, i32),
    pub work_area: (i32, i32, i32, i32),
    pub scale_factor: f64,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn random_bytes(buf: &mut [u8]) -> Result<(), String> {
    if buf.is_empty() {
        return Ok(());
    }
    let status = unsafe {
        BCryptGenRandom(None, buf, BCRYPT_USE_SYSTEM_PREFERRED_RNG)
    };
    if status.is_ok() {
        Ok(())
    } else {
        Err(format!("BCryptGenRandom failed: {:?}", status))
    }
}

pub fn event_tag() -> usize {
    *EVENT_TAG.get_or_init(|| {
        let mut bytes = [0u8; 4];
        if random_bytes(&mut bytes).is_ok() {
            let v = u32::from_le_bytes(bytes) & 0x7FFF_FFFF;
            (v | 0x1000_0000) as usize
        } else {
            0x4F50_454E
        }
    })
}

pub fn epoch_seq() -> u64 {
    EPOCH_SEQ.load(Ordering::Acquire)
}

pub fn bump_epoch() -> u64 {
    EPOCH_SEQ.fetch_add(1, Ordering::AcqRel) + 1
}

pub fn user_input_seq() -> u64 {
    USER_INPUT_SEQ.load(Ordering::Acquire)
}

pub fn user_move_seq() -> u64 {
    USER_MOVE_SEQ.load(Ordering::Acquire)
}

pub fn raw_input_active() -> bool {
    RAW_INPUT_ACTIVE.load(Ordering::Acquire)
}

fn add_drift(dx: f64, dy: f64) -> f64 {
    let delta = (dx * dx + dy * dy).sqrt();
    if !delta.is_finite() || delta <= 0.0 {
        return 0.0;
    }
    let now = now_ms();
    let prev_ms = DRIFT_LAST_MS.swap(now, Ordering::Relaxed);
    let reset = prev_ms > 0 && now.saturating_sub(prev_ms) > DRIFT_WINDOW_MS;
    if reset {
        DRIFT_BITS.store(delta.to_bits(), Ordering::Relaxed);
        return delta;
    }
    loop {
        let cur_bits = DRIFT_BITS.load(Ordering::Relaxed);
        let cur = f64::from_bits(cur_bits);
        let next = cur + delta;
        if DRIFT_BITS
            .compare_exchange_weak(cur_bits, next.to_bits(), Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
        {
            return next;
        }
    }
}

#[repr(C, align(8))]
struct AlignedRawInputBuf([u8; 256]);

unsafe extern "system" fn raw_input_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if msg == WM_INPUT {
        let mut size = 0u32;
        let header_size = std::mem::size_of::<RAWINPUTHEADER>() as u32;
        let hraw = HRAWINPUT(lparam.0 as *mut std::ffi::c_void);
        if GetRawInputData(hraw, RID_INPUT, None, &mut size, header_size) == 0 && size > 0 {
            let cap = (size as usize).min(256);
            let mut buf = AlignedRawInputBuf([0u8; 256]);
            if size as usize <= cap {
                let got = GetRawInputData(
                    hraw,
                    RID_INPUT,
                    Some(buf.0.as_mut_ptr() as *mut std::ffi::c_void),
                    &mut size,
                    header_size,
                );
                if got != u32::MAX && got as usize >= std::mem::size_of::<RAWINPUTHEADER>() {
                    let raw = &*(buf.0.as_ptr() as *const RAWINPUT);
                    // Hardware events carry a non-null hDevice handle; SendInput uses NULL.
                    if !raw.header.hDevice.0.is_null() {
                        if raw.header.dwType == RIM_TYPEMOUSE.0 {
                            let mouse = raw.data.mouse;
                            // usFlags bit 0 clear => relative hardware displacement
                            if (mouse.usFlags.0 & 1) == 0 {
                                let total = add_drift(mouse.lLastX as f64, mouse.lLastY as f64);
                                if total > DRIFT_THRESHOLD_PX {
                                    DRIFT_BITS.store(0.0f64.to_bits(), Ordering::Relaxed);
                                    USER_MOVE_SEQ.fetch_add(1, Ordering::Release);
                                    USER_INPUT_SEQ.fetch_add(1, Ordering::Release);
                                    bump_epoch();
                                }
                            }
                        } else if raw.header.dwType == RIM_TYPEKEYBOARD.0 {
                            let kbd = raw.data.keyboard;
                            // RI_KEY_BREAK (bit 0) clear => key press
                            if (kbd.Flags & 1) == 0 {
                                USER_INPUT_SEQ.fetch_add(1, Ordering::Release);
                                if kbd.VKey == VK_ESCAPE.0 {
                                    DRIFT_BITS.store(0.0f64.to_bits(), Ordering::Relaxed);
                                }
                                bump_epoch();
                            }
                        }
                    }
                }
            }
        }
        return LRESULT(0);
    }
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

pub fn start_raw_input_monitor() -> bool {
    *RAW_INPUT_STARTED.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::sync_channel::<bool>(1);
        let spawned = thread::Builder::new()
            .name("opensky-raw-input".to_string())
            .spawn(move || unsafe {
                let hinst: HINSTANCE = GetModuleHandleW(None).unwrap_or_default().into();
                let wc = WNDCLASSW {
                    lpfnWndProc: Some(raw_input_wnd_proc),
                    hInstance: hinst,
                    lpszClassName: PCWSTR(RAW_INPUT_CLASS.as_ptr()),
                    ..Default::default()
                };
                let _ = RegisterClassW(&wc);
                let hwnd = CreateWindowExW(
                    WINDOW_EX_STYLE(0),
                    PCWSTR(RAW_INPUT_CLASS.as_ptr()),
                    PCWSTR(RAW_INPUT_CLASS.as_ptr()),
                    WINDOW_STYLE(0),
                    0,
                    0,
                    0,
                    0,
                    HWND_MESSAGE,
                    None,
                    hinst,
                    None,
                );
                let Ok(hwnd) = hwnd else {
                    let _ = tx.send(false);
                    return;
                };
                let devices = [
                    RAWINPUTDEVICE {
                        usUsagePage: 0x01,
                        usUsage: 0x02, // Mouse
                        dwFlags: RIDEV_INPUTSINK,
                        hwndTarget: hwnd,
                    },
                    RAWINPUTDEVICE {
                        usUsagePage: 0x01,
                        usUsage: 0x06, // Keyboard
                        dwFlags: RIDEV_INPUTSINK,
                        hwndTarget: hwnd,
                    },
                ];
                let ok = RegisterRawInputDevices(
                    &devices,
                    std::mem::size_of::<RAWINPUTDEVICE>() as u32,
                )
                .is_ok();
                RAW_INPUT_ACTIVE.store(ok, Ordering::Release);
                let _ = tx.send(ok);
                if !ok {
                    return;
                }
                let mut msg = MSG::default();
                while GetMessageW(&mut msg, HWND::default(), 0, 0).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                RAW_INPUT_ACTIVE.store(false, Ordering::Release);
            });
        if spawned.is_err() {
            return false;
        }
        rx.recv_timeout(Duration::from_millis(800)).unwrap_or(false)
    })
}

pub fn virtual_desktop_bounds() -> (i32, i32, i32, i32) {
    unsafe {
        let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1);
        let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1);
        (vx, vy, vw, vh)
    }
}

pub fn primary_monitor_bounds() -> (i32, i32, i32, i32) {
    unsafe {
        let w = GetSystemMetrics(SM_CXSCREEN).max(1);
        let h = GetSystemMetrics(SM_CYSCREEN).max(1);
        (0, 0, w, h)
    }
}

unsafe extern "system" fn enum_monitors_proc(
    hmon: HMONITOR,
    _hdc: HDC,
    _rect: *mut RECT,
    lparam: LPARAM,
) -> BOOL {
    let list = &mut *(lparam.0 as *mut Vec<DisplayInfo>);
    let mut mi = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if GetMonitorInfoW(hmon, &mut mi).as_bool() {
        let mut dpi_x = 96u32;
        let mut dpi_y = 96u32;
        let scale = if GetDpiForMonitor(hmon, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y).is_ok()
            && dpi_x >= 96
        {
            ((dpi_x as f64 / 96.0) * 100.0).round() / 100.0
        } else {
            1.0
        };
        let b = (
            mi.rcMonitor.left,
            mi.rcMonitor.top,
            (mi.rcMonitor.right - mi.rcMonitor.left).max(1),
            (mi.rcMonitor.bottom - mi.rcMonitor.top).max(1),
        );
        let w = (
            mi.rcWork.left,
            mi.rcWork.top,
            (mi.rcWork.right - mi.rcWork.left).max(1),
            (mi.rcWork.bottom - mi.rcWork.top).max(1),
        );
        list.push(DisplayInfo {
            id: hmon.0 as isize as i64,
            primary: (mi.dwFlags & MONITORINFOF_PRIMARY_FLAG) != 0,
            bounds: b,
            work_area: w,
            scale_factor: scale,
        });
    }
    BOOL(1)
}

pub fn list_displays() -> Vec<DisplayInfo> {
    let mut list: Vec<DisplayInfo> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(
            HDC::default(),
            None,
            Some(enum_monitors_proc),
            LPARAM(&mut list as *mut Vec<DisplayInfo> as isize),
        );
    }
    if list.is_empty() {
        let p = primary_monitor_bounds();
        list.push(DisplayInfo {
            id: 0,
            primary: true,
            bounds: p,
            work_area: p,
            scale_factor: 1.0,
        });
    }
    list
}

pub fn monitor_bounds_for_window(hwnd: HWND) -> (i32, i32, i32, i32) {
    if hwnd.0.is_null() {
        return primary_monitor_bounds();
    }
    unsafe {
        let hmon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        if !hmon.0.is_null() {
            let mut mi = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if GetMonitorInfoW(hmon, &mut mi).as_bool() {
                return (
                    mi.rcMonitor.left,
                    mi.rcMonitor.top,
                    (mi.rcMonitor.right - mi.rcMonitor.left).max(1),
                    (mi.rcMonitor.bottom - mi.rcMonitor.top).max(1),
                );
            }
        }
    }
    primary_monitor_bounds()
}

pub fn active_monitor_bounds() -> (i32, i32, i32, i32) {
    let fg = unsafe { GetForegroundWindow() };
    monitor_bounds_for_window(fg)
}

#[allow(dead_code)]
pub fn resolve_monitor_bounds(display_id: Option<i64>) -> (i32, i32, i32, i32) {
    if let Some(id) = display_id {
        if let Some(d) = list_displays().into_iter().find(|m| m.id == id) {
            return d.bounds;
        }
    }
    active_monitor_bounds()
}

pub fn map_norm_to_send_input(
    nx: f64,
    ny: f64,
    monitor: (i32, i32, i32, i32),
    virtual_desk: (i32, i32, i32, i32),
) -> (i32, i32) {
    let cx = nx.clamp(0.0, 1000.0);
    let cy = ny.clamp(0.0, 1000.0);
    let (mx, my, mw, mh) = monitor;
    let (vx, vy, vw, vh) = virtual_desk;
    let px = mx as f64 + (cx / 1000.0) * (mw.max(1) as f64);
    let py = my as f64 + (cy / 1000.0) * (mh.max(1) as f64);
    let sx = (((px - vx as f64 + 0.5) * 65536.0) / (vw.max(1) as f64))
        .floor()
        .clamp(0.0, 65535.0) as i32;
    let sy = (((py - vy as f64 + 0.5) * 65536.0) / (vh.max(1) as f64))
        .floor()
        .clamp(0.0, 65535.0) as i32;
    (sx, sy)
}

unsafe fn token_integrity_rid(token: windows::Win32::Foundation::HANDLE) -> Option<u32> {
    let mut needed = 0u32;
    let _ = GetTokenInformation(token, TokenIntegrityLevel, None, 0, &mut needed);
    if needed == 0 || needed > 1024 {
        return None;
    }
    let mut buf = vec![0u8; needed as usize];
    if GetTokenInformation(
        token,
        TokenIntegrityLevel,
        Some(buf.as_mut_ptr() as *mut std::ffi::c_void),
        needed,
        &mut needed,
    )
    .is_err()
    {
        return None;
    }
    let tml = &*(buf.as_ptr() as *const TOKEN_MANDATORY_LABEL);
    if tml.Label.Sid.is_invalid() {
        return None;
    }
    let count_ptr = GetSidSubAuthorityCount(tml.Label.Sid);
    if count_ptr.is_null() || *count_ptr == 0 {
        return None;
    }
    let rid_ptr = GetSidSubAuthority(tml.Label.Sid, (*count_ptr as u32) - 1);
    if rid_ptr.is_null() {
        None
    } else {
        Some(*rid_ptr)
    }
}

fn eval_uipi_token_result(
    self_rid: Option<u32>,
    target_rid: Option<u32>,
    token_access_denied: bool,
) -> bool {
    if token_access_denied {
        return false;
    }
    match (self_rid, target_rid) {
        (Some(s), Some(t)) => s >= t,
        _ => true,
    }
}

pub fn check_uipi_allowed(hwnd: HWND) -> bool {
    if hwnd.0.is_null() {
        return true;
    }
    unsafe {
        let mut self_tok = windows::Win32::Foundation::HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut self_tok).is_err() {
            return true;
        }
        let self_rid = token_integrity_rid(self_tok);
        let _ = CloseHandle(self_tok);

        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == 0 {
            return false;
        }
        if pid == std::process::id() {
            return true;
        }
        let proc_res = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        let Ok(proc_handle) = proc_res else {
            return GetLastError() == windows::Win32::Foundation::ERROR_INVALID_PARAMETER;
        };
        let mut target_tok = windows::Win32::Foundation::HANDLE::default();
        let mut token_access_denied = false;
        let target_rid = if OpenProcessToken(proc_handle, TOKEN_QUERY, &mut target_tok).is_ok() {
            let r = token_integrity_rid(target_tok);
            let _ = CloseHandle(target_tok);
            r
        } else {
            token_access_denied = true;
            None
        };
        let _ = CloseHandle(proc_handle);

        eval_uipi_token_result(self_rid, target_rid, token_access_denied)
    }
}

fn mouse_input(dx: i32, dy: i32, mouse_data: u32, flags: windows::Win32::UI::Input::KeyboardAndMouse::MOUSE_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: mouse_data,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: event_tag(),
            },
        },
    }
}

pub fn is_extended_vk(vk: VIRTUAL_KEY) -> bool {
    matches!(
        vk,
        VK_INSERT
            | VK_DELETE
            | VK_HOME
            | VK_END
            | VK_PRIOR
            | VK_NEXT
            | VK_LEFT
            | VK_RIGHT
            | VK_UP
            | VK_DOWN
            | VK_LWIN
            | VK_RWIN
            | VK_RCONTROL
            | VK_RMENU
            | VK_NUMLOCK
            | VK_DIVIDE
            | VK_SNAPSHOT
    )
}

fn key_input(vk: VIRTUAL_KEY, scan: u16, flags: windows::Win32::UI::Input::KeyboardAndMouse::KEYBD_EVENT_FLAGS) -> INPUT {
    let resolved_scan = if scan == 0 && vk.0 != 0 && (flags.0 & KEYEVENTF_UNICODE.0) == 0 {
        unsafe { MapVirtualKeyW(vk.0 as u32, MAPVK_VK_TO_VSC) as u16 }
    } else {
        scan
    };
    let final_flags = if (flags.0 & KEYEVENTF_UNICODE.0) == 0 && is_extended_vk(vk) {
        flags | KEYEVENTF_EXTENDEDKEY
    } else {
        flags
    };
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: resolved_scan,
                dwFlags: final_flags,
                time: 0,
                dwExtraInfo: event_tag(),
            },
        },
    }
}

fn dispatch_inputs(inputs: &[INPUT]) -> Result<(), String> {
    if inputs.is_empty() {
        return Ok(());
    }
    let sent = unsafe { SendInput(inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent != inputs.len() as u32 {
        return Err(format!("SendInput dispatched {}/{} events", sent, inputs.len()));
    }
    Ok(())
}

pub fn move_normalized_on(
    nx: f64,
    ny: f64,
    monitor: (i32, i32, i32, i32),
    expected_epoch: u64,
) -> Result<(), String> {
    if epoch_seq() != expected_epoch {
        return Err("Cancelled: epoch changed".to_string());
    }
    let (sx, sy) = map_norm_to_send_input(nx, ny, monitor, virtual_desktop_bounds());
    dispatch_inputs(&[mouse_input(
        sx,
        sy,
        0,
        MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
    )])
}

#[allow(dead_code)]
pub fn move_normalized(nx: f64, ny: f64, expected_epoch: u64) -> Result<(), String> {
    move_normalized_on(nx, ny, active_monitor_bounds(), expected_epoch)
}

pub fn click_normalized_on(
    nx: f64,
    ny: f64,
    button: &str,
    count: u32,
    monitor: (i32, i32, i32, i32),
    expected_epoch: u64,
) -> Result<(), String> {
    if epoch_seq() != expected_epoch {
        return Err("Cancelled: epoch changed".to_string());
    }
    let (down, up) = match button {
        "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
    };
    let (sx, sy) = map_norm_to_send_input(nx, ny, monitor, virtual_desktop_bounds());
    let abs_flags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    let mut batch = vec![mouse_input(sx, sy, 0, abs_flags)];
    let clicks = count.clamp(1, 3);
    for _ in 0..clicks {
        batch.push(mouse_input(sx, sy, 0, down));
        batch.push(mouse_input(sx, sy, 0, up));
    }
    if epoch_seq() != expected_epoch {
        return Err("Cancelled: epoch changed".to_string());
    }
    dispatch_inputs(&batch)
}

#[allow(dead_code)]
pub fn click_normalized(
    nx: f64,
    ny: f64,
    button: &str,
    count: u32,
    expected_epoch: u64,
) -> Result<(), String> {
    click_normalized_on(nx, ny, button, count, active_monitor_bounds(), expected_epoch)
}

pub fn scroll_on(
    nx: f64,
    ny: f64,
    dx: i32,
    dy: i32,
    monitor: (i32, i32, i32, i32),
    expected_epoch: u64,
) -> Result<(), String> {
    move_normalized_on(nx, ny, monitor, expected_epoch)?;
    let mut batch = Vec::new();
    if dy != 0 {
        // Positive dy scrolls down (negative wheel delta)
        batch.push(mouse_input(0, 0, (-dy * 120) as u32, MOUSEEVENTF_WHEEL));
    }
    if dx != 0 {
        batch.push(mouse_input(0, 0, (dx * 120) as u32, MOUSEEVENTF_HWHEEL));
    }
    dispatch_inputs(&batch)
}

#[allow(dead_code)]
pub fn scroll(nx: f64, ny: f64, dx: i32, dy: i32, expected_epoch: u64) -> Result<(), String> {
    scroll_on(nx, ny, dx, dy, active_monitor_bounds(), expected_epoch)
}

#[allow(dead_code)]
pub fn drag_normalized_on(
    x1: f64,
    y1: f64,
    x2: f64,
    y2: f64,
    button: &str,
    steps: u32,
    monitor: (i32, i32, i32, i32),
    expected_epoch: u64,
) -> Result<(), String> {
    if epoch_seq() != expected_epoch {
        return Err("Cancelled: epoch changed".to_string());
    }
    let (down, up) = match button {
        "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
    };
    let vdesk = virtual_desktop_bounds();
    let (sx1, sy1) = map_norm_to_send_input(x1, y1, monitor, vdesk);
    let abs_flags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    dispatch_inputs(&[
        mouse_input(sx1, sy1, 0, abs_flags),
        mouse_input(sx1, sy1, 0, down),
    ])?;
    struct DragReleaseGuard {
        up_flag: windows::Win32::UI::Input::KeyboardAndMouse::MOUSE_EVENT_FLAGS,
        active: bool,
    }
    impl Drop for DragReleaseGuard {
        fn drop(&mut self) {
            if self.active {
                let _ = dispatch_inputs(&[mouse_input(0, 0, 0, self.up_flag)]);
            }
        }
    }
    let mut guard = DragReleaseGuard {
        up_flag: up,
        active: true,
    };
    let n = steps.clamp(2, 24);
    for i in 1..=n {
        if epoch_seq() != expected_epoch {
            return Err("Cancelled: epoch changed".to_string());
        }
        let t = (i as f64) / (n as f64);
        let nx = x1 + (x2 - x1) * t;
        let ny = y1 + (y2 - y1) * t;
        let (sx, sy) = map_norm_to_send_input(nx, ny, monitor, vdesk);
        dispatch_inputs(&[mouse_input(sx, sy, 0, abs_flags)])?;
        if wait_interruptible(8, expected_epoch).is_err() {
            return Err("Cancelled: epoch changed".to_string());
        }
    }
    guard.active = false;
    dispatch_inputs(&[mouse_input(0, 0, 0, up)])
}

#[allow(dead_code)]
pub fn hold_input(target: &str, expected_epoch: u64) -> Result<(), String> {
    if epoch_seq() != expected_epoch {
        return Err("Cancelled: epoch changed".to_string());
    }
    let lower = target.trim().to_ascii_lowercase();
    let mut held = held_store().lock().map_err(|_| "Held input lock poisoned".to_string())?;
    match lower.as_str() {
        "mouse_left" | "left_button" => {
            dispatch_inputs(&[mouse_input(0, 0, 0, MOUSEEVENTF_LEFTDOWN)])?;
            held.mouse_left = true;
            Ok(())
        }
        "mouse_right" | "right_button" => {
            dispatch_inputs(&[mouse_input(0, 0, 0, MOUSEEVENTF_RIGHTDOWN)])?;
            held.mouse_right = true;
            Ok(())
        }
        "mouse_middle" | "middle_button" => {
            dispatch_inputs(&[mouse_input(0, 0, 0, MOUSEEVENTF_MIDDLEDOWN)])?;
            held.mouse_middle = true;
            Ok(())
        }
        _ => {
            let vk = parse_vk(&lower).ok_or_else(|| format!("Unsupported hold target: {target}"))?;
            dispatch_inputs(&[key_input(vk, 0, Default::default())])?;
            if !held.keys.contains(&vk.0) {
                held.keys.push(vk.0);
            }
            Ok(())
        }
    }
}

#[allow(dead_code)]
pub fn release_input(target: &str) -> Result<(), String> {
    let lower = target.trim().to_ascii_lowercase();
    if lower == "all" {
        release_all();
        return Ok(());
    }
    let mut held = held_store().lock().map_err(|_| "Held input lock poisoned".to_string())?;
    match lower.as_str() {
        "mouse_left" | "left_button" => {
            held.mouse_left = false;
            dispatch_inputs(&[mouse_input(0, 0, 0, MOUSEEVENTF_LEFTUP)])
        }
        "mouse_right" | "right_button" => {
            held.mouse_right = false;
            dispatch_inputs(&[mouse_input(0, 0, 0, MOUSEEVENTF_RIGHTUP)])
        }
        "mouse_middle" | "middle_button" => {
            held.mouse_middle = false;
            dispatch_inputs(&[mouse_input(0, 0, 0, MOUSEEVENTF_MIDDLEUP)])
        }
        _ => {
            let vk = parse_vk(&lower).ok_or_else(|| format!("Unsupported release target: {target}"))?;
            held.keys.retain(|&k| k != vk.0);
            dispatch_inputs(&[key_input(vk, 0, KEYEVENTF_KEYUP)])
        }
    }
}

pub fn release_all() {
    let Ok(mut held) = held_store().lock() else {
        return;
    };
    let mut batch = Vec::new();
    if held.mouse_left {
        batch.push(mouse_input(0, 0, 0, MOUSEEVENTF_LEFTUP));
        held.mouse_left = false;
    }
    if held.mouse_right {
        batch.push(mouse_input(0, 0, 0, MOUSEEVENTF_RIGHTUP));
        held.mouse_right = false;
    }
    if held.mouse_middle {
        batch.push(mouse_input(0, 0, 0, MOUSEEVENTF_MIDDLEUP));
        held.mouse_middle = false;
    }
    for vk_raw in held.keys.drain(..).rev() {
        batch.push(key_input(VIRTUAL_KEY(vk_raw), 0, KEYEVENTF_KEYUP));
    }
    if !batch.is_empty() {
        let _ = dispatch_inputs(&batch);
    }
}

#[allow(dead_code)]
pub fn wait_interruptible_with<F: Fn() -> u64>(
    ms: u64,
    expected_epoch: u64,
    read_epoch: F,
) -> Result<(), String> {
    let capped = ms.min(10_000);
    let mut remaining = capped;
    while remaining > 0 {
        if read_epoch() != expected_epoch {
            return Err("Cancelled: epoch changed".to_string());
        }
        let step = remaining.min(25);
        thread::sleep(Duration::from_millis(step));
        remaining -= step;
    }
    if read_epoch() != expected_epoch {
        return Err("Cancelled: epoch changed".to_string());
    }
    Ok(())
}

#[allow(dead_code)]
pub fn wait_interruptible(ms: u64, expected_epoch: u64) -> Result<(), String> {
    wait_interruptible_with(ms, expected_epoch, epoch_seq)
}

#[allow(dead_code)]
pub fn parse_chord_string(raw: &str) -> Vec<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if trimmed == "+" {
        return vec!["+".to_string()];
    }
    let mut out = Vec::new();
    let mut cur = String::new();
    let chars: Vec<char> = trimmed.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '+' {
            let token = cur.trim().to_string();
            cur.clear();
            if !token.is_empty() {
                out.push(token);
            }
            // Handle trailing "+" as the literal plus key (e.g. "ctrl++").
            if i + 1 == chars.len() || (i + 1 < chars.len() && chars[i + 1] == '+') {
                out.push("+".to_string());
                i += 1;
            }
        } else {
            cur.push(ch);
        }
        i += 1;
    }
    let token = cur.trim().to_string();
    if !token.is_empty() {
        out.push(token);
    }
    out
}

pub fn parse_vk(name: &str) -> Option<VIRTUAL_KEY> {
    let lower = name.trim().to_ascii_lowercase();
    if lower.len() == 1 {
        let b = lower.as_bytes()[0];
        if b.is_ascii_lowercase() {
            return Some(VIRTUAL_KEY(b.to_ascii_uppercase() as u16));
        }
        if b.is_ascii_digit() {
            return Some(VIRTUAL_KEY(b as u16));
        }
    }
    match lower.as_str() {
        "ctrl" | "control" | "primary" => Some(VK_CONTROL),
        "shift" => Some(VK_SHIFT),
        "alt" | "menu" => Some(VK_MENU),
        "win" | "meta" | "super" | "cmd" => Some(VK_LWIN),
        "enter" | "return" => Some(VK_RETURN),
        "esc" | "escape" => Some(VK_ESCAPE),
        "tab" => Some(VK_TAB),
        "space" => Some(VK_SPACE),
        "backspace" | "back" => Some(VK_BACK),
        "delete" | "del" => Some(VK_DELETE),
        "insert" | "ins" => Some(VK_INSERT),
        "printscreen" | "prtsc" | "snapshot" => Some(VK_SNAPSHOT),
        "up" => Some(VK_UP),
        "down" => Some(VK_DOWN),
        "left" => Some(VK_LEFT),
        "right" => Some(VK_RIGHT),
        "home" => Some(VK_HOME),
        "end" => Some(VK_END),
        "pageup" | "pgup" => Some(VK_PRIOR),
        "pagedown" | "pgdn" => Some(VK_NEXT),
        "f1" => Some(VK_F1),
        "f2" => Some(VK_F2),
        "f3" => Some(VK_F3),
        "f4" => Some(VK_F4),
        "f5" => Some(VK_F5),
        "f6" => Some(VK_F6),
        "f7" => Some(VK_F7),
        "f8" => Some(VK_F8),
        "f9" => Some(VK_F9),
        "f10" => Some(VK_F10),
        "f11" => Some(VK_F11),
        "f12" => Some(VK_F12),
        "+" | "plus" | "=" | "equal" => Some(VK_OEM_PLUS),
        "-" | "minus" => Some(VK_OEM_MINUS),
        "," | "comma" => Some(VK_OEM_COMMA),
        "." | "period" => Some(VK_OEM_PERIOD),
        ";" | "semicolon" => Some(VK_OEM_1),
        "/" | "slash" => Some(VK_OEM_2),
        "`" | "backquote" | "grave" => Some(VK_OEM_3),
        "[" | "bracketleft" => Some(VK_OEM_4),
        "\\" | "backslash" => Some(VK_OEM_5),
        "]" | "bracketright" => Some(VK_OEM_6),
        "'" | "quote" => Some(VK_OEM_7),
        _ => None,
    }
}

pub fn press_chord(keys: &[&str], expected_epoch: u64) -> Result<(), String> {
    if epoch_seq() != expected_epoch {
        return Err("Cancelled: epoch changed".to_string());
    }
    let mut vks = Vec::with_capacity(keys.len());
    for k in keys {
        let vk = parse_vk(k).ok_or_else(|| format!("Unsupported key: {}", k))?;
        vks.push(vk);
    }
    let mut batch = Vec::with_capacity(vks.len() * 2);
    for &vk in &vks {
        batch.push(key_input(vk, 0, Default::default()));
    }
    for &vk in vks.iter().rev() {
        batch.push(key_input(vk, 0, KEYEVENTF_KEYUP));
    }
    dispatch_inputs(&batch)
}

pub fn type_text(text: &str, expected_epoch: u64) -> Result<(), String> {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut chunk: Vec<INPUT> = Vec::with_capacity(32);
    for ch in normalized.chars() {
        if epoch_seq() != expected_epoch {
            return Err("Cancelled: epoch changed".to_string());
        }
        match ch {
            '\n' => {
                if !chunk.is_empty() {
                    dispatch_inputs(&chunk)?;
                    chunk.clear();
                }
                dispatch_inputs(&[
                    key_input(VK_RETURN, 0, Default::default()),
                    key_input(VK_RETURN, 0, KEYEVENTF_KEYUP),
                ])?;
            }
            '\t' => {
                if !chunk.is_empty() {
                    dispatch_inputs(&chunk)?;
                    chunk.clear();
                }
                dispatch_inputs(&[
                    key_input(VK_TAB, 0, Default::default()),
                    key_input(VK_TAB, 0, KEYEVENTF_KEYUP),
                ])?;
            }
            _ => {
                let mut utf16 = [0u16; 2];
                for &u in ch.encode_utf16(&mut utf16).iter() {
                    chunk.push(key_input(VIRTUAL_KEY(0), u, KEYEVENTF_UNICODE));
                    chunk.push(key_input(VIRTUAL_KEY(0), u, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
                }
                if chunk.len() >= 32 {
                    dispatch_inputs(&chunk)?;
                    chunk.clear();
                }
            }
        }
    }
    if !chunk.is_empty() {
        if epoch_seq() != expected_epoch {
            return Err("Cancelled: epoch changed".to_string());
        }
        dispatch_inputs(&chunk)?;
    }
    Ok(())
}

pub fn encode_utf16_nul(s: &str) -> Vec<u16> {
    let mut out: Vec<u16> = s.encode_utf16().collect();
    out.push(0);
    out
}

#[cfg(test)]
pub fn decode_utf16_nul(buf: &[u16]) -> String {
    let end = buf.iter().position(|&u| u == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end])
}

unsafe fn open_clipboard_retry() -> bool {
    for _ in 0..3 {
        if OpenClipboard(HWND::default()).is_ok() {
            return true;
        }
        thread::sleep(Duration::from_millis(5));
    }
    false
}

unsafe fn set_clipboard_utf16(units: &[u16]) -> Result<(), String> {
    let bytes = units.len() * std::mem::size_of::<u16>();
    let hmem = GlobalAlloc(GMEM_MOVEABLE, bytes)
        .map_err(|e| format!("GlobalAlloc failed: {e}"))?;
    let ptr = GlobalLock(hmem);
    if ptr.is_null() {
        let _ = GlobalFree(hmem);
        return Err("GlobalLock failed.".to_string());
    }
    std::ptr::copy_nonoverlapping(units.as_ptr() as *const u8, ptr as *mut u8, bytes);
    let _ = GlobalUnlock(hmem);
    if EmptyClipboard().is_err() {
        let _ = GlobalFree(hmem);
        return Err("EmptyClipboard failed.".to_string());
    }
    // CF_UNICODETEXT = 13
    if SetClipboardData(13, HANDLE(hmem.0)).is_err() {
        let _ = GlobalFree(hmem);
        return Err("SetClipboardData failed.".to_string());
    }
    Ok(())
}

pub fn is_clipboard_safe_to_overwrite(fmt_count: i32, has_unicode: bool, has_rich: bool) -> bool {
    if has_rich {
        return false;
    }
    !(fmt_count > 0 && !has_unicode)
}

pub fn should_restore_clipboard(seq_after_write: u32, seq_now: u32) -> bool {
    seq_after_write != 0 && seq_now == seq_after_write
}

pub fn paste_text_preserving_clipboard(text: &str, expected_epoch: u64) -> Result<&'static str, String> {
    if epoch_seq() != expected_epoch {
        return Err("Cancelled: epoch changed".to_string());
    }
    unsafe {
        if !open_clipboard_retry() {
            type_text(text, expected_epoch)?;
            return Ok("typed_fallback_clip_busy");
        }
        let fmt_count = CountClipboardFormats();
        let has_unicode = IsClipboardFormatAvailable(13).is_ok();
        // Protect CF_HDROP (15), CF_BITMAP (2), CF_DIB (8), CF_DIBV5 (17) even when text is co-present.
        let has_rich = IsClipboardFormatAvailable(15).is_ok()
            || IsClipboardFormatAvailable(2).is_ok()
            || IsClipboardFormatAvailable(8).is_ok()
            || IsClipboardFormatAvailable(17).is_ok();
        if !is_clipboard_safe_to_overwrite(fmt_count, has_unicode, has_rich) {
            let _ = CloseClipboard();
            type_text(text, expected_epoch)?;
            return Ok("typed_fallback_non_text_clip");
        }
        let saved: Option<Vec<u16>> = if has_unicode {
            GetClipboardData(13).ok().and_then(|h| {
                let hg = HGLOBAL(h.0);
                let sz = GlobalSize(hg);
                if sz < 2 {
                    return None;
                }
                let ptr = GlobalLock(hg);
                if ptr.is_null() {
                    return None;
                }
                let units = std::slice::from_raw_parts(ptr as *const u16, sz / 2).to_vec();
                let _ = GlobalUnlock(hg);
                Some(units)
            })
        } else {
            None
        };
        let encoded = encode_utf16_nul(text);
        if set_clipboard_utf16(&encoded).is_err() {
            let _ = CloseClipboard();
            type_text(text, expected_epoch)?;
            return Ok("typed_fallback_clip_write");
        }
        let _ = CloseClipboard();
        let seq_after_write = GetClipboardSequenceNumber();
        // Yield briefly so concurrent clipboard updates surface before checking sequence (ACT-6).
        wait_interruptible(5, expected_epoch)?;
        if !should_restore_clipboard(seq_after_write, GetClipboardSequenceNumber()) {
            return Err("Paused · clipboard changed before paste.".to_string());
        }
        let paste_res = press_chord(&["ctrl", "v"], expected_epoch);
        // Always wait briefly and restore only if clipboard still holds our own write (ACT-6).
        let _ = wait_interruptible(60, expected_epoch);
        if should_restore_clipboard(seq_after_write, GetClipboardSequenceNumber())
            && open_clipboard_retry()
        {
            if let Some(ref prev) = saved {
                let _ = set_clipboard_utf16(prev);
            } else {
                let _ = EmptyClipboard();
            }
            let _ = CloseClipboard();
        }
        paste_res?;
        Ok("pasted")
    }
}

#[cfg(test)]
pub(crate) fn epoch_test_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_normalized_coords_to_send_input_space() {
        assert_eq!(
            map_norm_to_send_input(0.0, 0.0, (0, 0, 1920, 1080), (0, 0, 1920, 1080)),
            (17, 30)
        );
        assert_eq!(
            map_norm_to_send_input(500.0, 500.0, (0, 0, 1920, 1080), (0, 0, 1920, 1080)),
            (32785, 32798)
        );
        let (sx, sy) =
            map_norm_to_send_input(500.0, 500.0, (1920, 0, 1920, 1080), (0, 0, 3840, 1080));
        assert!(sx > 48000 && sx < 50000);
        assert!(sy > 32000 && sy < 33500);
    }

    #[test]
    fn generates_nonzero_event_tag_and_bumps_epoch() {
        let _epoch_guard = epoch_test_lock();
        let tag = event_tag();
        assert_ne!(tag, 0);
        let before = epoch_seq();
        let after = bump_epoch();
        assert_eq!(after, before + 1);
    }

    #[test]
    fn parses_common_virtual_keys() {
        assert_eq!(parse_vk("ctrl"), Some(VK_CONTROL));
        assert_eq!(parse_vk("primary"), Some(VK_CONTROL));
        assert_eq!(parse_vk("Enter"), Some(VK_RETURN));
        assert_eq!(parse_vk("f5"), Some(VK_F5));
        assert_eq!(parse_vk("f12"), Some(VK_F12));
        assert_eq!(parse_vk("insert"), Some(VK_INSERT));
        assert_eq!(parse_vk("+"), Some(VK_OEM_PLUS));
        assert_eq!(parse_vk("slash"), Some(VK_OEM_2));
        assert_eq!(parse_vk("a"), Some(VIRTUAL_KEY(b'A' as u16)));
        assert_eq!(parse_vk("unknown_key_xyz"), None);
    }

    #[test]
    fn parses_chords_and_extended_keys() {
        assert_eq!(parse_chord_string("ctrl+shift+s"), vec!["ctrl", "shift", "s"]);
        assert_eq!(parse_chord_string("ctrl++"), vec!["ctrl", "+"]);
        assert_eq!(parse_chord_string("+"), vec!["+"]);
        assert!(is_extended_vk(VK_LEFT));
        assert!(is_extended_vk(VK_DELETE));
        assert!(is_extended_vk(VK_LWIN));
        assert!(!is_extended_vk(VK_RETURN));
        assert!(!is_extended_vk(VIRTUAL_KEY(b'A' as u16)));
    }

    #[test]
    fn maps_negative_origin_secondary_monitor_and_wait_interruptible() {
        let (sx, sy) =
            map_norm_to_send_input(500.0, 500.0, (-1920, 0, 1920, 1080), (-1920, 0, 3840, 1080));
        assert!(sx > 16000 && sx < 17000);
        assert!(sy > 32000 && sy < 33500);

        let local_ep = std::sync::Arc::new(AtomicU64::new(42));
        assert!(wait_interruptible_with(20, 42, || local_ep.load(Ordering::Acquire)).is_ok());
        assert!(wait_interruptible_with(50, 41, || local_ep.load(Ordering::Acquire)).is_err());

        let polls = std::sync::atomic::AtomicU32::new(0);
        assert!(wait_interruptible_with(500, 42, || {
            if polls.fetch_add(1, Ordering::AcqRel) >= 2 {
                43
            } else {
                42
            }
        })
        .is_err());
        assert!(polls.load(Ordering::Acquire) >= 3);

        let displays = list_displays();
        assert!(!displays.is_empty());
        assert!(displays[0].bounds.2 > 0 && displays[0].bounds.3 > 0);
    }

    #[test]
    fn encodes_and_decodes_utf16_cjk_and_surrogates() {
        let sample = "你好 OpenDive 🚀\r\n第二行\tOK";
        let units = encode_utf16_nul(sample);
        assert_eq!(units.last(), Some(&0u16));
        assert_eq!(decode_utf16_nul(&units), sample);
        let mut with_tail = units;
        with_tail.extend_from_slice(&encode_utf16_nul("ignored"));
        assert_eq!(decode_utf16_nul(&with_tail), sample);
        assert_eq!(decode_utf16_nul(&[0]), "");
    }

    #[test]
    fn eval_uipi_token_result_fails_closed_on_access_denied() {
        assert!(eval_uipi_token_result(Some(0x2000), Some(0x2000), false));
        assert!(eval_uipi_token_result(Some(0x3000), Some(0x2000), false));
        assert!(!eval_uipi_token_result(Some(0x2000), Some(0x3000), false));
        assert!(!eval_uipi_token_result(Some(0x2000), None, true));
        assert!(eval_uipi_token_result(Some(0x2000), None, false));
    }

    #[test]
    fn clipboard_safety_and_sequence_guards_follow_act6() {
        assert!(is_clipboard_safe_to_overwrite(0, false, false));
        assert!(is_clipboard_safe_to_overwrite(2, true, false));
        assert!(!is_clipboard_safe_to_overwrite(1, false, false));
        assert!(!is_clipboard_safe_to_overwrite(3, true, true));
        assert!(should_restore_clipboard(42, 42));
        assert!(!should_restore_clipboard(42, 43));
        assert!(!should_restore_clipboard(0, 0));
    }

    #[test]
    fn raw_input_buffer_alignment_matches_rawinput() {
        assert!(std::mem::align_of::<AlignedRawInputBuf>() >= std::mem::align_of::<RAWINPUT>());
    }
}
