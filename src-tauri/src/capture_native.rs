use serde::{Deserialize, Serialize};
use std::ffi::c_void;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;
use windows::core::GUID;
use windows::Win32::Foundation::{HGLOBAL, HWND};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, ReleaseDC,
    SelectObject, SetBrushOrgEx, SetStretchBltMode, StretchBlt, BITMAPINFO, BITMAPINFOHEADER,
    BI_RGB, DIB_RGB_COLORS, HALFTONE, HBITMAP, HDC, HGDIOBJ, SRCCOPY,
};
use windows::Win32::Graphics::Imaging::{
    CLSID_WICImagingFactory, GUID_ContainerFormatJpeg, GUID_ContainerFormatPng,
    GUID_WICPixelFormat24bppBGR, GUID_WICPixelFormat32bppBGRA, IWICImagingFactory,
    WICBitmapEncoderNoCache,
};
use windows::Win32::System::Com::StructuredStorage::{
    CreateStreamOnHGlobal, GetHGlobalFromStream,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};
use crate::input_native::active_monitor_bounds;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct NormRegion {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl NormRegion {
    pub fn validate(&self) -> Result<(), String> {
        if ![self.x, self.y, self.w, self.h].iter().all(|v| v.is_finite()) {
            return Err("Invalid region coordinates.".to_string());
        }
        if self.x < 0.0
            || self.y < 0.0
            || self.w <= 0.0
            || self.h <= 0.0
            || self.x + self.w > 1000.0
            || self.y + self.h > 1000.0
        {
            return Err("Region out of normalized bounds [0, 1000].".to_string());
        }
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct CapturedFrame {
    pub width: u32,
    pub height: u32,
    pub bgra: Vec<u8>,
    #[allow(dead_code)]
    pub bounds: (i32, i32, i32, i32),
    pub region: Option<NormRegion>,
    pub capture_ms: f64,
    pub backend: &'static str,
    pub unchanged: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffResult {
    pub changed: bool,
    pub changed_pixels: usize,
    pub total_pixels: usize,
    pub ratio: f64,
    pub caret_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changed_rect: Option<[f64; 4]>,
}

struct CachedDib {
    width: i32,
    height: i32,
    mem_dc: isize,
    dib: isize,
    old_obj: isize,
    bits_ptr: usize,
}

impl Drop for CachedDib {
    fn drop(&mut self) {
        unsafe {
            if self.mem_dc != 0 {
                let mem_dc = HDC(self.mem_dc as *mut c_void);
                if self.old_obj != 0 {
                    SelectObject(mem_dc, HGDIOBJ(self.old_obj as *mut c_void));
                }
                if self.dib != 0 {
                    let _ = DeleteObject(HBITMAP(self.dib as *mut c_void));
                }
                let _ = DeleteDC(mem_dc);
            }
        }
    }
}

static DIB_CACHE: OnceLock<Mutex<Option<CachedDib>>> = OnceLock::new();

fn dib_cache() -> &'static Mutex<Option<CachedDib>> {
    DIB_CACHE.get_or_init(|| Mutex::new(None))
}

pub fn release_capture_surface() {
    crate::dxgi_capture::release_dxgi_surface();
    if let Ok(mut guard) = dib_cache().lock() {
        *guard = None;
    }
}

#[derive(Debug, Clone, Copy)]
pub struct SomBox {
    pub label_num: usize,
    pub left: f64,
    pub top: f64,
    pub w: f64,
    pub h: f64,
}

const DIGIT_FONT_5X7: [[u8; 7]; 10] = [
    [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110], // 0
    [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110], // 1
    [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111], // 2
    [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110], // 3
    [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010], // 4
    [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110], // 5
    [0b01110, 0b10000, 0b11110, 0b10001, 0b10001, 0b10001, 0b01110], // 6
    [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000], // 7
    [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110], // 8
    [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b11100], // 9
];

#[inline]
fn set_px(buf: &mut [u8], w: usize, h: usize, x: i32, y: i32, bgra: [u8; 4]) {
    if x < 0 || y < 0 || x as usize >= w || y as usize >= h {
        return;
    }
    let idx = (y as usize * w + x as usize) * 4;
    if idx + 3 < buf.len() {
        buf[idx] = bgra[0];
        buf[idx + 1] = bgra[1];
        buf[idx + 2] = bgra[2];
        buf[idx + 3] = bgra[3];
    }
}

fn fill_rect(buf: &mut [u8], w: usize, h: usize, x0: i32, y0: i32, rw: i32, rh: i32, bgra: [u8; 4]) {
    let sx = x0.max(0);
    let sy = y0.max(0);
    let ex = (x0 + rw).min(w as i32);
    let ey = (y0 + rh).min(h as i32);
    for y in sy..ey {
        for x in sx..ex {
            set_px(buf, w, h, x, y, bgra);
        }
    }
}

fn draw_rect_outline(
    buf: &mut [u8],
    w: usize,
    h: usize,
    x0: i32,
    y0: i32,
    x1: i32,
    y1: i32,
    thickness: i32,
    bgra: [u8; 4],
) {
    let t = thickness.max(1);
    let rw = (x1 - x0).max(1);
    let rh = (y1 - y0).max(1);
    fill_rect(buf, w, h, x0, y0, rw, t, bgra);
    fill_rect(buf, w, h, x0, y1 - t, rw, t, bgra);
    fill_rect(buf, w, h, x0, y0, t, rh, bgra);
    fill_rect(buf, w, h, x1 - t, y0, t, rh, bgra);
}

fn draw_som_badge(buf: &mut [u8], w: usize, h: usize, x0: i32, y0: i32, label_num: usize) {
    let digits: Vec<usize> = label_num
        .to_string()
        .bytes()
        .filter_map(|b| if b.is_ascii_digit() { Some((b - b'0') as usize) } else { None })
        .collect();
    if digits.is_empty() {
        return;
    }
    let scale = if w >= 1200 { 2 } else { 1 };
    let pad_x = 3 * scale;
    let pad_y = 2 * scale;
    let glyph_w = 5 * scale;
    let glyph_h = 7 * scale;
    let gap = 1 * scale;
    let badge_w = pad_x * 2 + (digits.len() as i32) * glyph_w + ((digits.len() as i32) - 1) * gap;
    let badge_h = pad_y * 2 + glyph_h;
    let bx = x0.clamp(0, (w as i32 - badge_w).max(0));
    let by = (y0 - badge_h).max(0).min((h as i32 - badge_h).max(0));

    // Abyssal Telemetry dark navy-teal pill + sonar border + crisp white digits
    let bg = [0x25, 0x20, 0x07, 0xFF]; // #072025
    let border = [0xC7, 0xF0, 0x3E, 0xFF]; // #3EF0C7
    let fg = [0xF8, 0xFA, 0xF4, 0xFF]; // #F4FAF8
    fill_rect(buf, w, h, bx, by, badge_w, badge_h, bg);
    draw_rect_outline(buf, w, h, bx, by, bx + badge_w, by + badge_h, 1, border);
    for (di, &d) in digits.iter().enumerate() {
        let gx = bx + pad_x + (di as i32) * (glyph_w + gap);
        let gy = by + pad_y;
        let rows = DIGIT_FONT_5X7[d];
        for (ry, &mask) in rows.iter().enumerate() {
            for rx in 0..5 {
                if (mask & (1 << (4 - rx))) != 0 {
                    fill_rect(
                        buf,
                        w,
                        h,
                        gx + rx * scale,
                        gy + (ry as i32) * scale,
                        scale,
                        scale,
                        fg,
                    );
                }
            }
        }
    }
}

pub fn annotate_som_bgra(bgra: &[u8], width: u32, height: u32, boxes: &[SomBox]) -> Vec<u8> {
    let mut out = bgra.to_vec();
    let w = width as usize;
    let h = height as usize;
    if w < 4 || h < 4 || out.len() < w * h * 4 {
        return out;
    }
    let stroke = [0x9E, 0xB3, 0x19, 0xFF]; // #19B39E sonar teal in BGRA
    for b in boxes.iter().take(64) {
        if ![b.left, b.top, b.w, b.h].iter().all(|v| v.is_finite()) || b.w <= 0.0 || b.h <= 0.0 {
            continue;
        }
        let x0 = ((b.left.clamp(0.0, 1000.0) / 1000.0) * (w as f64)).round() as i32;
        let y0 = ((b.top.clamp(0.0, 1000.0) / 1000.0) * (h as f64)).round() as i32;
        let x1 = (((b.left + b.w).clamp(0.0, 1000.0) / 1000.0) * (w as f64)).round() as i32;
        let y1 = (((b.top + b.h).clamp(0.0, 1000.0) / 1000.0) * (h as f64)).round() as i32;
        if x1 <= x0 + 2 || y1 <= y0 + 2 {
            continue;
        }
        draw_rect_outline(&mut out, w, h, x0, y0, x1, y1, 2, stroke);
        draw_som_badge(&mut out, w, h, x0, y0, b.label_num);
    }
    out
}

pub fn capture_screen_on(
    monitor: (i32, i32, i32, i32),
    region: Option<NormRegion>,
    max_dim: u32,
) -> Result<CapturedFrame, String> {
    let start = Instant::now();
    if let Some(ref r) = region {
        r.validate()?;
    }
    if let Ok(dxgi) = crate::dxgi_capture::try_capture_dxgi(monitor, region, max_dim) {
        let capture_ms = (start.elapsed().as_secs_f64() * 1000.0 * 10.0).round() / 10.0;
        return Ok(CapturedFrame {
            width: dxgi.width,
            height: dxgi.height,
            bgra: dxgi.bgra,
            bounds: monitor,
            region,
            capture_ms,
            backend: "dxgi",
            unchanged: dxgi.unchanged,
        });
    }
    let (mx, my, mw, mh) = monitor;
    let (src_x, src_y, src_w, src_h) = if let Some(r) = region {
        let sx = mx + ((r.x / 1000.0) * mw as f64).floor() as i32;
        let sy = my + ((r.y / 1000.0) * mh as f64).floor() as i32;
        let sw = ((r.w / 1000.0) * mw as f64).ceil().max(1.0) as i32;
        let sh = ((r.h / 1000.0) * mh as f64).ceil().max(1.0) as i32;
        (
            sx.clamp(mx, mx + mw - 1),
            sy.clamp(my, my + mh - 1),
            sw.min(mx + mw - sx).max(1),
            sh.min(my + mh - sy).max(1),
        )
    } else {
        (mx, my, mw, mh)
    };

    let (dst_w, dst_h) = if region.is_some() || max_dim == 0 {
        (src_w, src_h)
    } else {
        let long = src_w.max(src_h) as f64;
        if long > max_dim as f64 {
            let scale = max_dim as f64 / long;
            (
                ((src_w as f64 * scale).round() as i32).max(1),
                ((src_h as f64 * scale).round() as i32).max(1),
            )
        } else {
            (src_w, src_h)
        }
    };

    unsafe {
        let screen_dc = GetDC(HWND::default());
        if screen_dc.0.is_null() {
            return Err("GetDC failed.".to_string());
        }
        let mut cache_guard = dib_cache()
            .lock()
            .map_err(|_| {
                ReleaseDC(HWND::default(), screen_dc);
                "DIB cache lock poisoned.".to_string()
            })?;
        let need_alloc = match cache_guard.as_ref() {
            Some(c) => c.width != dst_w || c.height != dst_h,
            None => true,
        };
        if need_alloc {
            *cache_guard = None;
            let mem_dc = CreateCompatibleDC(screen_dc);
            if mem_dc.0.is_null() {
                ReleaseDC(HWND::default(), screen_dc);
                return Err("CreateCompatibleDC failed.".to_string());
            }
            let bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: dst_w,
                    biHeight: -dst_h, // top-down DIB
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits_ptr: *mut c_void = std::ptr::null_mut();
            let dib = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits_ptr, None, 0);
            let Ok(dib) = dib else {
                let _ = DeleteDC(mem_dc);
                ReleaseDC(HWND::default(), screen_dc);
                return Err("CreateDIBSection failed.".to_string());
            };
            if bits_ptr.is_null() {
                let _ = DeleteObject(dib);
                let _ = DeleteDC(mem_dc);
                ReleaseDC(HWND::default(), screen_dc);
                return Err("DIB buffer pointer is null.".to_string());
            }
            let old_obj = SelectObject(mem_dc, dib);
            *cache_guard = Some(CachedDib {
                width: dst_w,
                height: dst_h,
                mem_dc: mem_dc.0 as isize,
                dib: dib.0 as isize,
                old_obj: old_obj.0 as isize,
                bits_ptr: bits_ptr as usize,
            });
        }
        let cached = cache_guard.as_ref().unwrap();
        let mem_dc = HDC(cached.mem_dc as *mut c_void);
        let bits_ptr = cached.bits_ptr as *const u8;
        let blit_ok = if dst_w == src_w && dst_h == src_h {
            BitBlt(mem_dc, 0, 0, dst_w, dst_h, screen_dc, src_x, src_y, SRCCOPY).is_ok()
        } else {
            SetStretchBltMode(mem_dc, HALFTONE);
            let _ = SetBrushOrgEx(mem_dc, 0, 0, None);
            StretchBlt(
                mem_dc, 0, 0, dst_w, dst_h, screen_dc, src_x, src_y, src_w, src_h, SRCCOPY,
            )
            .as_bool()
        };
        let pixel_count = (dst_w as usize) * (dst_h as usize);
        let byte_len = pixel_count * 4;
        let mut bgra: Vec<u8> = Vec::with_capacity(byte_len);
        if blit_ok {
            let src_u32 = bits_ptr as *const u32;
            let dst_u32 = bgra.as_mut_ptr() as *mut u32;
            for i in 0..pixel_count {
                let px = std::ptr::read_unaligned(src_u32.add(i)) | 0xFF00_0000;
                std::ptr::write_unaligned(dst_u32.add(i), px);
            }
            bgra.set_len(byte_len);
        }
        drop(cache_guard);
        ReleaseDC(HWND::default(), screen_dc);
        if !blit_ok {
            return Err("Screen BitBlt/StretchBlt failed.".to_string());
        }
        let capture_ms = (start.elapsed().as_secs_f64() * 1000.0 * 10.0).round() / 10.0;
        Ok(CapturedFrame {
            width: dst_w as u32,
            height: dst_h as u32,
            bgra,
            bounds: (src_x, src_y, src_w, src_h),
            region,
            capture_ms,
            backend: "gdi",
            unchanged: false,
        })
    }
}

pub fn capture_screen(
    region: Option<NormRegion>,
    max_dim: u32,
) -> Result<CapturedFrame, String> {
    capture_screen_on(active_monitor_bounds(), region, max_dim)
}

pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((input.len() + 2) / 3) * 4);
    let mut i = 0;
    while i + 3 <= input.len() {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | (input[i + 2] as u32);
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
        out.push(TABLE[(n & 0x3F) as usize] as char);
        i += 3;
    }
    let rem = input.len() - i;
    if rem == 1 {
        let n = (input[i] as u32) << 16;
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        out.push('=');
        out.push('=');
    } else if rem == 2 {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8);
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
        out.push('=');
    }
    out
}

fn encode_with_wic(
    pixels: &[u8],
    width: u32,
    height: u32,
    stride: u32,
    pixel_fmt: &GUID,
    container_fmt: &GUID,
) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 || pixels.is_empty() {
        return Err("Empty image buffer.".to_string());
    }
    unsafe {
        // Ignore RPC_E_CHANGED_MODE if caller thread is already initialized as STA.
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let factory: IWICImagingFactory =
            CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)
                .map_err(|e| format!("WIC factory failed: {e}"))?;
        let stream = CreateStreamOnHGlobal(HGLOBAL::default(), true)
            .map_err(|e| format!("CreateStreamOnHGlobal failed: {e}"))?;
        let encoder = factory
            .CreateEncoder(container_fmt, std::ptr::null())
            .map_err(|e| format!("CreateEncoder failed: {e}"))?;
        encoder
            .Initialize(&stream, WICBitmapEncoderNoCache)
            .map_err(|e| format!("Encoder init failed: {e}"))?;
        let mut frame = None;
        let mut props = None;
        encoder
            .CreateNewFrame(&mut frame, &mut props)
            .map_err(|e| format!("CreateNewFrame failed: {e}"))?;
        let frame = frame.ok_or_else(|| "WIC frame is null.".to_string())?;
        frame
            .Initialize(props.as_ref())
            .map_err(|e| format!("Frame init failed: {e}"))?;
        frame
            .SetSize(width, height)
            .map_err(|e| format!("Frame SetSize failed: {e}"))?;
        let mut fmt = *pixel_fmt;
        frame
            .SetPixelFormat(&mut fmt)
            .map_err(|e| format!("Frame SetPixelFormat failed: {e}"))?;
        frame
            .WritePixels(height, stride, pixels)
            .map_err(|e| format!("Frame WritePixels failed: {e}"))?;
        frame
            .Commit()
            .map_err(|e| format!("Frame Commit failed: {e}"))?;
        encoder
            .Commit()
            .map_err(|e| format!("Encoder Commit failed: {e}"))?;

        let hglobal = GetHGlobalFromStream(&stream)
            .map_err(|e| format!("GetHGlobalFromStream failed: {e}"))?;
        let size = GlobalSize(hglobal);
        if size == 0 {
            return Err("Encoded image stream is empty.".to_string());
        }
        let ptr = GlobalLock(hglobal);
        if ptr.is_null() {
            return Err("GlobalLock failed.".to_string());
        }
        let bytes = std::slice::from_raw_parts(ptr as *const u8, size).to_vec();
        let _ = GlobalUnlock(hglobal);
        Ok(bytes)
    }
}

pub fn encode_jpeg_bytes(bgra: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let pixel_count = (width as usize) * (height as usize);
    if bgra.len() < pixel_count * 4 {
        return Err("BGRA buffer too small for dimensions.".to_string());
    }
    let mut bgr = Vec::with_capacity(pixel_count * 3);
    for px in bgra[..pixel_count * 4].chunks_exact(4) {
        bgr.push(px[0]);
        bgr.push(px[1]);
        bgr.push(px[2]);
    }
    encode_with_wic(
        &bgr,
        width,
        height,
        width * 3,
        &GUID_WICPixelFormat24bppBGR,
        &GUID_ContainerFormatJpeg,
    )
}

pub fn encode_png_bytes(bgra: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let pixel_count = (width as usize) * (height as usize);
    if bgra.len() < pixel_count * 4 {
        return Err("BGRA buffer too small for dimensions.".to_string());
    }
    encode_with_wic(
        &bgra[..pixel_count * 4],
        width,
        height,
        width * 4,
        &GUID_WICPixelFormat32bppBGRA,
        &GUID_ContainerFormatPng,
    )
}

#[allow(dead_code)]
pub fn encode_jpeg_data_url(bgra: &[u8], width: u32, height: u32) -> Result<String, String> {
    let bytes = encode_jpeg_bytes(bgra, width, height)?;
    Ok(format!("data:image/jpeg;base64,{}", base64_encode(&bytes)))
}

#[allow(dead_code)]
pub fn encode_png_data_url(bgra: &[u8], width: u32, height: u32) -> Result<String, String> {
    let bytes = encode_png_bytes(bgra, width, height)?;
    Ok(format!("data:image/png;base64,{}", base64_encode(&bytes)))
}

pub fn compute_patch_dhash(
    bgra: &[u8],
    width: u32,
    height: u32,
    nx: f64,
    ny: f64,
    patch_px: u32,
) -> u64 {
    if width < 2 || height < 2 || bgra.len() < (width as usize) * (height as usize) * 4 {
        return 0;
    }
    let w = width as usize;
    let h = height as usize;
    let side = patch_px.clamp(8, 256) as usize;
    let half = side / 2;
    let cx = ((nx.clamp(0.0, 1000.0) / 1000.0) * (w as f64)).round() as isize;
    let cy = ((ny.clamp(0.0, 1000.0) / 1000.0) * (h as f64)).round() as isize;
    let x0 = (cx - half as isize).clamp(0, (w.saturating_sub(2)) as isize) as usize;
    let y0 = (cy - half as isize).clamp(0, (h.saturating_sub(2)) as isize) as usize;
    let pw = side.min(w - x0).max(2);
    let ph = side.min(h - y0).max(1);

    let mut luma = [0u32; 9 * 8];
    for row in 0..8usize {
        let sy = (y0 + (row * ph) / 8).min(h - 1);
        for col in 0..9usize {
            let sx = (x0 + (col * pw) / 9).min(w - 1);
            let idx = (sy * w + sx) * 4;
            let b = bgra[idx] as u32;
            let g = bgra[idx + 1] as u32;
            let r = bgra[idx + 2] as u32;
            luma[row * 9 + col] = (r * 77 + g * 150 + b * 29) >> 8;
        }
    }
    let mut hash = 0u64;
    let mut bit = 0u32;
    for row in 0..8usize {
        for col in 0..8usize {
            if luma[row * 9 + col] > luma[row * 9 + col + 1] {
                hash |= 1u64 << bit;
            }
            bit += 1;
        }
    }
    hash
}

pub const TILE_GRID: usize = 6;
pub const TILE_COUNT: usize = TILE_GRID * TILE_GRID;

pub fn tile_index_for_norm(nx: f64, ny: f64) -> usize {
    let col = ((nx.clamp(0.0, 999.999) / 1000.0) * (TILE_GRID as f64))
        .floor()
        .clamp(0.0, (TILE_GRID - 1) as f64) as usize;
    let row = ((ny.clamp(0.0, 999.999) / 1000.0) * (TILE_GRID as f64))
        .floor()
        .clamp(0.0, (TILE_GRID - 1) as f64) as usize;
    row * TILE_GRID + col
}

pub fn compute_tile_dhashes(bgra: &[u8], width: u32, height: u32) -> [u64; TILE_COUNT] {
    let mut out = [0u64; TILE_COUNT];
    if width < 2 || height < 1 || bgra.len() < (width as usize) * (height as usize) * 4 {
        return out;
    }
    let w = width as usize;
    let h = height as usize;
    for row in 0..TILE_GRID {
        let y0 = (row * h) / TILE_GRID;
        let y1 = (((row + 1) * h) / TILE_GRID).max(y0 + 1).min(h);
        let th = y1 - y0;
        for col in 0..TILE_GRID {
            let x0 = (col * w) / TILE_GRID;
            let x1 = (((col + 1) * w) / TILE_GRID).max(x0 + 1).min(w);
            let tw = x1 - x0;
            let mut luma = [0u32; 9 * 8];
            for r in 0..8usize {
                let sy = (y0 + (r * th) / 8).min(h - 1);
                for c in 0..9usize {
                    let sx = (x0 + (c * tw) / 9).min(w - 1);
                    let idx = (sy * w + sx) * 4;
                    let b = bgra[idx] as u32;
                    let g = bgra[idx + 1] as u32;
                    let red = bgra[idx + 2] as u32;
                    luma[r * 9 + c] = (red * 77 + g * 150 + b * 29) >> 8;
                }
            }
            let mut hash = 0u64;
            let mut bit = 0u32;
            for r in 0..8usize {
                for c in 0..8usize {
                    if luma[r * 9 + c] > luma[r * 9 + c + 1] {
                        hash |= 1u64 << bit;
                    }
                    bit += 1;
                }
            }
            out[row * TILE_GRID + col] = hash;
        }
    }
    out
}

pub fn check_tile_drift(
    expected: &[u64; TILE_COUNT],
    actual: &[u64; TILE_COUNT],
    nx: f64,
    ny: f64,
    max_hamming: u32,
) -> Result<u32, u32> {
    let idx = tile_index_for_norm(nx, ny);
    let dist = hamming_distance(expected[idx], actual[idx]);
    if dist <= max_hamming {
        Ok(dist)
    } else {
        Err(dist)
    }
}

pub fn compute_dhash(bgra: &[u8], width: u32, height: u32) -> u64 {
    if width < 2 || height < 1 || bgra.len() < (width as usize) * (height as usize) * 4 {
        return 0;
    }
    let mut luma = [0u32; 9 * 8];
    let w = width as usize;
    let h = height as usize;
    for row in 0..8usize {
        let sy = ((row * h) / 8).min(h - 1);
        for col in 0..9usize {
            let sx = ((col * w) / 9).min(w - 1);
            let idx = (sy * w + sx) * 4;
            let b = bgra[idx] as u32;
            let g = bgra[idx + 1] as u32;
            let r = bgra[idx + 2] as u32;
            luma[row * 9 + col] = (r * 77 + g * 150 + b * 29) >> 8;
        }
    }
    let mut hash = 0u64;
    let mut bit = 0u32;
    for row in 0..8usize {
        for col in 0..8usize {
            let left = luma[row * 9 + col];
            let right = luma[row * 9 + col + 1];
            if left > right {
                hash |= 1u64 << bit;
            }
            bit += 1;
        }
    }
    hash
}

pub fn hamming_distance(a: u64, b: u64) -> u32 {
    (a ^ b).count_ones()
}

pub fn analyze_diff_u32(
    before: &[u8],
    after: &[u8],
    width: u32,
    height: u32,
    threshold: u8,
) -> DiffResult {
    let w = width as usize;
    let h = height as usize;
    let total = w * h;
    if total == 0 || before.len() < total * 4 || after.len() < total * 4 {
        return DiffResult {
            changed: false,
            changed_pixels: 0,
            total_pixels: total,
            ratio: 0.0,
            caret_only: false,
            changed_rect: None,
        };
    }
    let thr = threshold as i32;
    let mut changed_pixels = 0usize;
    let mut min_x = w;
    let mut min_y = h;
    let mut max_x = 0usize;
    let mut max_y = 0usize;

    for y in 0..h {
        let row_off = y * w * 4;
        for x in 0..w {
            let i = row_off + x * 4;
            let p1 = u32::from_ne_bytes([before[i], before[i + 1], before[i + 2], before[i + 3]]);
            let p2 = u32::from_ne_bytes([after[i], after[i + 1], after[i + 2], after[i + 3]]);
            if p1 == p2 {
                continue;
            }
            let db = (before[i] as i32 - after[i] as i32).abs();
            let dg = (before[i + 1] as i32 - after[i + 1] as i32).abs();
            let dr = (before[i + 2] as i32 - after[i + 2] as i32).abs();
            if dr > thr || dg > thr || db > thr {
                changed_pixels += 1;
                if x < min_x {
                    min_x = x;
                }
                if x > max_x {
                    max_x = x;
                }
                if y < min_y {
                    min_y = y;
                }
                if y > max_y {
                    max_y = y;
                }
            }
        }
    }

    if changed_pixels == 0 {
        return DiffResult {
            changed: false,
            changed_pixels: 0,
            total_pixels: total,
            ratio: 0.0,
            caret_only: false,
            changed_rect: None,
        };
    }

    let diff_w = max_x - min_x + 1;
    let diff_h = max_y - min_y + 1;
    let caret_only = diff_w <= 4 && diff_h <= 48;
    let ratio = ((changed_pixels as f64 / total as f64) * 10000.0).round() / 10000.0;
    let norm = [
        ((min_x as f64 / w as f64) * 1000.0 * 10.0).round() / 10.0,
        ((min_y as f64 / h as f64) * 1000.0 * 10.0).round() / 10.0,
        ((diff_w as f64 / w as f64) * 1000.0 * 10.0).round() / 10.0,
        ((diff_h as f64 / h as f64) * 1000.0 * 10.0).round() / 10.0,
    ];
    DiffResult {
        changed: !caret_only,
        changed_pixels,
        total_pixels: total,
        ratio,
        caret_only,
        changed_rect: Some(norm),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dhash_and_hamming_distance_work() {
        let mut grad = vec![0u8; 32 * 16 * 4];
        for y in 0..16 {
            for x in 0..32 {
                let v = (x * 8) as u8;
                let i = (y * 32 + x) * 4;
                grad[i] = v;
                grad[i + 1] = v;
                grad[i + 2] = v;
                grad[i + 3] = 255;
            }
        }
        let h1 = compute_dhash(&grad, 32, 16);
        let h2 = compute_dhash(&grad, 32, 16);
        assert_eq!(hamming_distance(h1, h2), 0);

        let mut inv = grad.clone();
        for p in inv.chunks_exact_mut(4) {
            p[0] = 255 - p[0];
            p[1] = 255 - p[1];
            p[2] = 255 - p[2];
        }
        let h3 = compute_dhash(&inv, 32, 16);
        assert!(hamming_distance(h1, h3) > 32);
    }

    #[test]
    fn diff_detects_identical_caret_and_real_change() {
        let a = vec![100u8; 64 * 64 * 4];
        let same = analyze_diff_u32(&a, &a, 64, 64, 16);
        assert!(!same.changed);
        assert_eq!(same.changed_pixels, 0);

        let mut caret = a.clone();
        for y in 10..26 {
            for x in 20..22 {
                let i = (y * 64 + x) * 4;
                caret[i] = 255;
                caret[i + 1] = 255;
                caret[i + 2] = 255;
            }
        }
        let caret_res = analyze_diff_u32(&a, &caret, 64, 64, 16);
        assert!(caret_res.caret_only);
        assert!(!caret_res.changed);

        let mut big = a.clone();
        for y in 10..40 {
            for x in 10..40 {
                let i = (y * 64 + x) * 4;
                big[i] = 250;
                big[i + 1] = 10;
                big[i + 2] = 10;
            }
        }
        let big_res = analyze_diff_u32(&a, &big, 64, 64, 16);
        assert!(!big_res.caret_only);
        assert!(big_res.changed);
        assert!(big_res.changed_pixels > 500);
        assert!(big_res.changed_rect.is_some());
    }

    #[test]
    fn validates_norm_region_bounds() {
        assert!(NormRegion { x: 0.0, y: 0.0, w: 500.0, h: 400.0 }.validate().is_ok());
        assert!(NormRegion { x: 900.0, y: 0.0, w: 200.0, h: 100.0 }.validate().is_err());
        assert!(NormRegion { x: 0.0, y: 0.0, w: 0.0, h: 100.0 }.validate().is_err());
    }

    #[test]
    fn encodes_base64_jpeg_and_png_via_wic() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");

        let mut img = vec![0u8; 32 * 24 * 4];
        for y in 0..24 {
            for x in 0..32 {
                let i = (y * 32 + x) * 4;
                img[i] = (x * 8) as u8;
                img[i + 1] = (y * 10) as u8;
                img[i + 2] = 180;
                img[i + 3] = 255;
            }
        }
        let jpg = encode_jpeg_bytes(&img, 32, 24).expect("wic jpeg");
        assert!(jpg.len() > 20 && jpg[0] == 0xFF && jpg[1] == 0xD8);
        let jpg_url = encode_jpeg_data_url(&img, 32, 24).expect("wic jpeg url");
        assert!(jpg_url.starts_with("data:image/jpeg;base64,"));

        let png = encode_png_bytes(&img, 32, 24).expect("wic png");
        assert!(png.len() > 20 && &png[..4] == b"\x89PNG");
        let png_url = encode_png_data_url(&img, 32, 24).expect("wic png url");
        assert!(png_url.starts_with("data:image/png;base64,"));
    }

    #[test]
    fn patch_dhash_tracks_local_changes_and_ignores_distant_edits() {
        let mut base = vec![80u8; 200 * 200 * 4];
        for y in 0..200 {
            for x in 0..200 {
                let i = (y * 200 + x) * 4;
                base[i] = (x % 256) as u8;
                base[i + 1] = (y % 256) as u8;
                base[i + 2] = 120;
                base[i + 3] = 255;
            }
        }
        let h_base = compute_patch_dhash(&base, 200, 200, 250.0, 250.0, 64);

        let mut distant = base.clone();
        for y in 160..195 {
            for x in 160..195 {
                let i = (y * 200 + x) * 4;
                distant[i] = 255;
                distant[i + 1] = 0;
                distant[i + 2] = 255;
            }
        }
        let h_distant = compute_patch_dhash(&distant, 200, 200, 250.0, 250.0, 64);
        assert_eq!(hamming_distance(h_base, h_distant), 0);

        let mut local = base.clone();
        for y in 30..70 {
            for x in 30..70 {
                let i = (y * 200 + x) * 4;
                local[i] = ((x * 7) % 256) as u8;
                local[i + 1] = 255;
                local[i + 2] = 10;
            }
        }
        let h_local = compute_patch_dhash(&local, 200, 200, 250.0, 250.0, 64);
        assert!(hamming_distance(h_base, h_local) > 0);
    }

    #[test]
    fn tile_grid_drift_gate_isolates_target_tile() {
        let mut base = vec![60u8; 240 * 240 * 4];
        for y in 0..240 {
            for x in 0..240 {
                let i = (y * 240 + x) * 4;
                base[i] = ((x * 3) % 256) as u8;
                base[i + 1] = ((y * 5) % 256) as u8;
                base[i + 2] = 90;
                base[i + 3] = 255;
            }
        }
        let expected = compute_tile_dhashes(&base, 240, 240);

        // Mutate bottom-right corner with a contrasting pattern; top-left tile (nx=80, ny=80) must pass.
        let mut far = base.clone();
        for y in 205..238 {
            for x in 205..238 {
                let i = (y * 240 + x) * 4;
                let v = if ((x / 4) + (y / 4)) % 2 == 0 { 255 } else { 0 };
                far[i] = v;
                far[i + 1] = 255 - v;
                far[i + 2] = v;
            }
        }
        let far_tiles = compute_tile_dhashes(&far, 240, 240);
        assert_eq!(check_tile_drift(&expected, &far_tiles, 80.0, 80.0, 8), Ok(0));
        assert!(check_tile_drift(&expected, &far_tiles, 920.0, 920.0, 8).is_err());
    }

    #[test]
    fn release_capture_surface_is_idempotent() {
        release_capture_surface();
        release_capture_surface();
    }

    #[test]
    fn annotates_som_boxes_without_mutating_source() {
        let src = vec![0x20u8; 200 * 120 * 4];
        let snap = src.clone();
        let boxes = [
            SomBox { label_num: 1, left: 100.0, top: 200.0, w: 300.0, h: 250.0 },
            SomBox { label_num: 42, left: -50.0, top: -20.0, w: 2000.0, h: 2000.0 },
        ];
        let annotated = annotate_som_bgra(&src, 200, 120, &boxes);
        assert_eq!(src, snap);
        assert_ne!(annotated, src);
        // Box 1 top edge at x=25, y=24 must be drawn in sonar teal (#19B39E -> BGRA [0x9E,0xB3,0x19,0xFF]).
        let idx = (24 * 200 + 25) * 4;
        assert_eq!(&annotated[idx..idx + 4], &[0x9E, 0xB3, 0x19, 0xFF]);
    }
}
