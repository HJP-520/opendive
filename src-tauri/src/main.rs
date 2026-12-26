#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bridge_client;
mod capture_native;
mod daemon;
mod input_native;
mod pill_d2d;
mod uia_native;

use serde::Serialize;
use serde_json::{json, Value};
use std::sync::Arc;
use std::thread;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

struct ShellState {
    pill: pill_d2d::PillHandle,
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
    pill_valid: bool,
}

fn toggle_sheet(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("sheet") {
        let _ = win.close();
        uia_native::trim_working_set();
        return;
    }
    let _ = WebviewWindowBuilder::new(app, "sheet", WebviewUrl::App("index.html".into()))
        .title("OpenDive Native")
        .inner_size(360.0, 440.0)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .center()
        .build();
}

#[tauri::command]
fn get_shell_status(state: State<'_, ShellState>) -> ShellStatus {
    let bridge = bridge_client::bridge_status();
    state.pill.set_state(
        if bridge.busy {
            "Working…"
        } else if bridge.reachable {
            "Ask OpenDive…"
        } else {
            "OpenDive Native"
        },
        if bridge.busy {
            1
        } else if bridge.reachable {
            0
        } else {
            2
        },
    );
    ShellStatus {
        working_set_mb: uia_native::process_memory_mb(),
        active_app: uia_native::front_app(),
        bridge_reachable: bridge.reachable,
        bridge_busy: bridge.busy,
        bridge_provider: bridge.provider,
        bridge_model: bridge.model,
        pill_valid: state.pill.is_valid(),
    }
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
    let t_cap = std::time::Instant::now();
    let full = capture_native::capture_screen(None, 1440);
    let (cap_ok, cap_w, cap_h, cap_ms, dhash) = match &full {
        Ok(f) => (
            true,
            f.width,
            f.height,
            f.capture_ms,
            capture_native::compute_dhash(&f.bgra, f.width, f.height),
        ),
        Err(_) => (false, 0, 0, 0.0, 0),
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
    let (roi_ok, roi_w, roi_h, roi_ms) = match &roi {
        Ok(f) => (true, f.width, f.height, f.capture_ms),
        Err(_) => (false, 0, 0, 0.0),
    };
    let diff_ms = if let Ok(f) = &full {
        let t = std::time::Instant::now();
        let _ = capture_native::analyze_diff_u32(&f.bgra, &f.bgra, f.width, f.height, 16);
        (t.elapsed().as_secs_f64() * 1000.0 * 10.0).round() / 10.0
    } else {
        0.0
    };
    let out = json!({
        "backend": "rust-c2",
        "workingSetMb": snap.working_set_mb,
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
        "captureWidth": cap_w,
        "captureHeight": cap_h,
        "captureMs": cap_ms,
        "captureWallMs": cap_wall_ms,
        "dhashHex": format!("{:016x}", dhash),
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

            app.manage(ShellState { pill: pill.clone() });

            let open_item = MenuItem::with_id(app, "open", "Ask OpenDive", true, None::<&str>)?;
            let pill_item = MenuItem::with_id(app, "pill", "Toggle Pill", true, None::<&str>)?;
            let stop_item = MenuItem::with_id(app, "stop", "Stop Task", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit OpenDive Native", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_item, &pill_item, &stop_item, &quit_item])?;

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
                    "stop" => {
                        let _ = bridge_client::bridge_stop();
                    }
                    "quit" => {
                        if let Some(state) = app.try_state::<ShellState>() {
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
                if let tauri::WindowEvent::Destroyed = event {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_shell_status,
            observe_native,
            bridge_submit,
            bridge_stop,
            toggle_pill,
            close_sheet
        ])
        .run(tauri::generate_context!())
        .expect("error while running OpenDive Native");
}
