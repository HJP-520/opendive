// Hardware-accelerated DXGI Desktop Duplication capture with seamless GDI fallback.
// Matches the exact adapter + output for multi-monitor and hybrid iGPU/dGPU laptops,
// honors DXGI_ERROR_WAIT_TIMEOUT via cached full-frame reuse, and tears down cleanly
// on ACCESS_LOST / headless CI sessions.

use std::sync::{Mutex, OnceLock};
use windows::core::Interface;
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Resource, ID3D11Texture2D,
    D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAP_READ,
    D3D11_MAPPED_SUBRESOURCE, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIAdapter1, IDXGIFactory1, IDXGIOutput1, IDXGIOutputDuplication,
    DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO,
};

use crate::capture_native::NormRegion;

pub struct DxgiFrame {
    pub width: u32,
    pub height: u32,
    pub bgra: Vec<u8>,
    pub unchanged: bool,
}

struct DxgiState {
    monitor: (i32, i32, i32, i32),
    out_w: u32,
    out_h: u32,
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    duplication: IDXGIOutputDuplication,
    staging: Option<(u32, u32, ID3D11Texture2D)>,
    last_bgra: Option<Vec<u8>>,
}

// COM interfaces used under DXGI_STATE are serialized exclusively behind Mutex.
unsafe impl Send for DxgiState {}

static DXGI_STATE: OnceLock<Mutex<Option<DxgiState>>> = OnceLock::new();
static DXGI_COOLDOWN_UNTIL: OnceLock<Mutex<Option<std::time::Instant>>> = OnceLock::new();
static DXGI_LAST_FALLBACK: OnceLock<Mutex<Option<String>>> = OnceLock::new();
static DXGI_META_STREAK: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
const DXGI_COOLDOWN: std::time::Duration = std::time::Duration::from_secs(30);

fn dxgi_fallback_slot() -> &'static Mutex<Option<String>> {
    DXGI_LAST_FALLBACK.get_or_init(|| Mutex::new(None))
}

fn record_fallback(reason: impl Into<String>) {
    if let Ok(mut g) = dxgi_fallback_slot().lock() {
        *g = Some(reason.into());
    }
}

pub fn last_fallback_reason() -> Option<String> {
    dxgi_fallback_slot().lock().ok().and_then(|g| g.clone())
}

fn dxgi_disabled_by_env() -> bool {
    std::env::var("OPENSKY_CAPTURE")
        .map(|v| v.trim().eq_ignore_ascii_case("gdi"))
        .unwrap_or(false)
}

fn dxgi_state() -> &'static Mutex<Option<DxgiState>> {
    DXGI_STATE.get_or_init(|| Mutex::new(None))
}

fn dxgi_cooldown() -> &'static Mutex<Option<std::time::Instant>> {
    DXGI_COOLDOWN_UNTIL.get_or_init(|| Mutex::new(None))
}

fn in_dxgi_cooldown() -> bool {
    if let Ok(g) = dxgi_cooldown().lock() {
        if let Some(until) = *g {
            if std::time::Instant::now() < until {
                return true;
            }
        }
    }
    false
}

fn set_dxgi_cooldown() {
    if let Ok(mut g) = dxgi_cooldown().lock() {
        *g = Some(std::time::Instant::now() + DXGI_COOLDOWN);
    }
}

pub fn release_dxgi_surface() {
    DXGI_META_STREAK.store(0, std::sync::atomic::Ordering::Release);
    if let Ok(mut guard) = dxgi_state().lock() {
        *guard = None;
    }
    if let Ok(mut g) = dxgi_cooldown().lock() {
        *g = None;
    }
    if let Ok(mut f) = dxgi_fallback_slot().lock() {
        *f = None;
    }
}

pub fn crop_and_scale_bgra(
    src: &[u8],
    src_w: u32,
    src_h: u32,
    region: Option<NormRegion>,
    max_dim: u32,
) -> (Vec<u8>, u32, u32) {
    let sw = src_w as usize;
    let sh = src_h as usize;
    if sw == 0 || sh == 0 || src.len() < sw * sh * 4 {
        return (Vec::new(), 0, 0);
    }

    let (rx, ry, rw, rh) = if let Some(r) = region {
        let x0 = ((r.x.clamp(0.0, 1000.0) / 1000.0) * (sw as f64)).floor() as usize;
        let y0 = ((r.y.clamp(0.0, 1000.0) / 1000.0) * (sh as f64)).floor() as usize;
        let w0 = ((r.w.clamp(0.0, 1000.0) / 1000.0) * (sw as f64)).ceil().max(1.0) as usize;
        let h0 = ((r.h.clamp(0.0, 1000.0) / 1000.0) * (sh as f64)).ceil().max(1.0) as usize;
        let cx = x0.min(sw - 1);
        let cy = y0.min(sh - 1);
        (cx, cy, w0.min(sw - cx).max(1), h0.min(sh - cy).max(1))
    } else {
        (0, 0, sw, sh)
    };

    let (dst_w, dst_h) = if region.is_some() || max_dim == 0 {
        (rw, rh)
    } else {
        let long = rw.max(rh) as f64;
        if long > max_dim as f64 {
            let scale = max_dim as f64 / long;
            (
                ((rw as f64 * scale).round() as usize).max(1),
                ((rh as f64 * scale).round() as usize).max(1),
            )
        } else {
            (rw, rh)
        }
    };

    if dst_w == rw && dst_h == rh {
        let mut out = vec![0u8; rw * rh * 4];
        for y in 0..rh {
            let s_off = ((ry + y) * sw + rx) * 4;
            let d_off = y * rw * 4;
            let src_row = &src[s_off..s_off + rw * 4];
            let dst_row = &mut out[d_off..d_off + rw * 4];
            for (sc, dc) in src_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(4)) {
                let px = u32::from_ne_bytes([sc[0], sc[1], sc[2], sc[3]]) | 0xFF00_0000;
                dc.copy_from_slice(&px.to_ne_bytes());
            }
        }
        return (out, dst_w as u32, dst_h as u32);
    }

    // Fast fixed-point (16.16) nearest-neighbor downscale optimized for opt-level = "z" builds.
    let mut out = vec![0u8; dst_w * dst_h * 4];
    let step_x = (((rw - 1) as u64) << 16) / (dst_w.saturating_sub(1).max(1) as u64);
    let step_y = (((rh - 1) as u64) << 16) / (dst_h.saturating_sub(1).max(1) as u64);
    for dy in 0..dst_h {
        let sy_fp = (dy as u64) * step_y;
        let y0 = ry + ((sy_fp >> 16) as usize).min(rh - 1);
        let row_off = y0 * sw * 4;
        let dst_row = &mut out[dy * dst_w * 4..(dy + 1) * dst_w * 4];
        for (dx, dc) in dst_row.chunks_exact_mut(4).enumerate() {
            let sx_fp = (dx as u64) * step_x;
            let x0 = rx + ((sx_fp >> 16) as usize).min(rw - 1);
            let s_off = row_off + x0 * 4;
            let px = u32::from_ne_bytes([
                src[s_off],
                src[s_off + 1],
                src[s_off + 2],
                src[s_off + 3],
            ]) | 0xFF00_0000;
            dc.copy_from_slice(&px.to_ne_bytes());
        }
    }
    (out, dst_w as u32, dst_h as u32)
}

unsafe fn init_dxgi_for_monitor(monitor: (i32, i32, i32, i32)) -> Result<DxgiState, String> {
    let factory: IDXGIFactory1 =
        CreateDXGIFactory1().map_err(|e| format!("CreateDXGIFactory1 failed: {e}"))?;
    let (mx, my, mw, mh) = monitor;
    let mut ai = 0u32;
    loop {
        let adapter: IDXGIAdapter1 = match factory.EnumAdapters1(ai) {
            Ok(a) => a,
            Err(_) => break,
        };
        ai += 1;
        let mut oi = 0u32;
        loop {
            let output = match adapter.EnumOutputs(oi) {
                Ok(o) => o,
                Err(_) => break,
            };
            oi += 1;
            let Ok(desc) = output.GetDesc() else {
                continue;
            };
            let rc = desc.DesktopCoordinates;
            if rc.left != mx || rc.top != my || (rc.right - rc.left) != mw || (rc.bottom - rc.top) != mh
            {
                continue;
            }
            let output1: IDXGIOutput1 = output
                .cast()
                .map_err(|e| format!("IDXGIOutput1 cast failed: {e}"))?;
            let mut device = None;
            let mut context = None;
            D3D11CreateDevice(
                &adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                None,
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
            .map_err(|e| format!("D3D11CreateDevice failed: {e}"))?;
            let device = device.ok_or_else(|| "D3D11 device is null".to_string())?;
            let context = context.ok_or_else(|| "D3D11 context is null".to_string())?;
            let duplication = output1
                .DuplicateOutput(&device)
                .map_err(|e| format!("DuplicateOutput failed: {e}"))?;
            return Ok(DxgiState {
                monitor,
                out_w: mw.max(1) as u32,
                out_h: mh.max(1) as u32,
                device,
                context,
                duplication,
                staging: None,
                last_bgra: None,
            });
        }
    }
    Err("No matching DXGI output for monitor bounds.".to_string())
}

pub fn try_capture_dxgi(
    monitor: (i32, i32, i32, i32),
    region: Option<NormRegion>,
    max_dim: u32,
) -> Result<DxgiFrame, String> {
    if let Some(ref r) = region {
        r.validate()?;
    }
    if monitor.2 <= 0 || monitor.3 <= 0 {
        return Err("Invalid monitor dimensions.".to_string());
    }
    if dxgi_disabled_by_env() {
        record_fallback("dxgi_disabled_env");
        return Err("dxgi_disabled_env".to_string());
    }
    if in_dxgi_cooldown() {
        record_fallback("dxgi_cooldown");
        return Err("dxgi_cooldown".to_string());
    }
    let mut guard = dxgi_state()
        .lock()
        .map_err(|_| "DXGI state lock poisoned.".to_string())?;

    let needs_init = match guard.as_ref() {
        Some(s) => s.monitor != monitor,
        None => true,
    };
    if needs_init {
        *guard = None;
        let state = match unsafe { init_dxgi_for_monitor(monitor) } {
            Ok(s) => s,
            Err(e) => {
                record_fallback(e.clone());
                set_dxgi_cooldown();
                return Err(e);
            }
        };
        *guard = Some(state);
    }

    let state = guard.as_mut().unwrap();
    let max_attempts = if state.last_bgra.is_some() { 1 } else { 3 };
    let timeout_ms = if state.last_bgra.is_some() { 0 } else { 32 };
    for attempt in 0..max_attempts {
        let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut desktop_res = None;
        let acquire = unsafe {
            state
                .duplication
                .AcquireNextFrame(timeout_ms, &mut frame_info, &mut desktop_res)
        };

        match acquire {
            Ok(()) => {
                // LastPresentTime == 0 indicates a cursor/metadata-only frame, NOT a new desktop image.
                if frame_info.LastPresentTime == 0 {
                    unsafe {
                        let _ = state.duplication.ReleaseFrame();
                    }
                    if let Some(ref cached) = state.last_bgra {
                        let (bgra, width, height) =
                            crop_and_scale_bgra(cached, state.out_w, state.out_h, region, max_dim);
                        if width > 0 && height > 0 {
                            record_fallback_clear();
                            return Ok(DxgiFrame {
                                width,
                                height,
                                bgra,
                                unchanged: true,
                            });
                        }
                    }
                    if attempt + 1 < max_attempts {
                        continue;
                    }
                    if DXGI_META_STREAK.fetch_add(1, std::sync::atomic::Ordering::AcqRel) >= 1 {
                        DXGI_META_STREAK.store(0, std::sync::atomic::Ordering::Release);
                        *guard = None;
                        set_dxgi_cooldown();
                    }
                    record_fallback("dxgi_metadata_only");
                    return Err("dxgi_metadata_only".to_string());
                }
                DXGI_META_STREAK.store(0, std::sync::atomic::Ordering::Release);
                let result = (|| -> Result<(Vec<u8>, u32, u32), String> {
                    let res = desktop_res.ok_or_else(|| "DXGI desktop resource null.".to_string())?;
                    let tex: ID3D11Texture2D = res
                        .cast()
                        .map_err(|e| format!("DXGI texture cast failed: {e}"))?;
                    let mut desc = D3D11_TEXTURE2D_DESC::default();
                    unsafe { tex.GetDesc(&mut desc) };
                    if desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM {
                        return Err("Unsupported DXGI pixel format.".to_string());
                    }
                    let tw = desc.Width;
                    let th = desc.Height;
                    if tw == 0 || th == 0 {
                        return Err("DXGI texture has zero size.".to_string());
                    }
                    let need_staging = match state.staging.as_ref() {
                        Some((sw, sh, _)) => *sw != tw || *sh != th,
                        None => true,
                    };
                    if need_staging {
                        let sdesc = D3D11_TEXTURE2D_DESC {
                            Width: tw,
                            Height: th,
                            MipLevels: 1,
                            ArraySize: 1,
                            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                            Usage: D3D11_USAGE_STAGING,
                            BindFlags: 0,
                            CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                            MiscFlags: 0,
                        };
                        let mut stg = None;
                        unsafe {
                            state
                                .device
                                .CreateTexture2D(&sdesc, None, Some(&mut stg))
                                .map_err(|e| format!("CreateTexture2D staging failed: {e}"))?;
                        }
                        let stg = stg.ok_or_else(|| "Staging texture null.".to_string())?;
                        state.staging = Some((tw, th, stg));
                    }
                    let (_, _, ref stg) = *state.staging.as_ref().unwrap();
                    let stg_res: ID3D11Resource = stg
                        .cast()
                        .map_err(|e| format!("Staging cast failed: {e}"))?;
                    let src_res: ID3D11Resource = tex
                        .cast()
                        .map_err(|e| format!("Source cast failed: {e}"))?;
                    unsafe {
                        state.context.CopyResource(&stg_res, &src_res);
                    }
                    let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
                    unsafe {
                        state
                            .context
                            .Map(&stg_res, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                            .map_err(|e| format!("Map staging failed: {e}"))?;
                    }
                    let row_bytes = (tw as usize) * 4;
                    let pitch = mapped.RowPitch as usize;
                    let needed = row_bytes * (th as usize);
                    let had_prev = state.last_bgra.is_some();
                    let mut full = state.last_bgra.take().unwrap_or_default();
                    if full.len() != needed {
                        full.resize(needed, 0);
                    }
                    if !mapped.pData.is_null() && pitch >= row_bytes {
                        let base = mapped.pData as *const u8;
                        for y in 0..(th as usize) {
                            let src_row = unsafe {
                                std::slice::from_raw_parts(base.add(y * pitch), row_bytes)
                            };
                            let dst_off = y * row_bytes;
                            full[dst_off..dst_off + row_bytes].copy_from_slice(src_row);
                        }
                    }
                    unsafe {
                        state.context.Unmap(&stg_res, 0);
                    }
                    // Guard against uninitialized all-black first frame on hybrid-GPU / fresh dup sessions.
                    if !had_prev {
                        let total_px = (tw as usize) * (th as usize);
                        let stride = (total_px / 64).max(1);
                        let mut any_lit = false;
                        for i in (0..total_px).step_by(stride).take(64) {
                            let off = i * 4;
                            if full[off] != 0 || full[off + 1] != 0 || full[off + 2] != 0 {
                                any_lit = true;
                                break;
                            }
                        }
                        if !any_lit {
                            return Err("dxgi_blank_initial_frame".to_string());
                        }
                    }
                    state.out_w = tw;
                    state.out_h = th;
                    let (out, ow, oh) = crop_and_scale_bgra(&full, tw, th, region, max_dim);
                    state.last_bgra = Some(full);
                    Ok((out, ow, oh))
                })();
                unsafe {
                    let _ = state.duplication.ReleaseFrame();
                }
                match result {
                    Ok((bgra, width, height)) => {
                        record_fallback_clear();
                        return Ok(DxgiFrame {
                            width,
                            height,
                            bgra,
                            unchanged: false,
                        });
                    }
                    Err(e) => {
                        record_fallback(e.clone());
                        *guard = None;
                        set_dxgi_cooldown();
                        return Err(e);
                    }
                }
            }
            Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => {
                if let Some(ref cached) = state.last_bgra {
                    let (bgra, width, height) =
                        crop_and_scale_bgra(cached, state.out_w, state.out_h, region, max_dim);
                    if width > 0 && height > 0 {
                        record_fallback_clear();
                        return Ok(DxgiFrame {
                            width,
                            height,
                            bgra,
                            unchanged: true,
                        });
                    }
                }
                record_fallback("dxgi_timeout");
                return Err("dxgi_timeout".to_string());
            }
            Err(e) => {
                let msg = format!("AcquireNextFrame failed: {e}");
                record_fallback(msg.clone());
                *guard = None;
                set_dxgi_cooldown();
                return Err(msg);
            }
        }
    }
    record_fallback("dxgi_metadata_only");
    Err("dxgi_metadata_only".to_string())
}

fn record_fallback_clear() {
    if let Ok(mut g) = dxgi_fallback_slot().lock() {
        *g = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crops_and_downscales_bgra_accurately() {
        let sw = 80u32;
        let sh = 40u32;
        let mut src = vec![0u8; (sw * sh * 4) as usize];
        for y in 0..sh {
            for x in 0..sw {
                let i = ((y * sw + x) * 4) as usize;
                src[i] = (x * 3) as u8;
                src[i + 1] = (y * 6) as u8;
                src[i + 2] = 128;
                src[i + 3] = 0; // alpha intentionally zero; helper must force 255
            }
        }

        // Full-frame downscale
        let (scaled, w1, h1) = crop_and_scale_bgra(&src, sw, sh, None, 40);
        assert_eq!((w1, h1), (40, 20));
        assert_eq!(scaled.len(), 40 * 20 * 4);
        assert_eq!(scaled[3], 255);

        // ROI crop without downscale
        let roi = NormRegion {
            x: 250.0,
            y: 250.0,
            w: 500.0,
            h: 500.0,
        };
        let (cropped, w2, h2) = crop_and_scale_bgra(&src, sw, sh, Some(roi), 10);
        assert_eq!((w2, h2), (40, 20));
        assert_eq!(cropped[0], 60); // x=20 -> 20*3=60
        assert_eq!(cropped[1], 60); // y=10 -> 10*6=60
        assert_eq!(cropped[3], 255);

        // Out-of-bounds empty source guard
        let (empty, ew, eh) = crop_and_scale_bgra(&[], 0, 0, None, 100);
        assert!(empty.is_empty());
        assert_eq!((ew, eh), (0, 0));
    }

    #[test]
    fn release_dxgi_surface_is_idempotent() {
        release_dxgi_surface();
        release_dxgi_surface();
    }

    #[test]
    fn last_fallback_reason_resets_on_release() {
        record_fallback("test_reason");
        assert_eq!(last_fallback_reason().as_deref(), Some("test_reason"));
        release_dxgi_surface();
        assert!(last_fallback_reason().is_none());
    }
}
