#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bridge_client;
mod capture_native;
mod cost_native;
mod daemon;
mod dxgi_capture;
mod input_native;
mod mcp_stdio;
mod notes_native;
mod ocr_native;
mod overlay_d2d;
mod pill_d2d;
mod playbooks_native;
mod shortcuts_native;
mod uia_native;

use serde::Serialize;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

struct ShellState {
    pill: pill_d2d::PillHandle,
    sync_stop: Arc<AtomicBool>,
    embedded_daemon: Mutex<Option<daemon::EmbeddedDaemon>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ShellStatus {
    working_set_mb: f64,
    active_app: String,
    bridge_reachable: bool,
    bridge_busy: bool,
    bridge_provider: Option<String>,
    bridge_model: Option<String>,
    daemon_reachable: bool,
    daemon_epoch_seq: Option<u64>,
    pill_valid: bool,
    playbooks_total: usize,
    shortcuts_families: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct C2Telemetry {
    working_set_mb: f64,
    raw_input_active: bool,
    epoch_seq: u64,
    displays: Vec<input_native::DisplayInfo>,
}

fn sync_pill_from_services(pill: &pill_d2d::PillHandle) {
    let bridge = bridge_client::bridge_status();
    if bridge.reachable {
        pill.set_state(
            if bridge.busy {
                "Working…"
            } else {
                "Ask OpenDive…"
            },
            if bridge.busy { 1 } else { 0 },
        );
        return;
    }
    let daemon = bridge_client::daemon_status();
    if daemon.reachable {
        pill.set_state("Native C2 Ready", 0);
    } else {
        pill.set_state("OpenDive Native", 2);
    }
}

fn compute_sheet_origin(
    pill_rect: (i32, i32, i32, i32),
    work_area: (i32, i32, i32, i32),
    sheet_w: f64,
    sheet_h: f64,
    scale: f64,
) -> (f64, f64) {
    let s = scale.max(1.0);
    let (px, py, pw, ph) = pill_rect;
    let (wx, wy, ww, wh) = work_area;
    let wl = wx as f64 / s;
    let wt = wy as f64 / s;
    let wr = (wx + ww.max(1)) as f64 / s;
    let wb = (wy + wh.max(1)) as f64 / s;

    let max_x = (wr - sheet_w - 8.0).max(wl + 8.0);
    let ideal_x = (px as f64 / s) + ((pw as f64 / s) - sheet_w) / 2.0;
    let lx = ideal_x.clamp(wl + 8.0, max_x);

    let below_y = ((py + ph) as f64 / s) + 8.0;
    let above_y = (py as f64 / s) - sheet_h - 8.0;
    let max_y = (wb - sheet_h - 8.0).max(wt + 8.0);
    let raw_y = if below_y + sheet_h <= wb - 8.0 {
        below_y
    } else {
        above_y
    };
    let ly = raw_y.clamp(wt + 8.0, max_y);
    (lx, ly)
}

fn toggle_sheet(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("sheet") {
        let _ = win.close();
        uia_native::trim_working_set();
        return;
    }
    let sheet_w = 380.0;
    let sheet_h = 500.0;
    let mut builder = WebviewWindowBuilder::new(app, "sheet", WebviewUrl::App("index.html".into()))
        .title("OpenDive Native")
        .inner_size(sheet_w, sheet_h)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false);
    if let Some(state) = app.try_state::<ShellState>() {
        if let Some(pill_rect) = state.pill.current_rect() {
            let (px, py, pw, ph) = pill_rect;
            let cx = px + pw / 2;
            let cy = py + ph / 2;
            let displays = input_native::list_displays();
            let chosen = displays
                .iter()
                .find(|d| {
                    let (dx, dy, dw, dh) = d.bounds;
                    cx >= dx && cx < dx + dw && cy >= dy && cy < dy + dh
                })
                .or_else(|| displays.iter().find(|d| d.primary))
                .or_else(|| displays.first());
            if let Some(mon) = chosen {
                let (lx, ly) = compute_sheet_origin(
                    pill_rect,
                    mon.work_area,
                    sheet_w,
                    sheet_h,
                    mon.scale_factor,
                );
                builder = builder.position(lx, ly);
            } else {
                builder = builder.center();
            }
        } else {
            builder = builder.center();
        }
    } else {
        builder = builder.center();
    }
    let _ = builder.build();
}

#[tauri::command]
fn get_shell_status(state: State<'_, ShellState>) -> ShellStatus {
    let bridge = bridge_client::bridge_status();
    let daemon = bridge_client::daemon_status();
    if bridge.reachable {
        state.pill.set_state(
            if bridge.busy {
                "Working…"
            } else {
                "Ask OpenDive…"
            },
            if bridge.busy { 1 } else { 0 },
        );
    } else if daemon.reachable {
        state.pill.set_state("Native C2 Ready", 0);
    } else {
        state.pill.set_state("OpenDive Native", 2);
    }
    let playbooks_total = playbooks_native::playbooks_file_path()
        .map(|p| playbooks_native::load_playbooks_from(&p).len())
        .unwrap_or(0);
    ShellStatus {
        working_set_mb: uia_native::process_memory_mb(),
        active_app: uia_native::front_app(),
        bridge_reachable: bridge.reachable,
        bridge_busy: bridge.busy,
        bridge_provider: bridge.provider,
        bridge_model: bridge.model,
        daemon_reachable: daemon.reachable,
        daemon_epoch_seq: daemon.epoch_seq,
        pill_valid: state.pill.is_valid(),
        playbooks_total,
        shortcuts_families: shortcuts_native::supported_family_count(),
    }
}

#[tauri::command]
fn get_mcp_config_snippet() -> Value {
    let exe_path = std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| "opensky-native.exe".to_string());
    json!({
        "pureRustStdio": {
            "command": exe_path,
            "args": ["--mcp"]
        },
        "nodeRustC2": {
            "command": "node",
            "args": ["bin/opensky-mcp.js"],
            "env": { "OPENSKY_BACKEND": "rust-c2" }
        },
        "electronGui": {
            "command": "node",
            "args": ["bin/opensky-mcp.js"]
        }
    })
}

#[tauri::command]
fn get_daemon_status() -> bridge_client::DaemonStatus {
    bridge_client::daemon_status()
}

#[tauri::command]
fn bridge_tasks(limit: Option<u32>) -> Result<Value, String> {
    bridge_client::bridge_tasks(limit.unwrap_or(10))
}

#[tauri::command]
fn get_c2_telemetry() -> C2Telemetry {
    C2Telemetry {
        working_set_mb: uia_native::process_memory_mb(),
        raw_input_active: input_native::raw_input_active(),
        epoch_seq: input_native::epoch_seq(),
        displays: input_native::list_displays(),
    }
}

#[tauri::command]
fn toggle_embedded_daemon(state: State<'_, ShellState>) -> Result<Value, String> {
    let mut slot = state
        .embedded_daemon
        .lock()
        .map_err(|_| "Daemon lock poisoned".to_string())?;
    if let Some(mut existing) = slot.take() {
        existing.stop();
        capture_native::release_capture_surface();
        uia_native::trim_working_set();
        sync_pill_from_services(&state.pill);
        return Ok(json!({
            "running": false,
            "managed": false,
            "port": Value::Null,
        }));
    }
    let external = bridge_client::daemon_status();
    if external.reachable {
        sync_pill_from_services(&state.pill);
        return Ok(json!({
            "running": true,
            "managed": false,
            "port": Value::Null,
            "note": "External daemon already active",
        }));
    }
    let started = daemon::start_embedded_daemon()?;
    let port = started.port();
    *slot = Some(started);
    sync_pill_from_services(&state.pill);
    Ok(json!({
        "running": true,
        "managed": true,
        "port": port,
    }))
}

#[tauri::command]
fn run_c2_probe() -> Value {
    let raw_active = input_native::raw_input_active();
    let displays = input_native::list_displays();
    let active_app = uia_native::front_app();
    let ocr_available = ocr_native::ocr_available();
    let cap_res = capture_native::capture_screen(None, 1440);
    let (capture_ok, capture_width, capture_height, capture_ms, capture_backend) = match cap_res {
        Ok(f) => (true, f.width, f.height, f.capture_ms, f.backend),
        Err(_) => (false, 0, 0, 0.0, "none"),
    };
    json!({
        "ok": capture_ok,
        "activeApp": active_app,
        "displaysCount": displays.len(),
        "ocrAvailable": ocr_available,
        "rawInputActive": raw_active,
        "epochSeq": input_native::epoch_seq(),
        "captureOk": capture_ok,
        "captureBackend": capture_backend,
        "captureWidth": capture_width,
        "captureHeight": capture_height,
        "captureMs": capture_ms,
        "workingSetMb": uia_native::process_memory_mb(),
    })
}

#[tauri::command]
fn observe_native() -> uia_native::NativeSnapshot {
    uia_native::capture_snapshot(96)
}

#[tauri::command]
fn bridge_submit(text: String) -> Result<Value, String> {
    bridge_client::bridge_submit(&text)
}

#[tauri::command]
fn bridge_stop() -> Result<Value, String> {
    bridge_client::bridge_stop()
}

#[tauri::command]
fn toggle_pill(state: State<'_, ShellState>) -> bool {
    state.pill.toggle_visibility()
}

#[tauri::command]
fn close_sheet(app: AppHandle) {
    if let Some(win) = app.get_webview_window("sheet") {
        let _ = win.close();
        uia_native::trim_working_set();
    }
}

fn run_benchmark() {
    let pill = pill_d2d::PillHandle::spawn(Arc::new(|| {})).ok();
    let pill_created = pill.as_ref().map(|p| p.is_valid()).unwrap_or(false);
    thread::sleep(Duration::from_millis(200));
    let snap = uia_native::capture_snapshot(96);
    let bridge = bridge_client::bridge_status();
    let out = json!({
        "pillCreated": pill_created,
        "workingSetMb": snap.working_set_mb,
        "activeApp": snap.active_app,
        "windowsCount": snap.windows.len(),
        "windowsMs": snap.windows_ms,
        "controlsCount": snap.controls.len(),
        "controlsMs": snap.controls_ms,
        "controlsTruncated": snap.truncated,
        "bridgeReachable": bridge.reachable,
        "bridgeProvider": bridge.provider,
        "bridgeModel": bridge.model,
    });
    println!("{}", serde_json::to_string_pretty(&out).unwrap_or_default());
    if let Some(p) = pill {
        p.close();
    }
    thread::sleep(Duration::from_millis(80));
}

fn run_benchmark_c2() {
    let raw_started = input_native::start_raw_input_monitor();
    let snap = uia_native::capture_snapshot(96);
    let displays = input_native::list_displays();
    let t_cap = std::time::Instant::now();
    let full = capture_native::capture_screen(None, 1440);
    let warm_cap_ms = capture_native::capture_screen(None, 1440)
        .map(|f| f.capture_ms)
        .unwrap_or(0.0);
    let (cap_ok, cap_w, cap_h, cap_ms, cap_backend, dhash, patch_dhash, jpg_bytes, jpg_ms, som_ms) = match &full {
        Ok(f) => {
            let dh = capture_native::compute_dhash(&f.bgra, f.width, f.height);
            let pdh = capture_native::compute_patch_dhash(&f.bgra, f.width, f.height, 500.0, 500.0, 64);
            let t_som = std::time::Instant::now();
            let boxes: Vec<capture_native::SomBox> = snap
                .controls
                .iter()
                .take(32)
                .enumerate()
                .map(|(i, c)| capture_native::SomBox {
                    label_num: i + 1,
                    left: c.left,
                    top: c.top,
                    w: c.w,
                    h: c.h,
                })
                .collect();
            let _ = capture_native::annotate_som_bgra(&f.bgra, f.width, f.height, &boxes);
            let sms = (t_som.elapsed().as_secs_f64() * 1000.0 * 10.0).round() / 10.0;
            let t_enc = std::time::Instant::now();
            let jlen = capture_native::encode_jpeg_bytes(&f.bgra, f.width, f.height)
                .map(|b| b.len())
                .unwrap_or(0);
            let jms = (t_enc.elapsed().as_secs_f64() * 1000.0 * 10.0).round() / 10.0;
            (true, f.width, f.height, f.capture_ms, f.backend, dh, pdh, jlen, jms, sms)
        }
        Err(_) => (false, 0, 0, 0.0, "none", 0, 0, 0, 0.0, 0.0),
    };
    let cap_wall_ms = (t_cap.elapsed().as_secs_f64() * 1000.0 * 10.0).round() / 10.0;
    let roi = capture_native::capture_screen(
        Some(capture_native::NormRegion {
            x: 100.0,
            y: 100.0,
            w: 250.0,
            h: 200.0,
        }),
        0,
    );
    let (roi_ok, roi_w, roi_h, roi_ms, ocr_status, ocr_ms, ocr_lines) = match &roi {
        Ok(f) => {
            let o = ocr_native::recognize_bgra(&f.bgra, f.width, f.height, f.region, 40);
            (true, f.width, f.height, f.capture_ms, o.status, o.ocr_ms, o.items.len())
        }
        Err(_) => (false, 0, 0, 0.0, "capture_failed", 0.0, 0),
    };
    let ocr_avail = ocr_native::ocr_available();
    let diff_ms = if let Ok(f) = &full {
        let t = std::time::Instant::now();
        let _ = capture_native::analyze_diff_u32(&f.bgra, &f.bgra, f.width, f.height, 16);
        (t.elapsed().as_secs_f64() * 1000.0 * 10.0).round() / 10.0
    } else {
        0.0
    };
    let post_vision_mb = uia_native::process_memory_mb();
    let out = json!({
        "backend": "rust-c2",
        "workingSetMb": snap.working_set_mb,
        "workingSetMbPostVision": post_vision_mb,
        "rawInputActive": raw_started || input_native::raw_input_active(),
        "eventTagNonZero": input_native::event_tag() != 0,
        "epochSeq": input_native::epoch_seq(),
        "activeApp": snap.active_app,
        "windowsCount": snap.windows.len(),
        "windowsMs": snap.windows_ms,
        "controlsCount": snap.controls.len(),
        "controlsMs": snap.controls_ms,
        "controlsTruncated": snap.truncated,
        "captureOk": cap_ok,
        "captureBackend": cap_backend,
        "dxgiFallbackReason": dxgi_capture::last_fallback_reason(),
        "captureWidth": cap_w,
        "captureHeight": cap_h,
        "captureMs": cap_ms,
        "captureWarmMs": warm_cap_ms,
        "captureWallMs": cap_wall_ms,
        "ocrAvailable": ocr_avail,
        "ocrStatus": ocr_status,
        "ocrMs": ocr_ms,
        "ocrLinesCount": ocr_lines,
        "displaysCount": displays.len(),
        "jpegBytes": jpg_bytes,
        "jpegEncodeMs": jpg_ms,
        "somAnnotateMs": som_ms,
        "dhashHex": format!("{:016x}", dhash),
        "patchDhashHex": format!("{:016x}", patch_dhash),
        "diffSameMs": diff_ms,
        "roiOk": roi_ok,
        "roiWidth": roi_w,
        "roiHeight": roi_h,
        "roiMs": roi_ms,
    });
    println!("{}", serde_json::to_string_pretty(&out).unwrap_or_default());
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--benchmark") {
        run_benchmark();
        return;
    }
    if args.iter().any(|a| a == "--benchmark-c2") {
        run_benchmark_c2();
        return;
    }
    if args.iter().any(|a| a == "--daemon") {
        if let Err(e) = daemon::run_daemon() {
            eprintln!("opensky-native daemon error: {}", e);
            std::process::exit(1);
        }
        return;
    }
    if args.iter().any(|a| a == "--mcp") {
        if let Err(e) = mcp_stdio::run_mcp_stdio() {
            eprintln!("opensky-native mcp error: {}", e);
            std::process::exit(1);
        }
        return;
    }

    tauri::Builder::default()
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        toggle_sheet(app);
                    }
                })
                .build(),
        )
        .setup(|app| {
            let app_handle = app.handle().clone();
            let pill = pill_d2d::PillHandle::spawn(Arc::new(move || {
                toggle_sheet(&app_handle);
            }))
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;

            let sync_stop = Arc::new(AtomicBool::new(false));
            let sync_flag = Arc::clone(&sync_stop);
            let pill_bg = pill.clone();
            let _ = thread::Builder::new()
                .name("opensky-pill-sync".to_string())
                .spawn(move || {
                    while !sync_flag.load(Ordering::Acquire) {
                        sync_pill_from_services(&pill_bg);
                        for _ in 0..25 {
                            if sync_flag.load(Ordering::Acquire) {
                                return;
                            }
                            thread::sleep(Duration::from_millis(100));
                        }
                    }
                });

            app.manage(ShellState {
                pill: pill.clone(),
                sync_stop,
                embedded_daemon: Mutex::new(None),
            });

            let open_item = MenuItem::with_id(app, "open", "Ask OpenDive", true, None::<&str>)?;
            let pill_item = MenuItem::with_id(app, "pill", "Toggle Pill", true, None::<&str>)?;
            let daemon_item =
                MenuItem::with_id(app, "daemon", "Toggle Native C2 Daemon", true, None::<&str>)?;
            let stop_item = MenuItem::with_id(app, "stop", "Stop Task", true, None::<&str>)?;
            let quit_item =
                MenuItem::with_id(app, "quit", "Quit OpenDive Native", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[&open_item, &pill_item, &daemon_item, &stop_item, &quit_item],
            )?;

            let tray_icon = app.default_window_icon().cloned();
            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("OpenDive Native")
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "open" => toggle_sheet(app),
                    "pill" => {
                        if let Some(state) = app.try_state::<ShellState>() {
                            state.pill.toggle_visibility();
                        }
                    }
                    "daemon" => {
                        if let Some(state) = app.try_state::<ShellState>() {
                            if let Ok(mut slot) = state.embedded_daemon.lock() {
                                if let Some(mut existing) = slot.take() {
                                    existing.stop();
                                    capture_native::release_capture_surface();
                                    uia_native::trim_working_set();
                                } else if !bridge_client::daemon_status().reachable {
                                    if let Ok(started) = daemon::start_embedded_daemon() {
                                        *slot = Some(started);
                                    }
                                }
                            }
                            sync_pill_from_services(&state.pill);
                        }
                    }
                    "stop" => {
                        let _ = bridge_client::bridge_stop();
                    }
                    "quit" => {
                        if let Some(state) = app.try_state::<ShellState>() {
                            state.sync_stop.store(true, Ordering::Release);
                            if let Ok(mut slot) = state.embedded_daemon.lock() {
                                if let Some(mut existing) = slot.take() {
                                    existing.stop();
                                }
                            }
                            state.pill.close();
                        }
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_sheet(tray.app_handle());
                    }
                });
            if let Some(icon) = tray_icon {
                tray_builder = tray_builder.icon(icon);
            }
            let _ = tray_builder.build(app)?;

            let _ = app.global_shortcut().register("CommandOrControl+Alt+Space");
            Ok(())
        })
        .on_window_event(|window, event| {
            // Destroy on-demand WebView2 sheet on close instead of keeping it resident.
            if window.label() == "sheet" {
                if let tauri::WindowEvent::Destroyed = event {
                    uia_native::trim_working_set();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_shell_status,
            get_daemon_status,
            get_c2_telemetry,
            get_mcp_config_snippet,
            toggle_embedded_daemon,
            run_c2_probe,
            observe_native,
            bridge_submit,
            bridge_stop,
            bridge_tasks,
            toggle_pill,
            close_sheet
        ])
        .run(tauri::generate_context!())
        .expect("error while running OpenDive Native");
}

#[cfg(test)]
mod tests {
    use super::compute_sheet_origin;

    #[test]
    fn computes_sheet_origin_primary_negative_monitor_and_bottom_flip() {
        // Primary 1920x1040 @ 1.0x, pill near top center
        let (x, y) = compute_sheet_origin((840, 8, 240, 42), (0, 0, 1920, 1040), 380.0, 500.0, 1.0);
        assert_eq!((x, y), (770.0, 58.0));

        // Left secondary monitor [-1920, 0), pill near far left edge -> clamped to -1912
        let (lx, ly) =
            compute_sheet_origin((-1915, 10, 240, 42), (-1920, 0, 1920, 1040), 380.0, 500.0, 1.0);
        assert_eq!((lx, ly), (-1912.0, 60.0));

        // Pill near bottom edge -> flips above pill
        let (fx, fy) =
            compute_sheet_origin((840, 980, 240, 42), (0, 0, 1920, 1040), 380.0, 500.0, 1.0);
        assert_eq!((fx, fy), (770.0, 472.0));

        // Fractional DPI 1.5x
        let (sx, sy) =
            compute_sheet_origin((1200, 15, 360, 63), (0, 0, 2880, 1560), 380.0, 500.0, 1.5);
        assert!((sx - 730.0).abs() < 0.01);
        assert!((sy - 60.0).abs() < 0.01);
    }
}
