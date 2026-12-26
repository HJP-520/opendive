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
    CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, ReleaseDC, SelectObject,
    AC_SRC_ALPHA, AC_SRC_OVER, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, BLENDFUNCTION,
    DIB_RGB_COLORS,
};
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::HiDpi::{GetDpiForSystem, SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetCursorPos, GetMessageW,
    GetWindowRect, IsWindowVisible, LoadCursorW, PostMessageW, RegisterClassW,
    SetWindowDisplayAffinity, SetWindowPos, ShowWindow, SystemParametersInfoW, TranslateMessage,
    UpdateLayeredWindow, HWND_TOPMOST, IDC_HAND, MSG, SPI_GETWORKAREA, SWP_NOACTIVATE, SWP_NOSIZE,
    SWP_NOZORDER, SW_HIDE, SW_SHOWNOACTIVATE, ULW_ALPHA, WDA_EXCLUDEFROMCAPTURE, WM_APP,
    WM_DESTROY, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEMOVE, WM_RBUTTONUP, WNDCLASSW, WS_EX_LAYERED,
    WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{ReleaseCapture, SetCapture};

const WM_PILL_UPDATE: u32 = WM_APP + 1;
const WM_PILL_TOGGLE: u32 = WM_APP + 2;
const WM_PILL_QUIT: u32 = WM_APP + 3;

#[derive(Clone)]
struct PillState {
    label: String,
    kind: u8, // 0 = ok, 1 = active/ice, 2 = warn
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
                let scale = dpi / 96.0;
                let width = (240.0 * scale).round() as i32;
                let height = (42.0 * scale).round() as i32;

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

                let d2d_target = D2D1CreateFactory::<ID2D1Factory>(
                    D2D1_FACTORY_TYPE_SINGLE_THREADED,
                    None,
                )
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
                });

                let dwrite = DWriteCreateFactory::<IDWriteFactory>(DWRITE_FACTORY_TYPE_SHARED).ok();

                let state = Arc::new(Mutex::new(PillState {
                    label: "Ask OpenDive…".to_string(),
                    kind: 0,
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
        if let Ok(mut s) = self.shared.lock() {
            s.label = label.to_string();
            s.kind = kind;
        }
        unsafe {
            let _ = PostMessageW(HWND(self.hwnd as *mut _), WM_PILL_UPDATE, WPARAM(0), LPARAM(0));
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
    let Ok(state) = state_arc.lock() else {
        return;
    };
    let w = state.width;
    let h = state.height;
    let scale = state.scale;
    let label = state.label.clone();
    let kind = state.kind;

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
                    a: 0.22,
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
                rt.FillEllipse(
                    &D2D1_ELLIPSE {
                        point: D2D_POINT_2F {
                            x: w as f32 - 16.0 * scale,
                            y: (h as f32) / 2.0,
                        },
                        radiusX: 4.0 * scale,
                        radiusY: 4.0 * scale,
                    },
                    &dot_brush,
                );
            }

            let _ = rt.EndDraw(None, None);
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
        WM_PILL_UPDATE => {
            if let Some(state) = state_from(hwnd) {
                render_pill(hwnd, &state);
            }
            LRESULT(0)
        }
        WM_PILL_TOGGLE => {
            let show = wparam.0 != 0;
            let _ = ShowWindow(hwnd, if show { SW_SHOWNOACTIVATE } else { SW_HIDE });
            LRESULT(0)
        }
        WM_PILL_QUIT => {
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
                let (dragging, start_c, start_w) = if let Ok(s) = state.lock() {
                    (s.dragging, s.drag_start_cursor, s.drag_start_win)
                } else {
                    (false, POINT::default(), POINT::default())
                };
                if dragging {
                    let mut cur = POINT::default();
                    let _ = GetCursorPos(&mut cur);
                    let dx = cur.x - start_c.x;
                    let dy = cur.y - start_c.y;
                    if dx.abs() > 4 || dy.abs() > 4 {
                        if let Ok(mut s) = state.lock() {
                            s.moved = true;
                        }
                        let _ = SetWindowPos(
                            hwnd,
                            HWND_TOPMOST,
                            start_w.x + dx,
                            start_w.y + dy,
                            0,
                            0,
                            SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                        );
                    }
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
            let _ = ShowWindow(hwnd, SW_HIDE);
            LRESULT(0)
        }
        WM_DESTROY => {
            windows::Win32::UI::WindowsAndMessaging::PostQuitMessage(0);
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}
