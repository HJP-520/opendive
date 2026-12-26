use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::OnceLock;
use std::thread;
use std::time::Duration;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, ERROR_ACCESS_DENIED, GetLastError, HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::Security::Cryptography::{BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG};
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel,
    TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Input::{
    GetRawInputData, RegisterRawInputDevices, HRAWINPUT, RAWINPUT, RAWINPUTDEVICE, RAWINPUTHEADER,
    RIDEV_INPUTSINK, RID_INPUT, RIM_TYPEKEYBOARD, RIM_TYPEMOUSE,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_KEYUP,
    KEYEVENTF_UNICODE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN,
    MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE,
    MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL,
    MOUSEINPUT, VIRTUAL_KEY, VK_BACK, VK_CONTROL, VK_DELETE, VK_DOWN, VK_END, VK_ESCAPE, VK_HOME,
    VK_LEFT, VK_LWIN, VK_MENU, VK_NEXT, VK_PRIOR, VK_RETURN, VK_RIGHT, VK_SHIFT, VK_SPACE, VK_TAB,
    VK_UP,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, GetSystemMetrics,
    GetWindowThreadProcessId, RegisterClassW, TranslateMessage, HWND_MESSAGE, MSG, SM_CXSCREEN,
    SM_CXVIRTUALSCREEN, SM_CYSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
    WINDOW_EX_STYLE, WINDOW_STYLE, WM_INPUT, WNDCLASSW,
};

const DRIFT_THRESHOLD_PX: f64 = 6.0;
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
            let mut buf = [0u8; 256];
            if size as usize <= cap {
                let got = GetRawInputData(
                    hraw,
                    RID_INPUT,
                    Some(buf.as_mut_ptr() as *mut std::ffi::c_void),
                    &mut size,
                    header_size,
                );
                if got != u32::MAX && got as usize >= std::mem::size_of::<RAWINPUTHEADER>() {
                    let raw = &*(buf.as_ptr() as *const RAWINPUT);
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
            return true;
        }
        let proc_res = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        let Ok(proc_handle) = proc_res else {
            return GetLastError() != ERROR_ACCESS_DENIED;
        };
        let mut target_tok = windows::Win32::Foundation::HANDLE::default();
        let tok_ok = OpenProcessToken(proc_handle, TOKEN_QUERY, &mut target_tok);
        let target_rid = if tok_ok.is_ok() {
            let r = token_integrity_rid(target_tok);
            let _ = CloseHandle(target_tok);
            r
        } else {
            None
        };
        let _ = CloseHandle(proc_handle);

        match (self_rid, target_rid) {
            (Some(s), Some(t)) => s >= t,
            (Some(_), None) => true,
            _ => true,
        }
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

fn key_input(vk: VIRTUAL_KEY, scan: u16, flags: windows::Win32::UI::Input::KeyboardAndMouse::KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: scan,
                dwFlags: flags,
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

pub fn move_normalized(nx: f64, ny: f64, expected_epoch: u64) -> Result<(), String> {
    if epoch_seq() != expected_epoch {
        return Err("Cancelled: epoch changed".to_string());
    }
    let (sx, sy) = map_norm_to_send_input(nx, ny, primary_monitor_bounds(), virtual_desktop_bounds());
    dispatch_inputs(&[mouse_input(
        sx,
        sy,
        0,
        MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
    )])
}

pub fn click_normalized(
    nx: f64,
    ny: f64,
    button: &str,
    count: u32,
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
    let (sx, sy) = map_norm_to_send_input(nx, ny, primary_monitor_bounds(), virtual_desktop_bounds());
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

pub fn scroll(nx: f64, ny: f64, dx: i32, dy: i32, expected_epoch: u64) -> Result<(), String> {
    move_normalized(nx, ny, expected_epoch)?;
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
        "ctrl" | "control" => Some(VK_CONTROL),
        "shift" => Some(VK_SHIFT),
        "alt" | "menu" => Some(VK_MENU),
        "win" | "meta" | "super" | "cmd" => Some(VK_LWIN),
        "enter" | "return" => Some(VK_RETURN),
        "esc" | "escape" => Some(VK_ESCAPE),
        "tab" => Some(VK_TAB),
        "space" => Some(VK_SPACE),
        "backspace" | "back" => Some(VK_BACK),
        "delete" | "del" => Some(VK_DELETE),
        "up" => Some(VK_UP),
        "down" => Some(VK_DOWN),
        "left" => Some(VK_LEFT),
        "right" => Some(VK_RIGHT),
        "home" => Some(VK_HOME),
        "end" => Some(VK_END),
        "pageup" | "pgup" => Some(VK_PRIOR),
        "pagedown" | "pgdn" => Some(VK_NEXT),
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
    let units: Vec<u16> = text.encode_utf16().collect();
    for chunk in units.chunks(16) {
        if epoch_seq() != expected_epoch {
            return Err("Cancelled: epoch changed".to_string());
        }
        let mut batch = Vec::with_capacity(chunk.len() * 2);
        for &u in chunk {
            batch.push(key_input(VIRTUAL_KEY(0), u, KEYEVENTF_UNICODE));
            batch.push(key_input(VIRTUAL_KEY(0), u, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
        }
        dispatch_inputs(&batch)?;
    }
    Ok(())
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
        let tag = event_tag();
        assert_ne!(tag, 0);
        let before = epoch_seq();
        let after = bump_epoch();
        assert_eq!(after, before + 1);
    }

    #[test]
    fn parses_common_virtual_keys() {
        assert_eq!(parse_vk("ctrl"), Some(VK_CONTROL));
        assert_eq!(parse_vk("Enter"), Some(VK_RETURN));
        assert_eq!(parse_vk("a"), Some(VIRTUAL_KEY(b'A' as u16)));
        assert_eq!(parse_vk("unknown_key_xyz"), None);
    }
}
