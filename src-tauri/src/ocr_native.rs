use serde::Serialize;
use std::time::Instant;
use windows::Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap};
use windows::Media::Ocr::OcrEngine;
use windows::Storage::Streams::DataWriter;
use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};

use crate::capture_native::NormRegion;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrLine {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub left: f64,
    pub top: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrOutput {
    pub status: &'static str,
    pub items: Vec<OcrLine>,
    pub truncated: bool,
    pub ocr_ms: f64,
}

fn is_cjk_char(c: char) -> bool {
    let cp = c as u32;
    (0x3000..=0x303F).contains(&cp)
        || (0x3040..=0x30FF).contains(&cp)
        || (0x3400..=0x4DBF).contains(&cp)
        || (0x4E00..=0x9FFF).contains(&cp)
        || (0xFF00..=0xFFEF).contains(&cp)
}

fn is_secret_token(tok: &str) -> bool {
    let clean = tok.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-' && c != '.');
    if clean.len() < 10 {
        return false;
    }
    let lower = clean.to_ascii_lowercase();
    [
        "sk-", "oc_sk_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "xoxb-", "xoxp-", "xoxa-",
        "xoxr-", "xoxs-",
    ]
    .iter()
    .any(|p| lower.starts_with(p))
}

fn redact_ocr_secrets(text: &str) -> String {
    let parts: Vec<&str> = text.split(' ').collect();
    let mut out = Vec::with_capacity(parts.len());
    let mut i = 0;
    while i < parts.len() {
        let cur = parts[i];
        if cur.eq_ignore_ascii_case("bearer") && i + 1 < parts.len() && parts[i + 1].len() >= 8 {
            out.push("[redacted]");
            i += 2;
            continue;
        }
        if is_secret_token(cur) {
            out.push("[redacted]");
        } else {
            out.push(cur);
        }
        i += 1;
    }
    out.join(" ")
}

pub fn normalize_ocr_line(raw: &str) -> String {
    let collapsed = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if collapsed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = collapsed.chars().collect();
    let mut merged = String::with_capacity(collapsed.len());
    for i in 0..chars.len() {
        if chars[i] == ' '
            && i > 0
            && i + 1 < chars.len()
            && is_cjk_char(chars[i - 1])
            && is_cjk_char(chars[i + 1])
        {
            continue;
        }
        merged.push(chars[i]);
    }
    let redacted = redact_ocr_secrets(&merged);
    redacted.chars().take(120).collect::<String>().trim().to_string()
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

pub fn upscale_bgra_2x(bgra: &[u8], width: u32, height: u32) -> (Vec<u8>, u32, u32) {
    let w = width as usize;
    let h = height as usize;
    if w == 0 || h == 0 || bgra.len() < w * h * 4 {
        return (bgra.to_vec(), width, height);
    }
    let dw = w * 2;
    let dh = h * 2;
    let mut out = vec![0u8; dw * dh * 4];
    for dy in 0..dh {
        let sy = (dy as f32) * 0.5;
        let y0 = (sy.floor() as usize).min(h - 1);
        let y1 = (y0 + 1).min(h - 1);
        let fy = sy - (y0 as f32);
        let iy = 1.0 - fy;
        for dx in 0..dw {
            let sx = (dx as f32) * 0.5;
            let x0 = (sx.floor() as usize).min(w - 1);
            let x1 = (x0 + 1).min(w - 1);
            let fx = sx - (x0 as f32);
            let ix = 1.0 - fx;

            let i00 = (y0 * w + x0) * 4;
            let i10 = (y0 * w + x1) * 4;
            let i01 = (y1 * w + x0) * 4;
            let i11 = (y1 * w + x1) * 4;
            let o = (dy * dw + dx) * 4;
            for c in 0..3 {
                let top = (bgra[i00 + c] as f32) * ix + (bgra[i10 + c] as f32) * fx;
                let bot = (bgra[i01 + c] as f32) * ix + (bgra[i11 + c] as f32) * fx;
                out[o + c] = (top * iy + bot * fy).round().clamp(0.0, 255.0) as u8;
            }
            out[o + 3] = 255;
        }
    }
    (out, dw as u32, dh as u32)
}

pub fn map_ocr_box_to_norm(
    left_px: f64,
    top_px: f64,
    w_px: f64,
    h_px: f64,
    img_w: f64,
    img_h: f64,
    region: Option<NormRegion>,
) -> (f64, f64, f64, f64, f64, f64) {
    let iw = img_w.max(1.0);
    let ih = img_h.max(1.0);
    let (ox, oy, rw, rh) = match region {
        Some(r) => (r.x, r.y, r.w, r.h),
        None => (0.0, 0.0, 1000.0, 1000.0),
    };
    let left = (ox + (left_px / iw) * rw).clamp(0.0, 1000.0);
    let top = (oy + (top_px / ih) * rh).clamp(0.0, 1000.0);
    let w = ((w_px / iw) * rw).clamp(0.0, 1000.0 - left);
    let h = ((h_px / ih) * rh).clamp(0.0, 1000.0 - top);
    let x = (left + w / 2.0).clamp(0.0, 1000.0);
    let y = (top + h / 2.0).clamp(0.0, 1000.0);
    (round1(x), round1(y), round1(left), round1(top), round1(w), round1(h))
}

static OCR_AVAILABLE: std::sync::OnceLock<bool> = std::sync::OnceLock::new();

pub fn ocr_available() -> bool {
    *OCR_AVAILABLE.get_or_init(|| {
        std::thread::Builder::new()
            .name("opensky-ocr-probe".to_string())
            .stack_size(4 * 1024 * 1024)
            .spawn(|| {
                unsafe {
                    let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                }
                OcrEngine::TryCreateFromUserProfileLanguages().is_ok()
            })
            .ok()
            .and_then(|h| h.join().ok())
            .unwrap_or(false)
    })
}

pub fn recognize_bgra(
    bgra: &[u8],
    width: u32,
    height: u32,
    region: Option<NormRegion>,
    max_lines: usize,
) -> OcrOutput {
    let start = Instant::now();
    let elapsed_ms = |s: Instant| (s.elapsed().as_secs_f64() * 1000.0 * 10.0).round() / 10.0;
    let pixel_count = (width as usize).saturating_mul(height as usize);
    if width == 0 || height == 0 || bgra.len() < pixel_count.saturating_mul(4) {
        return OcrOutput {
            status: "capture_failed",
            items: Vec::new(),
            truncated: false,
            ocr_ms: elapsed_ms(start),
        };
    }

    let want_upscale =
        region.is_some() && (width < 480 || height < 480) && width <= 720 && height <= 720;
    let (owned_buf, eff_w, eff_h) = if want_upscale {
        upscale_bgra_2x(&bgra[..pixel_count * 4], width, height)
    } else {
        (Vec::new(), width, height)
    };
    let owned_input = if want_upscale {
        owned_buf
    } else {
        bgra[..pixel_count * 4].to_vec()
    };

    // Run ALL WinRT OcrEngine calls strictly inside a dedicated 4MB MTA thread
    // so callers never touch WinRT on arbitrary/uninitialized or small-stack threads.
    let worker = std::thread::Builder::new()
        .name("opensky-ocr-mta".to_string())
        .stack_size(4 * 1024 * 1024)
        .spawn(move || -> Result<(Vec<OcrLine>, bool), &'static str> {
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            }
            let engine = match OcrEngine::TryCreateFromUserProfileLanguages() {
                Ok(e) => e,
                Err(_) => return Err("unavailable"),
            };
            let run_inner = || -> windows::core::Result<(Vec<OcrLine>, bool)> {
                let writer = DataWriter::new()?;
                writer.WriteBytes(&owned_input)?;
                let buffer = writer.DetachBuffer()?;
                let bitmap = SoftwareBitmap::CreateCopyFromBuffer(
                    &buffer,
                    BitmapPixelFormat::Bgra8,
                    eff_w as i32,
                    eff_h as i32,
                )?;
                let result = engine.RecognizeAsync(&bitmap)?.get()?;
                let lines = result.Lines()?;
                let count = lines.Size()? as usize;
                let limit = max_lines.max(1);
                let mut items = Vec::with_capacity(count.min(limit));
                let mut truncated = false;
                for i in 0..count {
                    if items.len() >= limit {
                        truncated = true;
                        break;
                    }
                    let line = lines.GetAt(i as u32)?;
                    let text = line.Text()?.to_string();
                    let normalized = normalize_ocr_line(&text);
                    if normalized.is_empty() {
                        continue;
                    }
                    let words = line.Words()?;
                    let wcount = words.Size()? as usize;
                    let mut min_x = f64::INFINITY;
                    let mut min_y = f64::INFINITY;
                    let mut max_x = f64::NEG_INFINITY;
                    let mut max_y = f64::NEG_INFINITY;
                    for j in 0..wcount {
                        if let Ok(word) = words.GetAt(j as u32) {
                            if let Ok(r) = word.BoundingRect() {
                                min_x = min_x.min(r.X as f64);
                                min_y = min_y.min(r.Y as f64);
                                max_x = max_x.max((r.X + r.Width) as f64);
                                max_y = max_y.max((r.Y + r.Height) as f64);
                            }
                        }
                    }
                    if !min_x.is_finite() || !min_y.is_finite() {
                        continue;
                    }
                    let (x, y, left, top, w, h) = map_ocr_box_to_norm(
                        min_x,
                        min_y,
                        (max_x - min_x).max(0.0),
                        (max_y - min_y).max(0.0),
                        eff_w as f64,
                        eff_h as f64,
                        region,
                    );
                    items.push(OcrLine {
                        text: normalized,
                        x,
                        y,
                        left,
                        top,
                        w,
                        h,
                    });
                }
                Ok((items, truncated))
            };
            run_inner().map_err(|_| "error")
        });

    let run = match worker {
        Ok(handle) => handle.join().unwrap_or(Err("error")),
        Err(_) => Err("error"),
    };

    match run {
        Ok((items, truncated)) => OcrOutput {
            status: "ok",
            items,
            truncated,
            ocr_ms: elapsed_ms(start),
        },
        Err(status) => OcrOutput {
            status,
            items: Vec::new(),
            truncated: false,
            ocr_ms: elapsed_ms(start),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upscales_small_bgra_2x_bilinear() {
        let mut src = vec![0u8; 4 * 4 * 4];
        for i in 0..16 {
            src[i * 4] = (i * 15) as u8;
            src[i * 4 + 1] = 100;
            src[i * 4 + 2] = 200;
            src[i * 4 + 3] = 255;
        }
        let (out, w, h) = upscale_bgra_2x(&src, 4, 4);
        assert_eq!((w, h), (8, 8));
        assert_eq!(out.len(), 8 * 8 * 4);
        assert_eq!(out[3], 255);
    }

    #[test]
    fn maps_ocr_boxes_full_and_roi_to_norm() {
        let (x, y, l, t, w, h) = map_ocr_box_to_norm(50.0, 20.0, 100.0, 40.0, 1000.0, 500.0, None);
        assert_eq!((l, t, w, h), (50.0, 40.0, 100.0, 80.0));
        assert_eq!((x, y), (100.0, 80.0));

        let roi = NormRegion {
            x: 200.0,
            y: 300.0,
            w: 400.0,
            h: 200.0,
        };
        let (rx, ry, rl, rt, rw, rh) =
            map_ocr_box_to_norm(50.0, 25.0, 100.0, 50.0, 200.0, 100.0, Some(roi));
        assert_eq!((rl, rt, rw, rh), (300.0, 350.0, 200.0, 100.0));
        assert_eq!((rx, ry), (400.0, 400.0));
    }

    #[test]
    fn recognizes_blank_bitmap_without_panicking() {
        let blank = vec![255u8; 64 * 32 * 4];
        let out = recognize_bgra(&blank, 64, 32, None, 20);
        assert!(
            matches!(out.status, "ok" | "unavailable"),
            "unexpected OCR status: {}",
            out.status
        );
        assert!(!out.truncated);
    }

    #[test]
    fn normalizes_cjk_spacing_and_redacts_secrets() {
        assert_eq!(normalize_ocr_line("打 开 设 置"), "打开设置");
        assert_eq!(
            normalize_ocr_line("嘉 立 创 EDA 专 业 版"),
            "嘉立创 EDA 专业版"
        );
        assert_eq!(normalize_ocr_line("Save File Now"), "Save File Now");
        assert_eq!(
            normalize_ocr_line("API sk-1234567890abcdef ok"),
            "API [redacted] ok"
        );
        assert_eq!(
            normalize_ocr_line("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9"),
            "Authorization: [redacted]"
        );
        assert_eq!(normalize_ocr_line("   \n\t  "), "");
    }
}
