use serde::{Deserialize, Serialize};
use std::time::Instant;
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, ReleaseDC,
    SelectObject, SetBrushOrgEx, SetStretchBltMode, StretchBlt, BITMAPINFO, BITMAPINFOHEADER,
    BI_RGB, DIB_RGB_COLORS, HALFTONE, SRCCOPY,
};
use crate::input_native::primary_monitor_bounds;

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

pub fn capture_screen(
    region: Option<NormRegion>,
    max_dim: u32,
) -> Result<CapturedFrame, String> {
    let start = Instant::now();
    if let Some(ref r) = region {
        r.validate()?;
    }
    let (mx, my, mw, mh) = primary_monitor_bounds();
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
        let mut bits_ptr: *mut std::ffi::c_void = std::ptr::null_mut();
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
        let old = SelectObject(mem_dc, dib);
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
        let mut bgra = vec![0u8; pixel_count * 4];
        if blit_ok {
            std::ptr::copy_nonoverlapping(bits_ptr as *const u8, bgra.as_mut_ptr(), bgra.len());
            let words = std::slice::from_raw_parts_mut(bgra.as_mut_ptr() as *mut u32, pixel_count);
            for p in words.iter_mut() {
                *p |= 0xFF00_0000;
            }
        }
        SelectObject(mem_dc, old);
        let _ = DeleteObject(dib);
        let _ = DeleteDC(mem_dc);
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
        })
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
}
