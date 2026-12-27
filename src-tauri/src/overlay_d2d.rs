use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, WPARAM};
use windows::Win32::Graphics::Direct2D::Common::{
    D2D1_ALPHA_MODE_PREMULTIPLIED, D2D1_COLOR_F, D2D1_PIXEL_FORMAT, D2D_POINT_2F,
};
use windows::Win32::Graphics::Direct2D::{
    D2D1CreateFactory, ID2D1DCRenderTarget, ID2D1Factory, ID2D1RenderTarget, D2D1_FACTORY_TYPE_SINGLE_THREADED,
    D2D1_FEATURE_LEVEL_DEFAULT, D2D1_RENDER_TARGET_PROPERTIES, D2D1_RENDER_TARGET_TYPE_DEFAULT,
    D2D1_RENDER_TARGET_USAGE_NONE,
};
use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM;
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, ReleaseDC, SelectObject,
    AC_SRC_ALPHA, AC_SRC_OVER, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, BLENDFUNCTION, DIB_RGB_COLORS,
};
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::HiDpi::{
    SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, KillTimer, PostMessageW,
    RegisterClassW, SetTimer, SetWindowDisplayAffinity, SetWindowPos, ShowWindow, TranslateMessage,
    UpdateLayeredWindow, HTTRANSPARENT, HWND_TOPMOST, MA_NOACTIVATE, MSG, SWP_NOACTIVATE,
    SWP_NOMOVE, SWP_NOSIZE, SW_HIDE, SW_SHOWNOACTIVATE, ULW_ALPHA, WDA_EXCLUDEFROMCAPTURE, WM_APP,
    WM_DESTROY, WM_MOUSEACTIVATE, WM_NCHITTEST, WM_TIMER, WNDCLASSW, WS_EX_LAYERED,
    WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
};

const WM_RETICLE_SHOW: u32 = WM_APP + 10;
const WM_RETICLE_HIDE: u32 = WM_APP + 11;
const RETICLE_TIMER_ID: usize = 7;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ReticleRect {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    ttl_ms: u32,
}

#[allow(dead_code)]
pub fn clamp_overlay_ttl_ms(ttl_ms: u32) -> u32 {
    ttl_ms.clamp(150, 3000)
}

#[allow(dead_code)]
pub fn reticle_rect_from_norm(
    nx: f64,
    ny: f64,
    monitor: (i32, i32, i32, i32),
    size_px: i32,
) -> (i32, i32, i32, i32) {
    let (mx, my, mw, mh) = monitor;
    let s = size_px.clamp(24, 160);
    let half = s / 2;
    let cx = mx + ((nx.clamp(0.0, 1000.0) / 1000.0) * (mw.max(1) as f64)).round() as i32;
    let cy = my + ((ny.clamp(0.0, 1000.0) / 1000.0) * (mh.max(1) as f64)).round() as i32;
    (cx - half, cy - half, s, s)
}

struct OverlayState {
    d2d: Option<ID2D1DCRenderTarget>,
    rect: ReticleRect,
}

unsafe fn create_overlay_d2d_target() -> Option<ID2D1DCRenderTarget> {
    D2D1CreateFactory::<ID2D1Factory>(D2D1_FACTORY_TYPE_SINGLE_THREADED, None)
        .ok()
        .and_then(|f| {
            let props = D2D1_RENDER_TARGET_PROPERTIES {
                r#type: D2D1_RENDER_TARGET_TYPE_DEFAULT,
                pixelFormat: D2D1_PIXEL_FORMAT {
                    format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
                },
                dpiX: 96.0,
                dpiY: 96.0,
                usage: D2D1_RENDER_TARGET_USAGE_NONE,
                minLevel: D2D1_FEATURE_LEVEL_DEFAULT,
            };
            f.CreateDCRenderTarget(&props).ok()
        })
}

static OVERLAY_HANDLE: OnceLock<Option<OverlayHandle>> = OnceLock::new();

#[derive(Clone)]
struct OverlayHandle {
    hwnd: isize,
    shared: Arc<Mutex<OverlayState>>,
}

impl OverlayHandle {
    fn spawn() -> Option<Self> {
        let (tx, rx) = mpsc::channel::<Option<(isize, Arc<Mutex<OverlayState>>)>>();
        let spawned = thread::Builder::new()
            .name("opensky-reticle-overlay".to_string())
            .spawn(move || unsafe {
                let _ = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
                let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
                let hinstance: HINSTANCE = GetModuleHandleW(None).unwrap_or_default().into();
                let class_name: Vec<u16> = "OpenDiveReticleOverlay\0".encode_utf16().collect();
                let wc = WNDCLASSW {
                    lpfnWndProc: Some(overlay_wnd_proc),
                    hInstance: hinstance,
                    lpszClassName: PCWSTR(class_name.as_ptr()),
                    ..Default::default()
                };
                let _ = RegisterClassW(&wc);

                let hwnd = match CreateWindowExW(
                    WS_EX_LAYERED
                        | WS_EX_TRANSPARENT
                        | WS_EX_TOPMOST
                        | WS_EX_NOACTIVATE
                        | WS_EX_TOOLWINDOW,
                    PCWSTR(class_name.as_ptr()),
                    PCWSTR(class_name.as_ptr()),
                    WS_POPUP,
                    0,
                    0,
                    48,
                    48,
                    None,
                    None,
                    hinstance,
                    None,
                ) {
                    Ok(h) => h,
                    Err(_) => {
                        let _ = tx.send(None);
                        CoUninitialize();
                        return;
                    }
                };
                let _ = SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);

                let d2d = create_overlay_d2d_target();

                let state = Arc::new(Mutex::new(OverlayState {
                    d2d,
                    rect: ReticleRect {
                        x: 0,
                        y: 0,
                        w: 48,
                        h: 48,
                        ttl_ms: 420,
                    },
                }));
                let raw_ptr = Arc::into_raw(state.clone());
                windows::Win32::UI::WindowsAndMessaging::SetWindowLongPtrW(
                    hwnd,
                    windows::Win32::UI::WindowsAndMessaging::GWLP_USERDATA,
                    raw_ptr as isize,
                );
                let _ = tx.send(Some((hwnd.0 as isize, state)));

                let mut msg = MSG::default();
                while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                let _ = Arc::from_raw(raw_ptr);
                CoUninitialize();
            });
        if spawned.is_err() {
            return None;
        }
        let (hwnd, shared) = rx.recv().ok()??;
        Some(Self { hwnd, shared })
    }
}

unsafe fn state_from(hwnd: HWND) -> Option<Arc<Mutex<OverlayState>>> {
    let ptr = windows::Win32::UI::WindowsAndMessaging::GetWindowLongPtrW(
        hwnd,
        windows::Win32::UI::WindowsAndMessaging::GWLP_USERDATA,
    );
    if ptr == 0 {
        return None;
    }
    Arc::increment_strong_count(ptr as *const Mutex<OverlayState>);
    Some(Arc::from_raw(ptr as *const Mutex<OverlayState>))
}

unsafe fn render_reticle(hwnd: HWND, state_arc: &Arc<Mutex<OverlayState>>) {
    let Ok(mut state) = state_arc.lock() else {
        return;
    };
    let r = state.rect;
    let w = r.w.max(24);
    let h = r.h.max(24);

    let screen_dc = GetDC(None);
    let mem_dc = CreateCompatibleDC(screen_dc);
    let bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: -h,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
    let Ok(dib) = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits, None, 0) else {
        let _ = DeleteDC(mem_dc);
        ReleaseDC(None, screen_dc);
        return;
    };
    let old_obj = SelectObject(mem_dc, dib);

    if let Some(ref dc_rt) = state.d2d {
        let rt: &ID2D1RenderTarget = dc_rt;
        let rc = RECT {
            left: 0,
            top: 0,
            right: w,
            bottom: h,
        };
        if dc_rt.BindDC(mem_dc, &rc).is_ok() {
            rt.BeginDraw();
            rt.Clear(Some(&D2D1_COLOR_F {
                r: 0.0,
                g: 0.0,
                b: 0.0,
                a: 0.0,
            }));
            if let Ok(brush) = rt.CreateSolidColorBrush(
                &D2D1_COLOR_F {
                    r: 62.0 / 255.0,
                    g: 240.0 / 255.0,
                    b: 199.0 / 255.0,
                    a: 0.95,
                },
                None,
            ) {
                let pad = 3.0f32;
                let arm = ((w.min(h) as f32) * 0.28).max(6.0);
                let l = pad;
                let t = pad;
                let ri = w as f32 - pad;
                let b = h as f32 - pad;
                let stroke = 2.5f32;
                // 4 Abyssal Telemetry corner brackets
                rt.DrawLine(D2D_POINT_2F { x: l, y: t }, D2D_POINT_2F { x: l + arm, y: t }, &brush, stroke, None);
                rt.DrawLine(D2D_POINT_2F { x: l, y: t }, D2D_POINT_2F { x: l, y: t + arm }, &brush, stroke, None);
                rt.DrawLine(D2D_POINT_2F { x: ri, y: t }, D2D_POINT_2F { x: ri - arm, y: t }, &brush, stroke, None);
                rt.DrawLine(D2D_POINT_2F { x: ri, y: t }, D2D_POINT_2F { x: ri, y: t + arm }, &brush, stroke, None);
                rt.DrawLine(D2D_POINT_2F { x: l, y: b }, D2D_POINT_2F { x: l + arm, y: b }, &brush, stroke, None);
                rt.DrawLine(D2D_POINT_2F { x: l, y: b }, D2D_POINT_2F { x: l, y: b - arm }, &brush, stroke, None);
                rt.DrawLine(D2D_POINT_2F { x: ri, y: b }, D2D_POINT_2F { x: ri - arm, y: b }, &brush, stroke, None);
                rt.DrawLine(D2D_POINT_2F { x: ri, y: b }, D2D_POINT_2F { x: ri, y: b - arm }, &brush, stroke, None);
            }
            if rt.EndDraw(None, None).is_err() {
                state.d2d = create_overlay_d2d_target();
            }
        }
    }

    let dst = POINT { x: r.x, y: r.y };
    let size = SIZE { cx: w, cy: h };
    let src = POINT { x: 0, y: 0 };
    let blend = BLENDFUNCTION {
        BlendOp: AC_SRC_OVER as u8,
        BlendFlags: 0,
        SourceConstantAlpha: 255,
        AlphaFormat: AC_SRC_ALPHA as u8,
    };
    let _ = UpdateLayeredWindow(
        hwnd,
        screen_dc,
        Some(&dst),
        Some(&size),
        mem_dc,
        Some(&src),
        COLORREF(0),
        Some(&blend),
        ULW_ALPHA,
    );
    let _ = SetWindowPos(
        hwnd,
        HWND_TOPMOST,
        0,
        0,
        0,
        0,
        SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE,
    );

    SelectObject(mem_dc, old_obj);
    let _ = DeleteObject(dib);
    let _ = DeleteDC(mem_dc);
    ReleaseDC(None, screen_dc);
}

unsafe extern "system" fn overlay_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
        WM_NCHITTEST => LRESULT(HTTRANSPARENT as isize),
        WM_RETICLE_SHOW => {
            if let Some(state) = state_from(hwnd) {
                let ttl = state.lock().map(|s| s.rect.ttl_ms).unwrap_or(420);
                render_reticle(hwnd, &state);
                let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                let _ = SetTimer(hwnd, RETICLE_TIMER_ID, ttl, None);
            }
            LRESULT(0)
        }
        WM_RETICLE_HIDE => {
            let _ = KillTimer(hwnd, RETICLE_TIMER_ID);
            let _ = ShowWindow(hwnd, SW_HIDE);
            LRESULT(0)
        }
        WM_TIMER => {
            if wparam.0 == RETICLE_TIMER_ID {
                let _ = KillTimer(hwnd, RETICLE_TIMER_ID);
                let _ = ShowWindow(hwnd, SW_HIDE);
            }
            LRESULT(0)
        }
        WM_DESTROY => {
            let _ = KillTimer(hwnd, RETICLE_TIMER_ID);
            windows::Win32::UI::WindowsAndMessaging::PostQuitMessage(0);
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

#[allow(dead_code)]
pub fn show_reticle(nx: f64, ny: f64, monitor: (i32, i32, i32, i32), size_px: i32, ttl_ms: u32) {
    let Some(handle) = OVERLAY_HANDLE.get_or_init(OverlayHandle::spawn).as_ref() else {
        return;
    };
    let (x, y, w, h) = reticle_rect_from_norm(nx, ny, monitor, size_px);
    if let Ok(mut s) = handle.shared.lock() {
        s.rect = ReticleRect {
            x,
            y,
            w,
            h,
            ttl_ms: clamp_overlay_ttl_ms(ttl_ms),
        };
    }
    unsafe {
        let _ = PostMessageW(HWND(handle.hwnd as *mut _), WM_RETICLE_SHOW, WPARAM(0), LPARAM(0));
    }
}

#[allow(dead_code)]
pub fn hide_reticle() {
    if let Some(Some(handle)) = OVERLAY_HANDLE.get() {
        unsafe {
            let _ = PostMessageW(HWND(handle.hwnd as *mut _), WM_RETICLE_HIDE, WPARAM(0), LPARAM(0));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_reticle_geometry_and_clamps_ttl() {
        assert_eq!(clamp_overlay_ttl_ms(10), 150);
        assert_eq!(clamp_overlay_ttl_ms(500), 500);
        assert_eq!(clamp_overlay_ttl_ms(9999), 3000);
        assert_eq!(reticle_rect_from_norm(500.0, 500.0, (0, 0, 1920, 1080), 48), (936, 516, 48, 48));
        assert_eq!(reticle_rect_from_norm(0.0, 0.0, (-1920, 0, 1920, 1080), 10), (-1932, -12, 24, 24));
    }
}
