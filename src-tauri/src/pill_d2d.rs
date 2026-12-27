use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, WPARAM};
use windows::Win32::Graphics::Direct2D::Common::{
    D2D1_ALPHA_MODE_PREMULTIPLIED, D2D1_COLOR_F, D2D1_GRADIENT_STOP, D2D1_PIXEL_FORMAT,
    D2D_POINT_2F, D2D_RECT_F,
};
use windows::Win32::Graphics::Direct2D::{
    D2D1CreateFactory, ID2D1DCRenderTarget, ID2D1Factory, ID2D1RenderTarget, D2D1_ELLIPSE,
    D2D1_EXTEND_MODE_CLAMP, D2D1_FACTORY_TYPE_SINGLE_THREADED, D2D1_FEATURE_LEVEL_DEFAULT,
    D2D1_GAMMA_2_2, D2D1_LINEAR_GRADIENT_BRUSH_PROPERTIES, D2D1_RENDER_TARGET_PROPERTIES,
    D2D1_RENDER_TARGET_TYPE_DEFAULT, D2D1_RENDER_TARGET_USAGE_NONE, D2D1_ROUNDED_RECT,
};
use windows::Win32::Graphics::DirectWrite::{
    DWriteCreateFactory, IDWriteFactory, DWRITE_FACTORY_TYPE_SHARED, DWRITE_FONT_STRETCH_NORMAL,
    DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_WEIGHT_SEMI_BOLD, DWRITE_PARAGRAPH_ALIGNMENT_CENTER,
    DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_WORD_WRAPPING_NO_WRAP,
};
use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM;
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, GetMonitorInfoW,
    MonitorFromPoint, ReleaseDC, SelectObject, AC_SRC_ALPHA, AC_SRC_OVER, BITMAPINFO,
    BITMAPINFOHEADER, BI_RGB, BLENDFUNCTION, DIB_RGB_COLORS, MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::HiDpi::{
    GetDpiForSystem, SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetCursorPos, GetMessageW,
    GetWindowRect, IsWindowVisible, KillTimer, LoadCursorW, PostMessageW, RegisterClassW,
    SetTimer, SetWindowDisplayAffinity, SetWindowPos, ShowWindow, SystemParametersInfoW,
    TranslateMessage, UpdateLayeredWindow, HWND_TOPMOST, IDC_HAND, MA_NOACTIVATE, MSG,
    SPI_GETWORKAREA, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER, SW_HIDE, SW_SHOWNOACTIVATE,
    ULW_ALPHA, WDA_EXCLUDEFROMCAPTURE, WM_APP, WM_DESTROY, WM_DPICHANGED, WM_LBUTTONDOWN,
    WM_LBUTTONUP, WM_MOUSEACTIVATE, WM_MOUSEMOVE, WM_RBUTTONUP, WM_TIMER, WNDCLASSW,
    WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    ReleaseCapture, SetCapture, TrackMouseEvent, TME_LEAVE, TRACKMOUSEEVENT,
};

const WM_PILL_UPDATE: u32 = WM_APP + 1;
const WM_PILL_TOGGLE: u32 = WM_APP + 2;
const WM_PILL_QUIT: u32 = WM_APP + 3;
const WM_CAPTURECHANGED: u32 = 0x0215;
const WM_PILL_MOUSELEAVE: u32 = 0x02A3;
const PILL_PULSE_TIMER_ID: usize = 1;

pub fn should_run_pulse_timer(visible: bool, kind: u8) -> bool {
    visible && kind == 1
}

unsafe fn create_d2d_target() -> Option<ID2D1DCRenderTarget> {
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

pub fn pill_dimensions_for_dpi(dpi: f32) -> (i32, i32, f32) {
    let clamped = dpi.max(96.0);
    let scale = clamped / 96.0;
    let w = (240.0 * scale).round() as i32;
    let h = (42.0 * scale).round() as i32;
    (w, h, scale)
}

pub fn clamp_rect_to_work_area(
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    work_left: i32,
    work_top: i32,
    work_right: i32,
    work_bottom: i32,
) -> (i32, i32) {
    let max_x = (work_right - w).max(work_left);
    let max_y = (work_bottom - h).max(work_top);
    (x.clamp(work_left, max_x), y.clamp(work_top, max_y))
}

#[derive(Clone)]
struct PillState {
    label: String,
    kind: u8, // 0 = ok, 1 = active/ice, 2 = warn
    hovered: bool,
    tracking_hover: bool,
    pulse_phase: u8,
    pulse_timer_on: bool,
    dragging: bool,
    moved: bool,
    drag_start_cursor: POINT,
    drag_start_win: POINT,
    visible: bool,
    on_click: Arc<dyn Fn() + Send + Sync>,
    d2d: Option<ID2D1DCRenderTarget>,
    dwrite: Option<IDWriteFactory>,
    width: i32,
    height: i32,
    scale: f32,
}

#[derive(Clone)]
pub struct PillHandle {
    hwnd: isize,
    shared: Arc<Mutex<PillState>>,
}

impl PillHandle {
    pub fn spawn(on_click: Arc<dyn Fn() + Send + Sync>) -> Result<Self, String> {
        let (tx, rx) = mpsc::channel::<Result<(isize, Arc<Mutex<PillState>>), String>>();
        thread::Builder::new()
            .name("opensky-d2d-pill".to_string())
            .spawn(move || unsafe {
                let _ = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
                let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
                let dpi = GetDpiForSystem().max(96) as f32;
                let (width, height, scale) = pill_dimensions_for_dpi(dpi);

                let hinstance: HINSTANCE = GetModuleHandleW(None).unwrap_or_default().into();
                let class_name: Vec<u16> = "OpenDiveNativePill\0".encode_utf16().collect();
                let wc = WNDCLASSW {
                    lpfnWndProc: Some(wnd_proc),
                    hInstance: hinstance,
                    hCursor: LoadCursorW(None, IDC_HAND).unwrap_or_default(),
                    lpszClassName: PCWSTR(class_name.as_ptr()),
                    ..Default::default()
                };
                let _ = RegisterClassW(&wc);

                let mut work = RECT::default();
                let _ = SystemParametersInfoW(
                    SPI_GETWORKAREA,
                    0,
                    Some(&mut work as *mut RECT as *mut _),
                    Default::default(),
                );
                let start_x = work.left + ((work.right - work.left - width) / 2).max(0);
                let start_y = work.top + (7.0 * scale).round() as i32;

                let hwnd = match CreateWindowExW(
                    WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                    PCWSTR(class_name.as_ptr()),
                    PCWSTR(class_name.as_ptr()),
                    WS_POPUP,
                    start_x,
                    start_y,
                    width,
                    height,
                    None,
                    None,
                    hinstance,
                    None,
                ) {
                    Ok(h) => h,
                    Err(e) => {
                        let _ = tx.send(Err(format!("CreateWindowExW failed: {e}")));
                        CoUninitialize();
                        return;
                    }
                };

                let _ = SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);

                let d2d_target = create_d2d_target();

                let dwrite = DWriteCreateFactory::<IDWriteFactory>(DWRITE_FACTORY_TYPE_SHARED).ok();

                let state = Arc::new(Mutex::new(PillState {
                    label: "Ask OpenDive…".to_string(),
                    kind: 0,
                    hovered: false,
                    tracking_hover: false,
                    pulse_phase: 0,
                    pulse_timer_on: false,
                    dragging: false,
                    moved: false,
                    drag_start_cursor: POINT::default(),
                    drag_start_win: POINT::default(),
                    visible: true,
                    on_click,
                    d2d: d2d_target,
                    dwrite,
                    width,
                    height,
                    scale,
                }));

                // Stash Arc raw pointer in GWLP_USERDATA.
                let raw_ptr = Arc::into_raw(state.clone());
                windows::Win32::UI::WindowsAndMessaging::SetWindowLongPtrW(
                    hwnd,
                    windows::Win32::UI::WindowsAndMessaging::GWLP_USERDATA,
                    raw_ptr as isize,
                );

                render_pill(hwnd, &state);
                let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                let _ = tx.send(Ok((hwnd.0 as isize, state)));

                let mut msg = MSG::default();
                while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }

                // Reclaim Arc to drop cleanly on thread exit.
                let _ = Arc::from_raw(raw_ptr);
                CoUninitialize();
            })
            .map_err(|e| format!("Failed to spawn pill thread: {e}"))?;

        let (hwnd, shared) = rx
            .recv()
            .map_err(|_| "Pill thread exited before init".to_string())??;
        Ok(Self { hwnd, shared })
    }

    pub fn is_valid(&self) -> bool {
        self.hwnd != 0
    }

    pub fn set_state(&self, label: &str, kind: u8) {
        let changed = if let Ok(mut s) = self.shared.lock() {
            let dirty = s.label != label || s.kind != kind;
            s.label = label.to_string();
            s.kind = kind;
            dirty
        } else {
            false
        };
        if changed && self.hwnd != 0 {
            unsafe {
                let _ = PostMessageW(HWND(self.hwnd as *mut _), WM_PILL_UPDATE, WPARAM(0), LPARAM(0));
            }
        }
    }

    pub fn current_rect(&self) -> Option<(i32, i32, i32, i32)> {
        if self.hwnd == 0 {
            return None;
        }
        unsafe {
            let mut wr = RECT::default();
            if GetWindowRect(HWND(self.hwnd as *mut _), &mut wr).is_ok() {
                Some((wr.left, wr.top, wr.right - wr.left, wr.bottom - wr.top))
            } else {
                None
            }
        }
    }

    pub fn toggle_visibility(&self) -> bool {
        let next = unsafe {
            let hwnd = HWND(self.hwnd as *mut _);
            !IsWindowVisible(hwnd).as_bool()
        };
        if let Ok(mut s) = self.shared.lock() {
            s.visible = next;
        }
        unsafe {
            let _ = PostMessageW(
                HWND(self.hwnd as *mut _),
                WM_PILL_TOGGLE,
                WPARAM(if next { 1 } else { 0 }),
                LPARAM(0),
            );
        }
        next
    }

    pub fn close(&self) {
        unsafe {
            let _ = PostMessageW(HWND(self.hwnd as *mut _), WM_PILL_QUIT, WPARAM(0), LPARAM(0));
        }
    }
}

unsafe fn state_from(hwnd: HWND) -> Option<Arc<Mutex<PillState>>> {
    let ptr = windows::Win32::UI::WindowsAndMessaging::GetWindowLongPtrW(
        hwnd,
        windows::Win32::UI::WindowsAndMessaging::GWLP_USERDATA,
    );
    if ptr == 0 {
        return None;
    }
    Arc::increment_strong_count(ptr as *const Mutex<PillState>);
    Some(Arc::from_raw(ptr as *const Mutex<PillState>))
}

unsafe fn render_pill(hwnd: HWND, state_arc: &Arc<Mutex<PillState>>) {
    let Ok(mut state) = state_arc.lock() else {
        return;
    };
    let w = state.width;
    let h = state.height;
    let scale = state.scale;
    let label = state.label.clone();
    let kind = state.kind;
    let hovered = state.hovered;
    let pulse_phase = state.pulse_phase;

    let screen_dc = GetDC(None);
    let mem_dc = CreateCompatibleDC(screen_dc);
    let bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: -h, // top-down DIB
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
        let rect = RECT {
            left: 0,
            top: 0,
            right: w,
            bottom: h,
        };
        if dc_rt.BindDC(mem_dc, &rect).is_ok() {
            rt.BeginDraw();
            rt.Clear(Some(&D2D1_COLOR_F {
                r: 0.0,
                g: 0.0,
                b: 0.0,
                a: 0.0,
            }));

            let radius = 10.0 * scale;
            let pill_rect = D2D_RECT_F {
                left: 0.5,
                top: 0.5,
                right: w as f32 - 0.5,
                bottom: h as f32 - 0.5,
            };
            let rounded = D2D1_ROUNDED_RECT {
                rect: pill_rect,
                radiusX: radius,
                radiusY: radius,
            };

            let stops = [
                D2D1_GRADIENT_STOP {
                    position: 0.0,
                    color: D2D1_COLOR_F {
                        r: 18.0 / 255.0,
                        g: 36.0 / 255.0,
                        b: 42.0 / 255.0,
                        a: 0.97,
                    },
                },
                D2D1_GRADIENT_STOP {
                    position: 1.0,
                    color: D2D1_COLOR_F {
                        r: 8.0 / 255.0,
                        g: 19.0 / 255.0,
                        b: 23.0 / 255.0,
                        a: 0.98,
                    },
                },
            ];
            if let Ok(stop_col) = rt.CreateGradientStopCollection(&stops, D2D1_GAMMA_2_2, D2D1_EXTEND_MODE_CLAMP) {
                if let Ok(bg_brush) = rt.CreateLinearGradientBrush(
                    &D2D1_LINEAR_GRADIENT_BRUSH_PROPERTIES {
                        startPoint: D2D_POINT_2F { x: 0.0, y: 0.0 },
                        endPoint: D2D_POINT_2F { x: 0.0, y: h as f32 },
                    },
                    None,
                    &stop_col,
                ) {
                    rt.FillRoundedRectangle(&rounded, &bg_brush);
                }
            }

            // Left 3px sonar teal telemetry accent rail.
            if let Ok(rail_brush) = rt.CreateSolidColorBrush(
                &D2D1_COLOR_F {
                    r: 25.0 / 255.0,
                    g: 179.0 / 255.0,
                    b: 158.0 / 255.0,
                    a: 0.95,
                },
                None,
            ) {
                let rail_rect = D2D1_ROUNDED_RECT {
                    rect: D2D_RECT_F {
                        left: 1.5,
                        top: 8.0 * scale,
                        right: 4.5 * scale,
                        bottom: h as f32 - 8.0 * scale,
                    },
                    radiusX: 1.5 * scale,
                    radiusY: 1.5 * scale,
                };
                rt.FillRoundedRectangle(&rail_rect, &rail_brush);
            }

            if let Ok(border_brush) = rt.CreateSolidColorBrush(
                &D2D1_COLOR_F {
                    r: 158.0 / 255.0,
                    g: 242.0 / 255.0,
                    b: 222.0 / 255.0,
                    a: if hovered { 0.42 } else { 0.22 },
                },
                None,
            ) {
                rt.DrawRoundedRectangle(&rounded, &border_brush, 1.0, None);
            }

            // Left sonar-teal diving emblem circle with downward chevron.
            let icon_cx = 22.0 * scale;
            let icon_cy = (h as f32) / 2.0;
            let icon_r = 11.0 * scale;
            if let Ok(icon_brush) = rt.CreateSolidColorBrush(
                &D2D1_COLOR_F {
                    r: 25.0 / 255.0,
                    g: 179.0 / 255.0,
                    b: 158.0 / 255.0,
                    a: 1.0,
                },
                None,
            ) {
                rt.FillEllipse(
                    &D2D1_ELLIPSE {
                        point: D2D_POINT_2F { x: icon_cx, y: icon_cy },
                        radiusX: icon_r,
                        radiusY: icon_r,
                    },
                    &icon_brush,
                );
            }
            if let Ok(glyph_brush) = rt.CreateSolidColorBrush(
                &D2D1_COLOR_F {
                    r: 7.0 / 255.0,
                    g: 32.0 / 255.0,
                    b: 37.0 / 255.0,
                    a: 1.0,
                },
                None,
            ) {
                rt.DrawLine(
                    D2D_POINT_2F {
                        x: icon_cx - 4.5 * scale,
                        y: icon_cy - 2.0 * scale,
                    },
                    D2D_POINT_2F {
                        x: icon_cx,
                        y: icon_cy + 3.5 * scale,
                    },
                    &glyph_brush,
                    2.0 * scale,
                    None,
                );
                rt.DrawLine(
                    D2D_POINT_2F {
                        x: icon_cx,
                        y: icon_cy + 3.5 * scale,
                    },
                    D2D_POINT_2F {
                        x: icon_cx + 4.5 * scale,
                        y: icon_cy - 2.0 * scale,
                    },
                    &glyph_brush,
                    2.0 * scale,
                    None,
                );
            }

            if let Ok(text_brush) = rt.CreateSolidColorBrush(
                &D2D1_COLOR_F {
                    r: 244.0 / 255.0,
                    g: 250.0 / 255.0,
                    b: 248.0 / 255.0,
                    a: 0.98,
                },
                None,
            ) {
                // Label text via DirectWrite.
                if let Some(ref dw) = state.dwrite {
                    let family: Vec<u16> = "Segoe UI Variable Display\0".encode_utf16().collect();
                    let locale: Vec<u16> = "en-US\0".encode_utf16().collect();
                    if let Ok(fmt) = dw.CreateTextFormat(
                        PCWSTR(family.as_ptr()),
                        None,
                        DWRITE_FONT_WEIGHT_SEMI_BOLD,
                        DWRITE_FONT_STYLE_NORMAL,
                        DWRITE_FONT_STRETCH_NORMAL,
                        13.5 * scale,
                        PCWSTR(locale.as_ptr()),
                    ) {
                        let _ = fmt.SetTextAlignment(DWRITE_TEXT_ALIGNMENT_LEADING);
                        let _ = fmt.SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER);
                        let _ = fmt.SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP);
                        let wide: Vec<u16> = label.encode_utf16().collect();
                        let text_rect = D2D_RECT_F {
                            left: 41.0 * scale,
                            top: 0.0,
                            right: w as f32 - 30.0 * scale,
                            bottom: h as f32,
                        };
                        rt.DrawText(
                            &wide,
                            &fmt,
                            &text_rect,
                            &text_brush,
                            windows::Win32::Graphics::Direct2D::D2D1_DRAW_TEXT_OPTIONS_CLIP,
                            windows::Win32::Graphics::DirectWrite::DWRITE_MEASURING_MODE_NATURAL,
                        );
                    }
                }
            }

            // Right status dot.
            let dot_color = match kind {
                1 => D2D1_COLOR_F {
                    r: 62.0 / 255.0,
                    g: 240.0 / 255.0,
                    b: 199.0 / 255.0,
                    a: 1.0,
                },
                2 => D2D1_COLOR_F {
                    r: 247.0 / 255.0,
                    g: 194.0 / 255.0,
                    b: 82.0 / 255.0,
                    a: 1.0,
                },
                _ => D2D1_COLOR_F {
                    r: 60.0 / 255.0,
                    g: 224.0 / 255.0,
                    b: 160.0 / 255.0,
                    a: 1.0,
                },
            };
            if let Ok(dot_brush) = rt.CreateSolidColorBrush(&dot_color, None) {
                let phase_rad = (pulse_phase as f32 / 16.0) * std::f32::consts::TAU;
                let pulse_r = if kind == 1 {
                    (4.0 + 0.8 * phase_rad.sin()) * scale
                } else {
                    4.0 * scale
                };
                if kind == 1 {
                    let halo_alpha = 0.16 + 0.18 * (0.5 + 0.5 * phase_rad.sin());
                    if let Ok(halo_brush) = rt.CreateSolidColorBrush(
                        &D2D1_COLOR_F {
                            r: dot_color.r,
                            g: dot_color.g,
                            b: dot_color.b,
                            a: halo_alpha,
                        },
                        None,
                    ) {
                        rt.FillEllipse(
                            &D2D1_ELLIPSE {
                                point: D2D_POINT_2F {
                                    x: w as f32 - 16.0 * scale,
                                    y: (h as f32) / 2.0,
                                },
                                radiusX: (6.5 + 1.5 * (0.5 + 0.5 * phase_rad.sin())) * scale,
                                radiusY: (6.5 + 1.5 * (0.5 + 0.5 * phase_rad.sin())) * scale,
                            },
                            &halo_brush,
                        );
                    }
                }
                rt.FillEllipse(
                    &D2D1_ELLIPSE {
                        point: D2D_POINT_2F {
                            x: w as f32 - 16.0 * scale,
                            y: (h as f32) / 2.0,
                        },
                        radiusX: pulse_r,
                        radiusY: pulse_r,
                    },
                    &dot_brush,
                );
            }

            if rt.EndDraw(None, None).is_err() {
                state.d2d = create_d2d_target();
            }
        }
    }

    let mut win_rect = RECT::default();
    let _ = GetWindowRect(hwnd, &mut win_rect);
    let dst = POINT {
        x: win_rect.left,
        y: win_rect.top,
    };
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

    SelectObject(mem_dc, old_obj);
    let _ = DeleteObject(dib);
    let _ = DeleteDC(mem_dc);
    ReleaseDC(None, screen_dc);
}

unsafe extern "system" fn wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
        WM_PILL_UPDATE => {
            if let Some(state) = state_from(hwnd) {
                let (visible, want_timer, timer_on) = if let Ok(mut s) = state.lock() {
                    let vis = s.visible;
                    let want = should_run_pulse_timer(vis, s.kind);
                    let on = s.pulse_timer_on;
                    s.pulse_timer_on = want;
                    if !want {
                        s.pulse_phase = 0;
                    }
                    (vis, want, on)
                } else {
                    (false, false, false)
                };
                if want_timer && !timer_on {
                    let _ = SetTimer(hwnd, PILL_PULSE_TIMER_ID, 120, None);
                } else if !want_timer && timer_on {
                    let _ = KillTimer(hwnd, PILL_PULSE_TIMER_ID);
                }
                if visible {
                    render_pill(hwnd, &state);
                }
            }
            LRESULT(0)
        }
        WM_TIMER => {
            if wparam.0 == PILL_PULSE_TIMER_ID {
                if let Some(state) = state_from(hwnd) {
                    let keep = if let Ok(mut s) = state.lock() {
                        if should_run_pulse_timer(s.visible, s.kind) {
                            s.pulse_phase = s.pulse_phase.wrapping_add(1) % 16;
                            true
                        } else {
                            s.pulse_timer_on = false;
                            s.pulse_phase = 0;
                            false
                        }
                    } else {
                        false
                    };
                    if !keep {
                        let _ = KillTimer(hwnd, PILL_PULSE_TIMER_ID);
                    } else {
                        render_pill(hwnd, &state);
                    }
                }
            }
            LRESULT(0)
        }
        WM_DPICHANGED => {
            let new_dpi = (wparam.0 & 0xFFFF) as f32;
            let (w, h, scale) = pill_dimensions_for_dpi(new_dpi);
            if let Some(state) = state_from(hwnd) {
                if let Ok(mut s) = state.lock() {
                    s.width = w;
                    s.height = h;
                    s.scale = scale;
                }
                if lparam.0 != 0 {
                    let suggested = *(lparam.0 as *const RECT);
                    let _ = SetWindowPos(
                        hwnd,
                        HWND_TOPMOST,
                        suggested.left,
                        suggested.top,
                        w,
                        h,
                        SWP_NOZORDER | SWP_NOACTIVATE,
                    );
                }
                render_pill(hwnd, &state);
            }
            LRESULT(0)
        }
        WM_PILL_TOGGLE => {
            let show = wparam.0 != 0;
            if let Some(state) = state_from(hwnd) {
                let (want_timer, timer_on) = if let Ok(mut s) = state.lock() {
                    s.visible = show;
                    let want = should_run_pulse_timer(show, s.kind);
                    let on = s.pulse_timer_on;
                    s.pulse_timer_on = want;
                    if !want {
                        s.pulse_phase = 0;
                    }
                    (want, on)
                } else {
                    (false, false)
                };
                if want_timer && !timer_on {
                    let _ = SetTimer(hwnd, PILL_PULSE_TIMER_ID, 120, None);
                } else if !want_timer && timer_on {
                    let _ = KillTimer(hwnd, PILL_PULSE_TIMER_ID);
                }
                if show {
                    render_pill(hwnd, &state);
                }
            }
            let _ = ShowWindow(hwnd, if show { SW_SHOWNOACTIVATE } else { SW_HIDE });
            LRESULT(0)
        }
        WM_CAPTURECHANGED => {
            if let Some(state) = state_from(hwnd) {
                if let Ok(mut s) = state.lock() {
                    s.dragging = false;
                    s.moved = false;
                }
            }
            LRESULT(0)
        }
        WM_PILL_QUIT => {
            let _ = KillTimer(hwnd, PILL_PULSE_TIMER_ID);
            let _ = DestroyWindow(hwnd);
            LRESULT(0)
        }
        WM_LBUTTONDOWN => {
            if let Some(state) = state_from(hwnd) {
                let mut cur = POINT::default();
                let _ = GetCursorPos(&mut cur);
                let mut wr = RECT::default();
                let _ = GetWindowRect(hwnd, &mut wr);
                if let Ok(mut s) = state.lock() {
                    s.dragging = true;
                    s.moved = false;
                    s.drag_start_cursor = cur;
                    s.drag_start_win = POINT {
                        x: wr.left,
                        y: wr.top,
                    };
                }
                let _ = SetCapture(hwnd);
            }
            LRESULT(0)
        }
        WM_MOUSEMOVE => {
            if let Some(state) = state_from(hwnd) {
                let (dragging, start_c, start_w, pill_w, pill_h, need_track, was_hovered) =
                    if let Ok(mut s) = state.lock() {
                        let was_h = s.hovered;
                        s.hovered = true;
                        let need_t = !s.tracking_hover;
                        s.tracking_hover = true;
                        (
                            s.dragging,
                            s.drag_start_cursor,
                            s.drag_start_win,
                            s.width,
                            s.height,
                            need_t,
                            was_h,
                        )
                    } else {
                        (false, POINT::default(), POINT::default(), 240, 42, false, true)
                    };
                if need_track {
                    let mut tme = TRACKMOUSEEVENT {
                        cbSize: std::mem::size_of::<TRACKMOUSEEVENT>() as u32,
                        dwFlags: TME_LEAVE,
                        hwndTrack: hwnd,
                        dwHoverTime: 0,
                    };
                    let _ = TrackMouseEvent(&mut tme);
                }
                if !was_hovered && !dragging {
                    render_pill(hwnd, &state);
                }
                if dragging {
                    let mut cur = POINT::default();
                    let _ = GetCursorPos(&mut cur);
                    let dx = cur.x - start_c.x;
                    let dy = cur.y - start_c.y;
                    if dx.abs() > 4 || dy.abs() > 4 {
                        if let Ok(mut s) = state.lock() {
                            s.moved = true;
                        }
                        let mut target_x = start_w.x + dx;
                        let mut target_y = start_w.y + dy;
                        let hmon = MonitorFromPoint(cur, MONITOR_DEFAULTTONEAREST);
                        let mut mi = MONITORINFO {
                            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                            ..Default::default()
                        };
                        if GetMonitorInfoW(hmon, &mut mi).as_bool() {
                            let (cx, cy) = clamp_rect_to_work_area(
                                target_x,
                                target_y,
                                pill_w,
                                pill_h,
                                mi.rcWork.left,
                                mi.rcWork.top,
                                mi.rcWork.right,
                                mi.rcWork.bottom,
                            );
                            target_x = cx;
                            target_y = cy;
                        }
                        let _ = SetWindowPos(
                            hwnd,
                            HWND_TOPMOST,
                            target_x,
                            target_y,
                            0,
                            0,
                            SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                        );
                    }
                }
            }
            LRESULT(0)
        }
        WM_PILL_MOUSELEAVE => {
            if let Some(state) = state_from(hwnd) {
                let dirty = if let Ok(mut s) = state.lock() {
                    s.tracking_hover = false;
                    let was = s.hovered;
                    s.hovered = false;
                    was
                } else {
                    false
                };
                if dirty {
                    render_pill(hwnd, &state);
                }
            }
            LRESULT(0)
        }
        WM_LBUTTONUP => {
            if let Some(state) = state_from(hwnd) {
                let _ = ReleaseCapture();
                let click_cb = if let Ok(mut s) = state.lock() {
                    let was_click = s.dragging && !s.moved;
                    s.dragging = false;
                    s.moved = false;
                    if was_click {
                        Some(s.on_click.clone())
                    } else {
                        None
                    }
                } else {
                    None
                };
                if let Some(cb) = click_cb {
                    cb();
                }
            }
            LRESULT(0)
        }
        WM_RBUTTONUP => {
            if let Some(state) = state_from(hwnd) {
                if let Ok(mut s) = state.lock() {
                    s.visible = false;
                    s.pulse_timer_on = false;
                    s.pulse_phase = 0;
                }
            }
            let _ = KillTimer(hwnd, PILL_PULSE_TIMER_ID);
            let _ = ShowWindow(hwnd, SW_HIDE);
            LRESULT(0)
        }
        WM_DESTROY => {
            let _ = KillTimer(hwnd, PILL_PULSE_TIMER_ID);
            windows::Win32::UI::WindowsAndMessaging::PostQuitMessage(0);
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_pill_inside_work_area_and_negative_secondary_monitor() {
        assert_eq!(clamp_rect_to_work_area(-50, -20, 240, 42, 0, 0, 1920, 1040), (0, 0));
        assert_eq!(clamp_rect_to_work_area(1900, 1030, 240, 42, 0, 0, 1920, 1040), (1680, 998));
        assert_eq!(
            clamp_rect_to_work_area(-2000, 100, 240, 42, -1920, 0, 0, 1040),
            (-1920, 100)
        );
        assert_eq!(
            clamp_rect_to_work_area(-100, 100, 240, 42, -1920, 0, 0, 1040),
            (-240, 100)
        );
    }

    #[test]
    fn scales_pill_dimensions_for_dpi() {
        let (w1, h1, s1) = pill_dimensions_for_dpi(96.0);
        assert_eq!((w1, h1), (240, 42));
        assert!((s1 - 1.0).abs() < 0.001);
        let (w2, h2, s2) = pill_dimensions_for_dpi(144.0);
        assert_eq!((w2, h2), (360, 63));
        assert!((s2 - 1.5).abs() < 0.001);
        let (w0, h0, _) = pill_dimensions_for_dpi(48.0);
        assert_eq!((w0, h0), (240, 42));
    }

    #[test]
    fn pill_pulse_timer_decision_respects_visibility() {
        assert!(should_run_pulse_timer(true, 1));
        assert!(!should_run_pulse_timer(false, 1));
        assert!(!should_run_pulse_timer(true, 0));
        assert!(!should_run_pulse_timer(true, 2));
    }
}
