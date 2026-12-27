use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

use crate::capture_native::{
    analyze_diff_u32, annotate_som_bgra, capture_screen_on, check_tile_drift, compute_dhash,
    compute_tile_dhashes, encode_jpeg_data_url, encode_png_data_url, hamming_distance,
    release_capture_surface, NormRegion, SomBox, TILE_COUNT,
};
use crate::cost_native;
use crate::notes_native;
use crate::ocr_native;
use crate::playbooks_native;
use crate::shortcuts_native;
use crate::input_native::{
    bump_epoch, check_uipi_allowed, click_normalized_on, drag_normalized_on, epoch_seq,
    hold_input, list_displays, move_normalized_on, parse_chord_string, parse_vk,
    paste_text_preserving_clipboard, press_chord,
    random_bytes, raw_input_active, release_all, release_input, resolve_monitor_bounds, scroll_on,
    start_raw_input_monitor, type_text, user_input_seq, user_move_seq, wait_interruptible,
};
use crate::overlay_d2d;
use crate::uia_native::{
    active_lease_session_count, clear_all_leases, diff_controls, filter_controls,
    focus_window_by_query, format_compact_controls, front_app, headless_click_leased,
    headless_set_value_leased, invalidate_session_leases, invalidate_single_session_leases,
    latest_controls_for_session, list_visible_windows, match_visible_windows, probe_control_at,
    probe_controls, process_memory_mb, resolve_lease_checked, snapshot_controls_for_session,
    HeadlessOutcome, LeasedControl,
};

const MAX_BODY_BYTES: usize = 64 * 1024;
const MAX_HEADER_LINES: usize = 64;
const MAX_HEADER_LINE_BYTES: usize = 8192;
const MAX_CONCURRENT_CONNS: usize = 16;
const MAX_SESSIONS: usize = 16;
const MAX_FRAMES_PER_SESSION: usize = 8;
const MAX_TOTAL_FRAMES: usize = 64;
const MAX_TASKS: usize = 50;
const FRAME_TTL: Duration = Duration::from_secs(15);
const TILE_DRIFT_MAX_HAMMING: u32 = 14;

#[allow(dead_code)]
#[derive(Clone)]
struct RingFrame {
    frame_id: u64,
    captured_at: Instant,
    captured_at_ms: u64,
    epoch: u64,
    display_id: i64,
    dhash: u64,
    tile_dhashes: [u64; TILE_COUNT],
    width: u32,
    height: u32,
    region: Option<NormRegion>,
}

struct SessionState {
    last_used: Instant,
    frames: VecDeque<RingFrame>,
}

#[derive(Clone)]
struct TaskRecord {
    id: u64,
    session_id: String,
    task_type: String,
    summary: String,
    status: String,
    ok: bool,
    kind: String,
    text: String,
    created_at: u64,
    finished_at: u64,
    meta: Option<Value>,
}

impl TaskRecord {
    fn to_json(&self) -> Value {
        let mut obj = json!({
            "id": self.id,
            "type": self.task_type,
            "summary": self.summary,
            "sessionId": self.session_id,
            "status": self.status,
            "ok": self.ok,
            "kind": self.kind,
            "text": self.text,
            "createdAt": self.created_at,
            "finishedAt": self.finished_at,
        });
        if let (Some(dst), Some(Value::Object(src))) = (obj.as_object_mut(), self.meta.as_ref()) {
            for (k, v) in src {
                if k != "imageDataUrl" && !dst.contains_key(k) {
                    dst.insert(k.clone(), v.clone());
                }
            }
        }
        obj
    }
}

#[derive(Clone)]
struct ActionTrace {
    sig: String,
    app: String,
    visual_changed: bool,
}

#[derive(Default)]
struct LoopTracker {
    by_session: HashMap<String, VecDeque<ActionTrace>>,
}

impl LoopTracker {
    fn record(&mut self, session_id: &str, sig: String, app: &str, visual_changed: bool) -> Value {
        let q = self.by_session.entry(session_id.to_string()).or_default();
        q.push_back(ActionTrace {
            sig,
            app: app.to_string(),
            visual_changed,
        });
        while q.len() > 16 {
            q.pop_front();
        }
        let n = q.len();
        if n >= 3 {
            let s1 = &q[n - 1].sig;
            if !s1.is_empty() && q[n - 2].sig == *s1 && q[n - 3].sig == *s1 {
                let mut count = 3usize;
                while count < n && q[n - 1 - count].sig == *s1 {
                    count += 1;
                }
                return json!({
                    "looping": true,
                    "period": 1,
                    "kind": "repeat",
                    "count": count,
                    "suggestion": "Same action repeated 3+ times. Re-observe screen or change strategy."
                });
            }
        }
        if n >= 4 {
            let (a1, b1, a2, b2) = (&q[n - 4].sig, &q[n - 3].sig, &q[n - 2].sig, &q[n - 1].sig);
            if !a1.is_empty() && a1 != b1 && a1 == a2 && b1 == b2 {
                return json!({
                    "looping": true,
                    "period": 2,
                    "kind": "cycle",
                    "count": 2,
                    "suggestion": "Detected 2-step alternating loop. Re-observe state before continuing."
                });
            }
        }
        if n >= 6 {
            let (a1, b1, c1) = (&q[n - 6].sig, &q[n - 5].sig, &q[n - 4].sig);
            if !a1.is_empty()
                && (a1 != b1 || b1 != c1)
                && q[n - 3].sig == *a1
                && q[n - 2].sig == *b1
                && q[n - 1].sig == *c1
            {
                return json!({
                    "looping": true,
                    "period": 3,
                    "kind": "cycle",
                    "count": 2,
                    "suggestion": "Detected 3-step repeating loop. Stop repeating and re-plan."
                });
            }
        }
        if n >= 3 {
            let app_last = &q[n - 1].app;
            if q.iter()
                .rev()
                .take(3)
                .all(|t| !t.visual_changed && t.app == *app_last)
            {
                return json!({
                    "looping": true,
                    "period": 0,
                    "kind": "stagnation",
                    "count": 3,
                    "suggestion": "Last 3 actions produced no visible change in this app."
                });
            }
        }
        json!({ "looping": false, "period": 0, "kind": "none", "count": 0 })
    }

    fn clear_session(&mut self, session_id: &str) {
        self.by_session.remove(session_id);
    }

    fn clear_all(&mut self) {
        self.by_session.clear();
    }
}

fn should_abort_mid_batch_window_change(
    prev_action: &str,
    next_action: &str,
    start_hwnd: isize,
    current_hwnd: isize,
) -> bool {
    if start_hwnd == 0 || current_hwnd == 0 || start_hwnd == current_hwnd {
        return false;
    }
    if matches!(prev_action, "key" | "hotkey" | "press") {
        return false;
    }
    matches!(
        next_action,
        "type"
            | "click"
            | "double_click"
            | "triple_click"
            | "right_click"
            | "middle_click"
            | "drag"
    )
}

fn batch_signature_rust(steps: &[ActStep]) -> String {
    steps
        .iter()
        .map(|s| {
            let bx = s.x.map(|v| (v / 24.0).round() as i32);
            let by = s.y.map(|v| (v / 24.0).round() as i32);
            match s.action.as_str() {
                "scroll" => format!(
                    "scroll:{},{}@{:?},{:?}",
                    s.dx.unwrap_or(0).signum(),
                    s.dy.unwrap_or(0).signum(),
                    bx,
                    by
                ),
                "key" | "hotkey" | "press" => {
                    let k = s
                        .keys
                        .as_ref()
                        .map(|arr| arr.join("+"))
                        .or_else(|| s.text.clone())
                        .unwrap_or_default()
                        .to_ascii_lowercase();
                    format!("{}:{k}", s.action)
                }
                _ => {
                    if let Some(ref cid) = s.control_id {
                        format!("{}:ctrl:{cid}", s.action)
                    } else if let (Some(x), Some(y)) = (bx, by) {
                        format!("{}@{x},{y}", s.action)
                    } else {
                        s.action.clone()
                    }
                }
            }
        })
        .collect::<Vec<_>>()
        .join("|")
}

pub(crate) struct DaemonState {
    token: String,
    port: u16,
    sessions: Mutex<HashMap<String, SessionState>>,
    tasks: Mutex<VecDeque<TaskRecord>>,
    loops: Mutex<LoopTracker>,
    exec_lock: Mutex<()>,
}

static FRAME_COUNTER: AtomicU64 = AtomicU64::new(1);
static TASK_COUNTER: AtomicU64 = AtomicU64::new(1);

fn next_frame_id() -> u64 {
    FRAME_COUNTER.fetch_add(1, Ordering::AcqRel)
}

fn next_task_id() -> u64 {
    TASK_COUNTER.fetch_add(1, Ordering::AcqRel)
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl DaemonState {
    pub(crate) fn new(token: String, port: u16) -> Self {
        Self {
            token,
            port,
            sessions: Mutex::new(HashMap::new()),
            tasks: Mutex::new(VecDeque::new()),
            loops: Mutex::new(LoopTracker::default()),
            exec_lock: Mutex::new(()),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn push_frame(
        &self,
        session_id: &str,
        frame_id: u64,
        epoch: u64,
        display_id: i64,
        dhash: u64,
        tile_dhashes: [u64; TILE_COUNT],
        width: u32,
        height: u32,
        region: Option<NormRegion>,
    ) -> u64 {
        let now_ms = now_unix_ms();
        if let Ok(mut map) = self.sessions.lock() {
            for s in map.values_mut() {
                s.frames.retain(|f| f.captured_at.elapsed() <= FRAME_TTL);
            }
            let entry = map
                .entry(session_id.to_string())
                .or_insert_with(|| SessionState {
                    last_used: Instant::now(),
                    frames: VecDeque::new(),
                });
            entry.last_used = Instant::now();
            entry.frames.push_back(RingFrame {
                frame_id,
                captured_at: Instant::now(),
                captured_at_ms: now_ms,
                epoch,
                display_id,
                dhash,
                tile_dhashes,
                width,
                height,
                region,
            });
            while entry.frames.len() > MAX_FRAMES_PER_SESSION {
                entry.frames.pop_front();
            }
            while map.len() > MAX_SESSIONS {
                let oldest = map
                    .iter()
                    .min_by_key(|(_, s)| s.last_used)
                    .map(|(k, _)| k.clone());
                if let Some(k) = oldest {
                    map.remove(&k);
                } else {
                    break;
                }
            }
            loop {
                let total: usize = map.values().map(|s| s.frames.len()).sum();
                if total <= MAX_TOTAL_FRAMES {
                    break;
                }
                let oldest_sid = map
                    .iter()
                    .filter(|(_, s)| !s.frames.is_empty())
                    .min_by_key(|(_, s)| s.frames.front().map(|f| f.captured_at))
                    .map(|(k, _)| k.clone());
                if let Some(k) = oldest_sid {
                    if let Some(s) = map.get_mut(&k) {
                        s.frames.pop_front();
                    }
                } else {
                    break;
                }
            }
        }
        now_ms
    }

    fn get_frame(&self, session_id: &str, frame_id: u64) -> Option<RingFrame> {
        let map = self.sessions.lock().ok()?;
        let session = map.get(session_id)?;
        session.frames.iter().find(|f| f.frame_id == frame_id).cloned()
    }

    fn latest_frame(&self, session_id: &str) -> Option<RingFrame> {
        let map = self.sessions.lock().ok()?;
        let session = map.get(session_id)?;
        session.frames.back().cloned()
    }

    fn record_task(
        &self,
        session_id: &str,
        task_type: &str,
        summary: String,
        ok: bool,
        kind: &str,
        text: String,
        created_at: u64,
        meta: Option<Value>,
    ) -> u64 {
        let id = next_task_id();
        let status = if ok {
            "completed"
        } else if kind == "paused" || kind == "stopped" || kind == "notice" {
            "paused"
        } else {
            "failed"
        };
        let sanitized_meta = meta.map(|m| {
            if let Value::Object(mut map) = m {
                map.remove("imageDataUrl");
                Value::Object(map)
            } else {
                m
            }
        });
        let rec = TaskRecord {
            id,
            session_id: session_id.to_string(),
            task_type: task_type.to_string(),
            summary,
            status: status.to_string(),
            ok,
            kind: kind.to_string(),
            text,
            created_at,
            finished_at: now_unix_ms(),
            meta: sanitized_meta,
        };
        if let Ok(mut q) = self.tasks.lock() {
            q.push_back(rec);
            while q.len() > MAX_TASKS {
                q.pop_front();
            }
        }
        id
    }

    pub(crate) fn list_tasks(&self, session_filter: Option<&str>, limit: usize) -> Vec<Value> {
        let Ok(q) = self.tasks.lock() else {
            return Vec::new();
        };
        q.iter()
            .rev()
            .filter(|t| session_filter.map(|s| t.session_id == s).unwrap_or(true))
            .take(limit.clamp(1, MAX_TASKS))
            .map(|t| t.to_json())
            .collect()
    }

    pub(crate) fn get_task(&self, id: u64, session_filter: Option<&str>) -> Option<Value> {
        let q = self.tasks.lock().ok()?;
        let t = q.iter().find(|r| r.id == id)?;
        if let Some(s) = session_filter {
            if t.session_id != s {
                return None;
            }
        }
        Some(t.to_json())
    }

    fn invalidate_others(&self, keep_session: &str) {
        if let Ok(mut map) = self.sessions.lock() {
            for (id, s) in map.iter_mut() {
                if id != keep_session {
                    s.frames.clear();
                }
            }
        }
        invalidate_session_leases(keep_session);
    }

    fn clear_session(&self, session_id: &str) {
        if let Ok(mut map) = self.sessions.lock() {
            if let Some(s) = map.get_mut(session_id) {
                s.frames.clear();
            }
        }
        invalidate_single_session_leases(session_id);
        if let Ok(mut lt) = self.loops.lock() {
            lt.clear_session(session_id);
        }
    }

    fn clear_all(&self) {
        if let Ok(mut map) = self.sessions.lock() {
            for s in map.values_mut() {
                s.frames.clear();
            }
        }
        clear_all_leases();
        if let Ok(mut lt) = self.loops.lock() {
            lt.clear_all();
        }
    }

    fn session_ids(&self) -> Vec<String> {
        self.sessions
            .lock()
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default()
    }
}

fn generate_token_hex() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    random_bytes(&mut bytes)?;
    let mut out = String::with_capacity(64);
    for b in bytes {
        out.push_str(&format!("{:02x}", b));
    }
    Ok(out)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub(crate) fn valid_session_id(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 64
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
}

fn valid_host(host: &str, port: u16) -> bool {
    let lower = host.trim().to_ascii_lowercase();
    lower == format!("127.0.0.1:{}", port)
        || lower == format!("localhost:{}", port)
        || lower == format!("[::1]:{}", port)
}

fn parse_query(query: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let mut parts = pair.splitn(2, '=');
        let key = parts.next().unwrap_or("").trim();
        let val = parts.next().unwrap_or("").trim();
        if !key.is_empty() {
            out.insert(key.to_string(), val.replace("%20", " ").replace("+", " "));
        }
    }
    out
}

fn parse_region(query: &HashMap<String, String>) -> Result<Option<NormRegion>, String> {
    let keys = ["x", "y", "w", "h"];
    let present = keys.iter().filter(|k| query.contains_key(**k)).count();
    if present == 0 {
        return Ok(None);
    }
    if present != 4 {
        return Err("Invalid region.".to_string());
    }
    let x: f64 = query["x"].parse().map_err(|_| "Invalid region.")?;
    let y: f64 = query["y"].parse().map_err(|_| "Invalid region.")?;
    let w: f64 = query["w"].parse().map_err(|_| "Invalid region.")?;
    let h: f64 = query["h"].parse().map_err(|_| "Invalid region.")?;
    let region = NormRegion { x, y, w, h };
    region.validate()?;
    Ok(Some(region))
}

fn send_json(stream: &mut TcpStream, status: u16, reason: &str, body: &Value) {
    let payload = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    let header = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        status,
        reason,
        payload.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(&payload);
    let _ = stream.flush();
}

#[derive(Debug, Clone)]
pub(crate) struct ObserveParams {
    pub include_image: bool,
    pub include_controls: bool,
    pub include_windows: bool,
    pub include_ocr: bool,
    pub annotate: bool,
    pub diff_controls_flag: bool,
    pub compact_controls: bool,
    pub controls_mode: &'static str,
    pub control_query: Option<String>,
    pub display_id: Option<i64>,
    pub region: Option<NormRegion>,
}

fn build_observe_response(
    state: &DaemonState,
    raw_sid: &str,
    params: &ObserveParams,
) -> Result<Value, String> {
    let obs_start = Instant::now();
    let epoch = epoch_seq();
    let active_app = front_app();
    let monitor = resolve_monitor_bounds(params.display_id);
    let resolved_display_id = params.display_id.unwrap_or_else(|| {
        list_displays()
            .into_iter()
            .find(|d| d.bounds == monitor)
            .map(|d| d.id)
            .unwrap_or(0)
    });

    let mut resp = json!({
        "ok": true,
        "backend": "rust-c2",
        "sessionId": raw_sid,
        "epochSeq": epoch,
        "displayId": resolved_display_id,
        "activeApp": active_app,
    });
    let app_notes = notes_native::get_notes_for_app(&active_app);
    if !app_notes.is_empty() {
        resp["notes"] = json!(app_notes);
    }
    let mut capture_ms = 0.0f64;
    let mut encode_ms = 0.0f64;
    let mut ocr_ms = 0.0f64;
    let mut frame_id_opt: Option<u64> = None;
    let mut captured_for_ocr = None;
    let mut pending_raw_frame = None;
    let defer_encode =
        params.include_image && params.include_controls && params.annotate && params.region.is_none();

    if params.include_windows {
        let (windows, windows_ms) = list_visible_windows();
        resp["windows"] = serde_json::to_value(windows).unwrap_or(json!([]));
        resp["windowsMs"] = json!(windows_ms);
    }
    if params.include_image {
        let frame = capture_screen_on(monitor, params.region, 1440)?;
        capture_ms = frame.capture_ms;
        let dhash = compute_dhash(&frame.bgra, frame.width, frame.height);
        let tile_dhashes = compute_tile_dhashes(&frame.bgra, frame.width, frame.height);
        let frame_id = next_frame_id();
        let captured_at_ms = state.push_frame(
            raw_sid,
            frame_id,
            epoch,
            resolved_display_id,
            dhash,
            tile_dhashes,
            frame.width,
            frame.height,
            frame.region,
        );
        frame_id_opt = Some(frame_id);
        resp["frameId"] = json!(frame_id);
        resp["capturedAt"] = json!(captured_at_ms);
        resp["width"] = json!(frame.width);
        resp["height"] = json!(frame.height);
        resp["captureMs"] = json!(frame.capture_ms);
        resp["captureBackend"] = json!(frame.backend);
        if frame.unchanged {
            resp["captureUnchanged"] = json!(true);
        }
        resp["dhash"] = json!(format!("{:016x}", dhash));
        if let Some(r) = frame.region {
            resp["region"] = serde_json::to_value(r).unwrap_or(Value::Null);
        }
        if !defer_encode {
            let t_enc = Instant::now();
            let encoded = if params.region.is_some() {
                encode_png_data_url(&frame.bgra, frame.width, frame.height)
            } else {
                encode_jpeg_data_url(&frame.bgra, frame.width, frame.height)
            };
            encode_ms = (t_enc.elapsed().as_secs_f64() * 1000.0 * 10.0).round() / 10.0;
            if let Ok(url) = encoded {
                resp["imageDataUrl"] = json!(url);
            }
        }
        if params.include_ocr || defer_encode {
            if defer_encode {
                pending_raw_frame = Some(frame);
            } else {
                captured_for_ocr = Some(frame);
            }
        }
    } else if params.include_ocr {
        if let Ok(frame) = capture_screen_on(monitor, params.region, 1440) {
            capture_ms = frame.capture_ms;
            captured_for_ocr = Some(frame);
        }
    }
    if params.include_ocr {
        let ocr_src = captured_for_ocr.as_ref().or(pending_raw_frame.as_ref());
        let out = match ocr_src {
            Some(f) => ocr_native::recognize_bgra(&f.bgra, f.width, f.height, f.region, 80),
            None => ocr_native::OcrOutput {
                status: "capture_failed",
                items: Vec::new(),
                truncated: false,
                ocr_ms: 0.0,
            },
        };
        ocr_ms = out.ocr_ms;
        resp["ocrStatus"] = json!(out.status);
        resp["ocrText"] = serde_json::to_value(out.items).unwrap_or(json!([]));
        if out.truncated {
            resp["ocrTruncated"] = json!(true);
        }
    }
    let mut controls_ms = 0.0f64;
    if params.include_controls {
        let prev_controls = if params.diff_controls_flag {
            latest_controls_for_session(raw_sid)
        } else {
            None
        };
        let (raw_controls, cms, truncated, lease_id) = snapshot_controls_for_session(
            raw_sid,
            96,
            epoch,
            frame_id_opt,
            params.controls_mode == "skeleton",
        );
        controls_ms = cms;
        let query_trimmed = params
            .control_query
            .as_deref()
            .map(str::trim)
            .filter(|q| !q.is_empty());
        let controls = match query_trimmed {
            Some(q) => filter_controls(&raw_controls, q),
            None => raw_controls,
        };
        if let Some(q) = query_trimmed {
            resp["controlQuery"] = json!(q);
        }
        if defer_encode {
            if let Some(ref f) = pending_raw_frame {
                let t_enc = Instant::now();
                let encoded = if !controls.is_empty() {
                    let boxes: Vec<SomBox> = controls
                        .iter()
                        .take(64)
                        .enumerate()
                        .map(|(i, c)| SomBox {
                            label_num: i + 1,
                            left: c.left,
                            top: c.top,
                            w: c.w,
                            h: c.h,
                        })
                        .collect();
                    let som = annotate_som_bgra(&f.bgra, f.width, f.height, &boxes);
                    resp["annotated"] = json!(true);
                    encode_jpeg_data_url(&som, f.width, f.height)
                } else {
                    encode_jpeg_data_url(&f.bgra, f.width, f.height)
                };
                encode_ms = (t_enc.elapsed().as_secs_f64() * 1000.0 * 10.0).round() / 10.0;
                if let Ok(url) = encoded {
                    resp["imageDataUrl"] = json!(url);
                }
            }
        }
        resp["controlsReturned"] = json!(controls.len());
        if params.compact_controls {
            resp["controlsCompact"] = json!(format_compact_controls(&controls));
        }
        if let Some(prev) = prev_controls {
            resp["controlsDiff"] =
                serde_json::to_value(diff_controls(&prev, &controls)).unwrap_or(Value::Null);
        }
        resp["controls"] = serde_json::to_value(controls).unwrap_or(json!([]));
        resp["controlsMs"] = json!(cms);
        resp["controlsTruncated"] = json!(truncated);
        resp["controlsLeaseId"] = json!(lease_id);
        resp["controlsMode"] = json!(params.controls_mode);
        if let Some(fid) = frame_id_opt {
            resp["controlsFrameId"] = json!(fid);
        }
    }
    let total_ms = (obs_start.elapsed().as_secs_f64() * 1000.0 * 10.0).round() / 10.0;
    resp["timings"] = json!({
        "captureMs": capture_ms,
        "encodeMs": encode_ms,
        "ocrMs": ocr_ms,
        "controlsMs": controls_ms,
        "totalMs": total_ms,
    });
    Ok(resp)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WaitForPredicate {
    pub active_app: Option<String>,
    pub control_name: Option<String>,
    pub control_query: Option<String>,
    pub ocr_text: Option<String>,
    #[serde(default)]
    pub visual_change: bool,
    pub source_frame_id: Option<u64>,
    pub timeout_ms: Option<u64>,
    pub poll_ms: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WaitForRequest {
    pub wait_for: WaitForPredicate,
    #[serde(default = "default_true")]
    pub include_image: bool,
    #[serde(default)]
    pub include_controls: bool,
    #[serde(default)]
    pub include_ocr_text: bool,
    #[serde(default)]
    pub include_windows: bool,
    pub controls_mode: Option<String>,
    pub control_query: Option<String>,
    #[serde(default)]
    pub compact_controls: bool,
    #[serde(default)]
    pub diff_controls: bool,
    #[serde(default)]
    pub annotate: bool,
    pub display_id: Option<i64>,
    pub region: Option<NormRegion>,
    pub session_id: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActRequest {
    pub steps: Vec<ActStep>,
    #[serde(default)]
    pub dry_run: bool,
    pub source_frame_id: Option<u64>,
    pub controls_lease_id: Option<u64>,
    pub display_id: Option<i64>,
    #[serde(default)]
    pub include_image: bool,
    #[serde(default)]
    pub include_controls: bool,
    #[serde(default)]
    pub compact_controls: bool,
    #[serde(default)]
    pub diff_controls: bool,
    pub control_query: Option<String>,
    pub verify: Option<bool>,
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActStep {
    pub action: String,
    #[serde(default = "default_effect")]
    pub effect: String,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub x2: Option<f64>,
    pub y2: Option<f64>,
    pub dx: Option<i32>,
    pub dy: Option<i32>,
    pub text: Option<String>,
    pub keys: Option<Vec<String>>,
    pub button: Option<String>,
    pub count: Option<u32>,
    pub control_id: Option<String>,
    pub ms: Option<u64>,
    pub seconds: Option<f64>,
    #[serde(default)]
    pub headless: bool,
    #[serde(default)]
    pub paste: bool,
}

fn default_effect() -> String {
    "none".to_string()
}

fn valid_norm_coord(v: f64) -> bool {
    v.is_finite() && (0.0..=1000.0).contains(&v)
}

fn step_mutates_desktop(step: &ActStep) -> bool {
    !matches!(step.action.as_str(), "wait" | "move")
}

fn resolve_step_keys(step: &ActStep) -> Result<Vec<String>, String> {
    if let Some(ref arr) = step.keys {
        if arr.is_empty() {
            return Err("keys array must not be empty.".to_string());
        }
        return Ok(arr.clone());
    }
    if let Some(ref txt) = step.text {
        let parsed = parse_chord_string(txt);
        if parsed.is_empty() {
            return Err("key/press requires non-empty text or keys.".to_string());
        }
        return Ok(parsed);
    }
    Err("key/press requires keys array or text chord.".to_string())
}

struct ValidatedStep {
    raw: ActStep,
    leased: Option<LeasedControl>,
    target_xy: Option<(f64, f64)>,
    keys: Vec<String>,
    wait_ms: u64,
}

fn validate_batch(
    steps: &[ActStep],
    session_id: &str,
    epoch: u64,
    controls_lease_id: Option<u64>,
    source_frame_id: Option<u64>,
) -> Result<Vec<ValidatedStep>, (u16, &'static str, String)> {
    let mut out = Vec::with_capacity(steps.len());
    for s in steps {
        let action = s.action.as_str();
        let leased = if let Some(cid) = s.control_id.as_deref() {
            match resolve_lease_checked(session_id, cid, epoch, controls_lease_id, source_frame_id) {
                Ok(item) => Some(item),
                Err(reason) => {
                    return Err((
                        409,
                        "paused",
                        format!("Control handle '{cid}' unavailable ({reason}). Observe again."),
                    ));
                }
            }
        } else {
            None
        };
        let mut target_xy = None;
        let mut keys = Vec::new();
        let mut wait_ms = 0u64;
        match action {
            "click" | "double_click" | "triple_click" | "right_click" | "middle_click" => {
                if let Some(ref item) = leased {
                    if let (Some(x), Some(y)) = (s.x, s.y) {
                        if (x - item.nx).abs() > 2.0 || (y - item.ny).abs() > 2.0 {
                            return Err((
                                400,
                                "invalid",
                                "Coordinates do not match leased controlId.".to_string(),
                            ));
                        }
                    }
                    target_xy = Some((item.nx, item.ny));
                } else {
                    let (Some(x), Some(y)) = (s.x, s.y) else {
                        return Err((400, "invalid", format!("{action} requires x/y or controlId.")));
                    };
                    if !valid_norm_coord(x) || !valid_norm_coord(y) {
                        return Err((400, "invalid", "Coordinates out of [0, 1000] bounds.".to_string()));
                    }
                    target_xy = Some((x, y));
                }
            }
            "move" => {
                let (Some(x), Some(y)) = (s.x, s.y) else {
                    return Err((400, "invalid", "move requires x and y.".to_string()));
                };
                if !valid_norm_coord(x) || !valid_norm_coord(y) {
                    return Err((400, "invalid", "Coordinates out of [0, 1000] bounds.".to_string()));
                }
                target_xy = Some((x, y));
            }
            "drag" => {
                let (Some(x1), Some(y1), Some(x2), Some(y2)) = (s.x, s.y, s.x2, s.y2) else {
                    return Err((400, "invalid", "drag requires x, y, x2, and y2.".to_string()));
                };
                if ![x1, y1, x2, y2].into_iter().all(valid_norm_coord) {
                    return Err((400, "invalid", "Drag coordinates out of [0, 1000] bounds.".to_string()));
                }
                target_xy = Some((x1, y1));
            }
            "scroll" => {
                let x = s.x.unwrap_or(500.0);
                let y = s.y.unwrap_or(500.0);
                if !valid_norm_coord(x) || !valid_norm_coord(y) {
                    return Err((400, "invalid", "Scroll coordinates out of [0, 1000] bounds.".to_string()));
                }
                if s.dx.unwrap_or(0) == 0 && s.dy.unwrap_or(0) == 0 {
                    return Err((400, "invalid", "scroll requires non-zero dx or dy.".to_string()));
                }
                if s.dx.unwrap_or(0).abs() > 3000 || s.dy.unwrap_or(0).abs() > 3000 {
                    return Err((400, "invalid", "scroll delta out of range [-3000, 3000].".to_string()));
                }
                target_xy = Some((x, y));
            }
            "key" | "hotkey" | "press" => {
                let parsed = resolve_step_keys(s).map_err(|e| (400, "invalid", e))?;
                for k in &parsed {
                    if parse_vk(k).is_none() {
                        return Err((400, "invalid", format!("Unsupported key: {k}")));
                    }
                }
                keys = parsed;
            }
            "type" => {
                let Some(ref txt) = s.text else {
                    return Err((400, "invalid", "type requires text.".to_string()));
                };
                if txt.chars().count() > 5000 {
                    return Err((400, "invalid", "type text exceeds 5000 characters.".to_string()));
                }
            }
            "focus_window" => {
                let query = s.text.as_deref().unwrap_or("").trim();
                if query.is_empty() || query.chars().count() > 200 {
                    return Err((400, "invalid", "focus_window requires non-empty text up to 200 characters.".to_string()));
                }
            }
            "hold" | "release" => {
                let target = s.text.as_deref().unwrap_or("").trim().to_ascii_lowercase();
                if target.is_empty() {
                    return Err((400, "invalid", format!("{action} requires text target.")));
                }
                let is_mouse = matches!(
                    target.as_str(),
                    "mouse_left" | "left_button" | "mouse_right" | "right_button" | "mouse_middle" | "middle_button"
                );
                let is_all = action == "release" && target == "all";
                if !is_mouse && !is_all && parse_vk(&target).is_none() {
                    return Err((400, "invalid", format!("Unsupported {action} target: {target}")));
                }
            }
            "wait" => {
                wait_ms = if let Some(ms) = s.ms {
                    ms.min(10_000)
                } else if let Some(sec) = s.seconds {
                    if !sec.is_finite() || sec < 0.0 {
                        return Err((400, "invalid", "Invalid wait seconds.".to_string()));
                    }
                    (sec * 1000.0).round().min(10_000.0) as u64
                } else {
                    250
                };
            }
            other => {
                return Err((400, "invalid", format!("Unsupported action: {other}")));
            }
        }
        out.push(ValidatedStep {
            raw: s.clone(),
            leased,
            target_xy,
            keys,
            wait_ms,
        });
    }
    Ok(out)
}

fn build_recovery_hint(
    outcome: &str,
    kind: &str,
    looping: bool,
    loop_kind: Option<&str>,
    had_type_step: bool,
) -> Option<Value> {
    if kind == "uipi_blocked" {
        return Some(json!({
            "strategy": "elevate_or_handoff",
            "reason": "Target window runs at a higher Windows integrity level (UIPI).",
            "suggestedNext": "Ask the user to handle the elevated window directly or switch to a standard-privilege app.",
        }));
    }
    if outcome == "visual_drift" {
        return Some(json!({
            "strategy": "reobserve_fresh",
            "reason": "Target pixels changed between observation and execution.",
            "suggestedNext": "Call opensky_observe for a fresh frame and verify the target location before acting again.",
        }));
    }
    if outcome == "window_changed" {
        return Some(json!({
            "strategy": "refocus_or_reobserve",
            "reason": "Foreground window changed mid-batch.",
            "suggestedNext": "Re-observe the screen and confirm window focus before issuing remaining steps.",
        }));
    }
    if looping {
        let is_stag = loop_kind == Some("stagnation");
        return Some(json!({
            "strategy": "break_loop",
            "reason": if is_stag {
                "Consecutive actions produced no visible screen change."
            } else {
                "Repeating action cycle detected."
            },
            "suggestedNext": if is_stag {
                "Try a different control, keyboard shortcut, or scroll/focus step instead of repeating."
            } else {
                "Break the loop by re-observing with controls/OCR and choosing an alternative workflow."
            },
        }));
    }
    if outcome == "unverified" && had_type_step {
        return Some(json!({
            "strategy": "retry_type_with_paste",
            "reason": "Typing produced no visible change; an active Windows IME or editor may have intercepted synthetic keystrokes.",
            "suggestedNext": "Retry the type step with paste: true (CJK-safe clipboard paste) or headless: true with a leased controlId, or confirm input focus first.",
        }));
    }
    if outcome == "unverified" {
        return Some(json!({
            "strategy": "verify_or_fallback_uia",
            "reason": "Action was dispatched but no post-action visual change was confirmed.",
            "suggestedNext": "Observe with includeControls or OCR to verify state; prefer headless UIA controlId invocation if supported.",
        }));
    }
    if kind == "stopped" {
        return Some(json!({
            "strategy": "wait_for_user",
            "reason": "Execution stopped due to cancellation or user takeover.",
            "suggestedNext": "Do not resume automatically; wait for explicit user confirmation.",
        }));
    }
    None
}

fn classify_act_outcome(mutates_desktop: bool, diff_changed: Option<bool>) -> (bool, &'static str, &'static str) {
    if !mutates_desktop {
        return (true, "done", "confirmed");
    }
    match diff_changed {
        Some(true) => (true, "done", "confirmed"),
        Some(false) | None => (false, "notice", "unverified"),
    }
}

pub(crate) fn exec_status(state: &DaemonState, want_diag: bool) -> Value {
    let mut resp = json!({
        "ok": true,
        "busy": false,
        "paused": false,
        "configured": true,
        "provider": "rust-c2",
        "model": "native",
        "version": env!("CARGO_PKG_VERSION"),
        "pid": std::process::id(),
        "backend": "rust-c2",
        "epochSeq": epoch_seq(),
        "rawInputActive": raw_input_active(),
        "workingSetMb": process_memory_mb(),
    });
    if want_diag {
        let sessions = state.session_ids();
        let playbooks_stats = playbooks_native::playbooks_file_path()
            .map(|p| playbooks_native::stats_from(&p, playbooks_native::now_ms()))
            .unwrap_or_else(|| json!({ "total": 0, "apps": 0, "verifiedCount": 0 }));
        resp["diagnostics"] = json!({
            "backend": "rust-c2",
            "workingSetMb": process_memory_mb(),
            "epochSeq": epoch_seq(),
            "userInputSeq": user_input_seq(),
            "userMoveSeq": user_move_seq(),
            "rawInputActive": raw_input_active(),
            "displays": list_displays(),
            "playbooks": playbooks_stats,
            "sessions": {
                "activeSessions": sessions.len(),
                "sessionIds": sessions,
                "leaseSessions": active_lease_session_count(),
            }
        });
    }
    resp
}

pub(crate) fn exec_observe(
    state: &DaemonState,
    raw_sid: &str,
    params: &ObserveParams,
) -> (u16, Value) {
    if !valid_session_id(raw_sid) {
        return (400, json!({ "ok": false, "error": "Invalid sessionId." }));
    }
    match build_observe_response(state, raw_sid, params) {
        Ok(resp) => (200, resp),
        Err(e) => (500, json!({ "ok": false, "error": e })),
    }
}

pub(crate) fn exec_wait_for(
    state: &DaemonState,
    raw_sid: &str,
    req: &WaitForRequest,
) -> (u16, Value) {
    if !valid_session_id(raw_sid) {
        return (400, json!({ "ok": false, "error": "Invalid sessionId." }));
    }
    if let Some(ref r) = req.region {
        if let Err(e) = r.validate() {
            return (400, json!({ "ok": false, "error": e }));
        }
    }
    let wf = &req.wait_for;
    let want_app = wf
        .active_app
        .as_deref()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    let want_ctrl = wf
        .control_name
        .as_deref()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    let want_ctrl_query = wf
        .control_query
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let want_ocr = wf
        .ocr_text
        .as_deref()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    let want_visual = wf.visual_change;
    if want_app.is_none()
        && want_ctrl.is_none()
        && want_ctrl_query.is_none()
        && want_ocr.is_none()
        && !want_visual
    {
        return (
            400,
            json!({
                "ok": false,
                "error": "waitFor requires at least one condition (activeApp, controlName, controlQuery, ocrText, or visualChange)."
            }),
        );
    }
    let timeout_ms = wf.timeout_ms.unwrap_or(5000);
    if !(100..=15_000).contains(&timeout_ms) {
        return (
            400,
            json!({ "ok": false, "error": "waitFor.timeoutMs must be between 100 and 15000." }),
        );
    }
    let poll_ms = wf.poll_ms.unwrap_or(150);
    if !(50..=1000).contains(&poll_ms) {
        return (
            400,
            json!({ "ok": false, "error": "waitFor.pollMs must be between 50 and 1000." }),
        );
    }
    let start_epoch = epoch_seq();
    let mut baseline_dhash: Option<u64> = None;
    if want_visual {
        if let Some(fid) = wf.source_frame_id {
            let Some(frame) = state.get_frame(raw_sid, fid) else {
                return (
                    409,
                    json!({ "ok": false, "kind": "paused", "error": "waitFor sourceFrameId is unavailable." }),
                );
            };
            if frame.epoch != start_epoch || frame.captured_at.elapsed() > FRAME_TTL {
                return (
                    409,
                    json!({ "ok": false, "kind": "paused", "error": "waitFor sourceFrameId expired." }),
                );
            }
            baseline_dhash = Some(frame.dhash);
        }
    }
    let controls_mode = if req.controls_mode.as_deref() == Some("skeleton") {
        "skeleton"
    } else {
        "interactive"
    };
    let params = ObserveParams {
        include_image: req.include_image,
        include_controls: req.include_controls,
        include_windows: req.include_windows,
        include_ocr: req.include_ocr_text,
        annotate: req.annotate,
        diff_controls_flag: req.diff_controls,
        compact_controls: req.compact_controls,
        controls_mode,
        control_query: req
            .control_query
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from),
        display_id: req.display_id,
        region: req.region,
    };
    let monitor = resolve_monitor_bounds(req.display_id);
    let started = Instant::now();
    let mut attempts = 0u32;
    let round_ms = |d: Duration| (d.as_secs_f64() * 1000.0 * 10.0).round() / 10.0;
    let mut matched = false;
    let mut stopped = false;

    loop {
        if epoch_seq() != start_epoch {
            stopped = true;
            break;
        }
        attempts += 1;
        let mut ok = true;
        if let Some(ref target_app) = want_app {
            if !front_app().to_lowercase().contains(target_app) {
                ok = false;
            }
        }
        if ok && (want_ctrl.is_some() || want_ctrl_query.is_some()) {
            // Use side-effect-free probe_controls so polling does not pollute session leases/diffControls.
            let controls = probe_controls(96, controls_mode == "skeleton");
            if let Some(target_ctrl) = want_ctrl.as_deref() {
                if !controls
                    .iter()
                    .any(|c| c.name.to_lowercase().contains(target_ctrl))
                {
                    ok = false;
                }
            }
            if ok {
                if let Some(q) = want_ctrl_query.as_deref() {
                    if filter_controls(&controls, q).is_empty() {
                        ok = false;
                    }
                }
            }
        }
        let mut polled_frame = None;
        if ok && (want_visual || want_ocr.is_some()) {
            if let Ok(f) = capture_screen_on(monitor, req.region, 1440) {
                polled_frame = Some(f);
            } else {
                ok = false;
            }
        }
        if ok && want_visual {
            if let Some(ref f) = polled_frame {
                let dh = compute_dhash(&f.bgra, f.width, f.height);
                match baseline_dhash {
                    None => {
                        baseline_dhash = Some(dh);
                        ok = false;
                    }
                    Some(base) => {
                        ok = hamming_distance(base, dh) >= 3;
                    }
                }
            } else {
                ok = false;
            }
        }
        if ok && want_ocr.is_some() {
            let target_ocr = want_ocr.as_deref().unwrap();
            if let Some(ref f) = polled_frame {
                let ocr = ocr_native::recognize_bgra(&f.bgra, f.width, f.height, f.region, 80);
                if !ocr
                    .items
                    .iter()
                    .any(|item| item.text.to_lowercase().contains(target_ocr))
                {
                    ok = false;
                }
            } else {
                ok = false;
            }
        }
        if epoch_seq() != start_epoch {
            stopped = true;
            break;
        }
        if ok {
            matched = true;
            break;
        }
        let elapsed = started.elapsed().as_millis() as u64;
        if elapsed >= timeout_ms {
            break;
        }
        let mut remain = (timeout_ms - elapsed).min(poll_ms);
        while remain > 0 {
            if epoch_seq() != start_epoch {
                stopped = true;
                break;
            }
            let slice = remain.min(25);
            thread::sleep(Duration::from_millis(slice));
            remain -= slice;
        }
        if stopped {
            break;
        }
    }

    if stopped {
        return (
            200,
            json!({
                "ok": false,
                "kind": "stopped",
                "backend": "rust-c2",
                "sessionId": raw_sid,
                "epochSeq": epoch_seq(),
                "waitFor": {
                    "matched": false,
                    "reason": "stopped",
                    "attempts": attempts,
                    "elapsedMs": round_ms(started.elapsed()),
                },
            }),
        );
    }
    match build_observe_response(state, raw_sid, &params) {
        Ok(mut resp) => {
            resp["waitFor"] = json!({
                "matched": matched,
                "reason": if matched { "matched" } else { "timeout" },
                "attempts": attempts,
                "elapsedMs": round_ms(started.elapsed()),
            });
            (200, resp)
        }
        Err(e) => (500, json!({ "ok": false, "error": e })),
    }
}

pub(crate) fn exec_playbooks_get_at(
    path: &std::path::Path,
    app: Option<&str>,
    query: Option<&str>,
) -> (u16, Value) {
    let now = playbooks_native::now_ms();
    let q = query.map(str::trim).unwrap_or("");
    let playbooks = if !q.is_empty() {
        playbooks_native::match_playbooks_from(path, app, q, 0.5, 5, now)
    } else {
        playbooks_native::list_playbooks_from(path, app, now)
    };
    let stats = playbooks_native::stats_from(path, now);
    (200, json!({ "ok": true, "playbooks": playbooks, "stats": stats }))
}

pub(crate) fn exec_playbooks_post_at(path: &std::path::Path, val: &Value) -> (u16, Value) {
    let now = playbooks_native::now_ms();
    let action = val.get("action").and_then(|v| v.as_str()).unwrap_or("");
    match action {
        "save" => match playbooks_native::save_playbook_to(path, val, now) {
            Ok(pb) => (200, json!({ "ok": true, "playbook": pb })),
            Err(e) => (400, json!({ "ok": false, "error": e })),
        },
        "remove" => {
            let id = val.get("id").and_then(|v| v.as_str()).unwrap_or("");
            match playbooks_native::remove_playbook_from(path, id) {
                Ok(removed) => (200, json!({ "ok": true, "removed": removed })),
                Err(e) => (400, json!({ "ok": false, "error": e })),
            }
        }
        "recordOutcome" => {
            let id = val.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let ok = val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
            match playbooks_native::record_outcome_in(path, id, ok, now) {
                Ok(Some(pb)) => (200, json!({ "ok": true, "playbook": pb })),
                Ok(None) => (404, json!({ "ok": false, "error": "Playbook not found." })),
                Err(e) => (400, json!({ "ok": false, "error": e })),
            }
        }
        "bind" => {
            let id = val.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let params = val.get("params").cloned().unwrap_or_else(|| json!({}));
            match playbooks_native::bind_playbook_from(path, id, &params, now) {
                Ok(bound) => (200, json!({ "ok": true, "bound": bound })),
                Err(e) => (400, json!({ "ok": false, "error": e })),
            }
        }
        _ => (400, json!({ "ok": false, "error": "Unsupported playbook action." })),
    }
}

pub(crate) fn exec_notes(
    action: &str,
    app: Option<&str>,
    note: Option<&str>,
    index: Option<usize>,
) -> (u16, Value) {
    let Some(path) = notes_native::notes_file_path() else {
        return (500, json!({ "ok": false, "error": "APPDATA is not set." }));
    };
    let res = match action {
        "list" => notes_native::list_notes_from(&path, app),
        "add" => match (app, note) {
            (Some(a), Some(n)) => notes_native::add_note_to(&path, a, n),
            _ => Err("app and note are required.".to_string()),
        },
        "remove" => match app {
            Some(a) => notes_native::remove_note_from(&path, a, index, note),
            None => Err("app is required.".to_string()),
        },
        "clear" => notes_native::clear_notes_from(&path, app),
        _ => Err("Unsupported notes action.".to_string()),
    };
    match res {
        Ok(v) => (200, v),
        Err(e) => (400, json!({ "ok": false, "error": e })),
    }
}

pub(crate) fn exec_stop_scoped(
    state: &DaemonState,
    session_id: Option<&str>,
    scope: &str,
) -> Value {
    if scope == "session" {
        if let Some(sid) = session_id.filter(|s| valid_session_id(s)) {
            state.clear_session(sid);
            return json!({
                "ok": true,
                "stopped": true,
                "scope": "session",
                "sessionId": sid,
                "epochSeq": epoch_seq(),
            });
        }
    }
    exec_stop(state)
}

pub(crate) fn exec_stop(state: &DaemonState) -> Value {
    let new_epoch = bump_epoch();
    release_all();
    overlay_d2d::hide_reticle();
    release_capture_surface();
    state.clear_all();
    json!({ "ok": true, "stopped": true, "scope": "all", "epochSeq": new_epoch })
}

pub(crate) fn exec_act(state: &DaemonState, raw_sid: &str, req: &ActRequest) -> (u16, Value) {
    let created_at = now_unix_ms();
    let act_start = Instant::now();
    if req.steps.is_empty() || req.steps.len() > 8 {
        return (
            400,
            json!({ "ok": false, "error": "steps must contain 1-8 items." }),
        );
    }
    if !valid_session_id(raw_sid) {
        return (400, json!({ "ok": false, "error": "Invalid sessionId." }));
    }
    let epoch = epoch_seq();
    let prev_controls = if !req.dry_run && req.include_controls && req.diff_controls {
        latest_controls_for_session(raw_sid)
    } else {
        None
    };
    let mut source_frame: Option<RingFrame> = None;
    if let Some(fid) = req.source_frame_id {
        let Some(frame) = state.get_frame(raw_sid, fid) else {
            return (
                409,
                json!({ "ok": false, "kind": "paused", "error": "Referenced frame is unavailable." }),
            );
        };
        if frame.epoch != epoch || frame.captured_at.elapsed() > FRAME_TTL {
            return (
                409,
                json!({ "ok": false, "kind": "paused", "error": "Referenced frame expired." }),
            );
        }
        source_frame = Some(frame);
    }

    let validated = match validate_batch(
        &req.steps,
        raw_sid,
        epoch,
        req.controls_lease_id,
        req.source_frame_id,
    ) {
        Ok(v) => v,
        Err((status, kind, msg)) => {
            return (status, json!({ "ok": false, "kind": kind, "error": msg }));
        }
    };

    let monitor = resolve_monitor_bounds(
        req.display_id
            .or_else(|| source_frame.as_ref().map(|sf| sf.display_id).filter(|&id| id != 0)),
    );
    let mut tracked_app = front_app();
    let mut probed_flags: Vec<bool> = Vec::with_capacity(validated.len());
    let mut probed_meta: Vec<Option<(String, String)>> = Vec::with_capacity(validated.len());
    let mut cost_hits: Vec<Option<cost_native::CostHit>> = Vec::with_capacity(validated.len());
    for v in &validated {
        let is_raw_click = v.leased.is_none()
            && matches!(
                v.raw.action.as_str(),
                "click" | "double_click" | "triple_click" | "right_click" | "middle_click"
            );
        let probed = if is_raw_click {
            v.target_xy.and_then(|(nx, ny)| probe_control_at(nx, ny, monitor))
        } else {
            None
        };
        probed_flags.push(probed.is_some());
        let role = v
            .leased
            .as_ref()
            .map(|c| c.role.as_str())
            .or_else(|| probed.as_ref().map(|(r, _)| r.as_str()));
        let name = v
            .leased
            .as_ref()
            .map(|c| c.name.as_str())
            .or_else(|| probed.as_ref().map(|(_, n)| n.as_str()));
        let hit = cost_native::classify_step(
            v.raw.action.as_str(),
            v.raw.effect.as_str(),
            v.raw.text.as_deref(),
            &v.keys,
            role,
            name,
            &tracked_app,
        );
        cost_hits.push(hit);
        probed_meta.push(probed);
        if v.raw.action == "focus_window" {
            let query = v.raw.text.as_deref().unwrap_or("");
            let matched_apps: Vec<String> = match_visible_windows(query)
                .into_iter()
                .map(|w| w.app)
                .collect();
            tracked_app = cost_native::infer_next_app_after_focus(query, &matched_apps);
        }
    }

    if req.dry_run {
        let analyzed: Vec<Value> = validated
            .iter()
            .zip(cost_hits.iter())
            .zip(probed_flags.iter())
            .enumerate()
            .map(|(i, ((v, hit), &probed_ok))| {
                json!({
                    "index": i,
                    "action": v.raw.action,
                    "effect": v.raw.effect,
                    "needsApproval": hit.is_some(),
                    "approvalKind": hit.as_ref().map(|h| h.kind),
                    "approvalReason": hit.as_ref().map(|h| h.reason.as_str()),
                    "x": v.target_xy.map(|p| p.0),
                    "y": v.target_xy.map(|p| p.1),
                    "controlFound": v.leased.is_some(),
                    "probedControl": probed_ok,
                    "matchedWindowsCount": if v.raw.action == "focus_window" { json!(match_visible_windows(v.raw.text.as_deref().unwrap_or("")).len()) } else { Value::Null },
                    "paste": if v.raw.paste { json!(true) } else { Value::Null },
                    "keys": if v.keys.is_empty() { Value::Null } else { json!(v.keys) },
                })
            })
            .collect();
        return (
            200,
            json!({
                "ok": true,
                "kind": "dry_run",
                "dryRun": true,
                "executed": false,
                "sessionId": raw_sid,
                "steps": analyzed,
            }),
        );
    }

    if let Some((risky, hit)) = validated
        .iter()
        .zip(cost_hits.iter())
        .find_map(|(v, h)| h.as_ref().map(|hit| (v, hit)))
    {
        return (
            403,
            json!({
                "ok": false,
                "kind": "approval_required",
                "approvalKind": hit.kind,
                "approvalReason": hit.reason,
                "error": format!("Step '{}' requires interactive approval in the GUI ({}).", risky.raw.action, hit.reason),
            }),
        );
    }

    let Ok(_guard) = state.exec_lock.lock() else {
        return (
            500,
            json!({ "ok": false, "error": "Execution lock poisoned." }),
        );
    };

    let mutates_desktop = validated.iter().any(|v| step_mutates_desktop(&v.raw));
    let needs_uipi = validated.iter().any(|v| !matches!(v.raw.action.as_str(), "wait"));
    if needs_uipi {
        let fg = unsafe { GetForegroundWindow() };
        if !check_uipi_allowed(fg) {
            return (
                403,
                json!({
                    "ok": false,
                    "kind": "uipi_blocked",
                    "error": "Target window runs at a higher integrity level.",
                    "recovery": build_recovery_hint("", "uipi_blocked", false, None, false),
                }),
            );
        }
    }

    let monitor = resolve_monitor_bounds(
        req.display_id
            .or_else(|| source_frame.as_ref().map(|sf| sf.display_id).filter(|&id| id != 0)),
    );
    let before = if mutates_desktop {
        capture_screen_on(monitor, None, 1440).ok()
    } else {
        None
    };
    let before_dhash = before
        .as_ref()
        .map(|f| compute_dhash(&f.bgra, f.width, f.height))
        .unwrap_or(0);
    let before_tiles = before
        .as_ref()
        .map(|f| compute_tile_dhashes(&f.bgra, f.width, f.height));

    if let (Some(ref sf), Some(ref bt)) = (&source_frame, &before_tiles) {
        if sf.region.is_none() {
            if let Some(target_step) = validated.iter().find(|v| {
                matches!(
                    v.raw.action.as_str(),
                    "click" | "double_click" | "triple_click" | "right_click" | "middle_click" | "drag"
                )
            }) {
                if let Some((nx, ny)) = target_step.target_xy {
                    if let Err(dist) =
                        check_tile_drift(&sf.tile_dhashes, bt, nx, ny, TILE_DRIFT_MAX_HAMMING)
                    {
                        let msg = format!(
                            "Target region changed before execution (tile Hamming distance {dist})."
                        );
                        let tid = state.record_task(
                            raw_sid,
                            "act",
                            req.steps.iter().map(|s| s.action.as_str()).collect::<Vec<_>>().join(", "),
                            false,
                            "paused",
                            msg.clone(),
                            created_at,
                            Some(json!({ "outcome": "visual_drift", "tileHamming": dist })),
                        );
                        return (
                            409,
                            json!({
                                "ok": false,
                                "taskId": tid,
                                "kind": "paused",
                                "outcome": "visual_drift",
                                "tileHamming": dist,
                                "error": msg,
                                "recovery": build_recovery_hint("visual_drift", "paused", false, None, false),
                            }),
                        );
                    }
                }
            }
        }
    }

    let start_fg_hwnd = unsafe { GetForegroundWindow().0 as isize };
    let mut results = Vec::new();
    let mut prev_action = "";
    let mut fg_changed_by_step = false;
    struct BatchHoldGuard {
        armed: bool,
    }
    impl Drop for BatchHoldGuard {
        fn drop(&mut self) {
            if self.armed {
                release_all();
            }
        }
    }
    let mut hold_guard = BatchHoldGuard { armed: false };
    for (step_idx, v) in validated.iter().enumerate() {
        if epoch_seq() != epoch {
            return (
                409,
                json!({ "ok": false, "kind": "stopped", "error": "Cancelled: epoch changed.", "results": results }),
            );
        }
        let cur_fg_hwnd = unsafe { GetForegroundWindow().0 as isize };
        if !matches!(v.raw.action.as_str(), "wait" | "move" | "focus_window") {
            let fg_win = unsafe { GetForegroundWindow() };
            if !check_uipi_allowed(fg_win) {
                return (
                    403,
                    json!({
                        "ok": false,
                        "kind": "uipi_blocked",
                        "error": "Target window runs at a higher integrity level.",
                        "results": results,
                        "recovery": build_recovery_hint("", "uipi_blocked", false, None, false),
                    }),
                );
            }
            if fg_changed_by_step || cur_fg_hwnd != start_fg_hwnd {
                let live_app = front_app();
                let probed = probed_meta.get(step_idx).and_then(|o| o.as_ref());
                let role = v
                    .leased
                    .as_ref()
                    .map(|c| c.role.as_str())
                    .or_else(|| probed.map(|(r, _)| r.as_str()));
                let name = v
                    .leased
                    .as_ref()
                    .map(|c| c.name.as_str())
                    .or_else(|| probed.map(|(_, n)| n.as_str()));
                if let Some(hit) = cost_native::classify_step(
                    v.raw.action.as_str(),
                    v.raw.effect.as_str(),
                    v.raw.text.as_deref(),
                    &v.keys,
                    role,
                    name,
                    &live_app,
                ) {
                    return (
                        403,
                        json!({
                            "ok": false,
                            "kind": "approval_required",
                            "approvalKind": hit.kind,
                            "approvalReason": hit.reason,
                            "results": results,
                            "error": format!("Step '{}' requires interactive approval in the GUI ({}).", v.raw.action, hit.reason),
                        }),
                    );
                }
            }
        }
        if step_idx > 0 {
            if should_abort_mid_batch_window_change(
                prev_action,
                &v.raw.action,
                start_fg_hwnd,
                cur_fg_hwnd,
            ) {
                return (
                    409,
                    json!({
                        "ok": false,
                        "kind": "paused",
                        "outcome": "window_changed",
                        "executedSteps": step_idx,
                        "results": results,
                        "error": "Active window changed mid-batch. Remaining steps aborted.",
                        "recovery": build_recovery_hint("window_changed", "paused", false, None, false),
                    }),
                );
            }
        }
        if v.raw.action == "focus_window" {
            fg_changed_by_step = true;
        }
        if v.raw.action == "hold" {
            hold_guard.armed = true;
        }
        prev_action = v.raw.action.as_str();
        let s = &v.raw;
        let outcome = match s.action.as_str() {
            "wait" => wait_interruptible(v.wait_ms, epoch)
                .map(|_| format!("waited:{}ms", v.wait_ms)),
            "move" => {
                let (nx, ny) = v.target_xy.unwrap();
                move_normalized_on(nx, ny, monitor, epoch).map(|_| "moved".to_string())
            }
            "drag" => {
                let (x1, y1) = v.target_xy.unwrap();
                overlay_d2d::show_reticle(x1, y1, monitor, 48, 350);
                drag_normalized_on(
                    x1,
                    y1,
                    s.x2.unwrap(),
                    s.y2.unwrap(),
                    s.button.as_deref().unwrap_or("left"),
                    10,
                    monitor,
                    epoch,
                )
                .map(|_| "dragged".to_string())
            }
            "click" | "double_click" | "triple_click" | "right_click" | "middle_click" => {
                let count = match s.action.as_str() {
                    "double_click" => 2,
                    "triple_click" => 3,
                    _ => s.count.unwrap_or(1),
                };
                let button = match s.action.as_str() {
                    "right_click" => "right",
                    "middle_click" => "middle",
                    _ => s.button.as_deref().unwrap_or("left"),
                };
                let (nx, ny) = v.target_xy.unwrap();
                if s.control_id.is_some() {
                    if s.headless {
                        let Some(ref leased) = v.leased else {
                            return (
                                409,
                                json!({ "ok": false, "kind": "paused", "error": "Paused · control lease missing." }),
                            );
                        };
                        match headless_click_leased(leased, epoch) {
                            HeadlessOutcome::Invoked(via) => Ok(format!("headless:{via}")),
                            HeadlessOutcome::Stale => {
                                Err("Paused · control lease expired.".to_string())
                            }
                            HeadlessOutcome::PointerFallback => {
                                overlay_d2d::show_reticle(nx, ny, monitor, 48, 320);
                                click_normalized_on(nx, ny, button, count, monitor, epoch)
                                    .map(|_| "pointer_fallback".to_string())
                            }
                        }
                    } else {
                        overlay_d2d::show_reticle(nx, ny, monitor, 48, 320);
                        click_normalized_on(nx, ny, button, count, monitor, epoch)
                            .map(|_| "clicked_control".to_string())
                    }
                } else {
                    overlay_d2d::show_reticle(nx, ny, monitor, 48, 320);
                    click_normalized_on(nx, ny, button, count, monitor, epoch)
                        .map(|_| "clicked".to_string())
                }
            }
            "scroll" => {
                let (nx, ny) = v.target_xy.unwrap();
                scroll_on(nx, ny, s.dx.unwrap_or(0), s.dy.unwrap_or(0), monitor, epoch)
                    .map(|_| "scrolled".to_string())
            }
            "key" | "hotkey" | "press" => {
                let refs: Vec<&str> = v.keys.iter().map(|k| k.as_str()).collect();
                press_chord(&refs, epoch).map(|_| "pressed".to_string())
            }
            "hold" => hold_input(s.text.as_deref().unwrap_or(""), epoch)
                .map(|_| "held".to_string()),
            "release" => release_input(s.text.as_deref().unwrap_or(""))
                .map(|_| "released".to_string()),
            "focus_window" => {
                focus_window_by_query(s.text.as_deref().unwrap_or(""), epoch)
            }
            "type" => {
                let text = s.text.as_deref().unwrap_or("");
                if s.headless {
                    if let Some(ref leased) = v.leased {
                        match headless_set_value_leased(leased, text, epoch) {
                            HeadlessOutcome::Invoked(via) => Ok(format!("headless:{via}")),
                            HeadlessOutcome::Stale => {
                                Err("Paused · control lease expired.".to_string())
                            }
                            HeadlessOutcome::PointerFallback => {
                                type_text(text, epoch).map(|_| "typed_fallback".to_string())
                            }
                        }
                    } else {
                        type_text(text, epoch).map(|_| "typed".to_string())
                    }
                } else if s.paste {
                    paste_text_preserving_clipboard(text, epoch).map(|via| via.to_string())
                } else {
                    type_text(text, epoch).map(|_| "typed".to_string())
                }
            }
            other => Err(format!("Unsupported action: {other}")),
        };
        match outcome {
            Ok(via) => results.push(via),
            Err(e) => {
                return (
                    409,
                    json!({ "ok": false, "kind": "paused", "error": e, "results": results }),
                );
            }
        }
    }
    hold_guard.armed = false;

    if mutates_desktop {
        state.invalidate_others(raw_sid);
    }

    let want_verify = mutates_desktop && req.verify.unwrap_or(true);
    let mut after = None;
    let mut diff_res = None;
    if want_verify || req.include_image {
        let waits: &[u64] = if want_verify { &[45, 90, 150] } else { &[0] };
        for &w_ms in waits {
            if w_ms > 0 && wait_interruptible(w_ms, epoch).is_err() {
                break;
            }
            let shot = capture_screen_on(monitor, None, 1440).ok();
            if let (Some(ref b), Some(ref a)) = (&before, &shot) {
                if b.width == a.width && b.height == a.height {
                    let d = analyze_diff_u32(&b.bgra, &a.bgra, b.width, b.height, 16);
                    let changed = d.changed;
                    diff_res = Some(d);
                    after = shot;
                    if changed {
                        break;
                    }
                    continue;
                }
            }
            after = shot;
            if !want_verify {
                break;
            }
        }
    }

    let diff_changed = diff_res.as_ref().map(|d| d.changed);
    let (ok, kind, outcome_label) = classify_act_outcome(mutates_desktop, diff_changed);
    let loop_info = if mutates_desktop {
        let sig = batch_signature_rust(&req.steps);
        let app_now = front_app();
        state
            .loops
            .lock()
            .ok()
            .map(|mut lt| lt.record(raw_sid, sig, &app_now, diff_changed.unwrap_or(false)))
    } else {
        None
    };
    let is_looping = loop_info
        .as_ref()
        .and_then(|v| v.get("looping").and_then(|b| b.as_bool()))
        .unwrap_or(false);
    let dhash_dist = match (&before, &after) {
        (Some(_), Some(a)) => {
            hamming_distance(before_dhash, compute_dhash(&a.bgra, a.width, a.height))
        }
        _ => 0,
    };
    let source_dhash_distance = source_frame
        .as_ref()
        .map(|sf| hamming_distance(sf.dhash, before_dhash));
    let display_id = req.display_id.unwrap_or_else(|| {
        list_displays()
            .into_iter()
            .find(|d| d.bounds == monitor)
            .map(|d| d.id)
            .unwrap_or(0)
    });

    let mut frame_id_opt = None;
    let mut image_url_opt = None;
    if req.include_image {
        if let Some(ref a) = after {
            let adhash = compute_dhash(&a.bgra, a.width, a.height);
            let atiles = compute_tile_dhashes(&a.bgra, a.width, a.height);
            let fid = next_frame_id();
            let _ = state.push_frame(
                raw_sid,
                fid,
                epoch,
                display_id,
                adhash,
                atiles,
                a.width,
                a.height,
                None,
            );
            frame_id_opt = Some(fid);
            image_url_opt = encode_jpeg_data_url(&a.bgra, a.width, a.height).ok();
        }
    }

    let total_ms = (act_start.elapsed().as_secs_f64() * 1000.0 * 10.0).round() / 10.0;
    let mut controls_payload: Option<Value> = None;
    let mut post_controls_ms: Option<f64> = None;
    if req.include_controls && epoch_seq() == epoch {
        let (raw_controls, cms, controls_truncated, lease_id) =
            snapshot_controls_for_session(raw_sid, 96, epoch, frame_id_opt, false);
        post_controls_ms = Some(cms);
        let q_trim = req
            .control_query
            .as_deref()
            .map(str::trim)
            .filter(|q| !q.is_empty());
        let visible_controls = match q_trim {
            Some(q) => filter_controls(&raw_controls, q),
            None => raw_controls,
        };
        let mut cobj = json!({
            "controlsReturned": visible_controls.len(),
            "controlsTruncated": controls_truncated,
            "controlsLeaseId": lease_id,
            "controlsMs": cms,
        });
        if let Some(q) = q_trim {
            cobj["controlQuery"] = json!(q);
        }
        if req.compact_controls {
            cobj["controlsCompact"] = json!(format_compact_controls(&visible_controls));
        }
        if let Some(ref prev) = prev_controls {
            cobj["controlsDiff"] =
                serde_json::to_value(diff_controls(prev, &visible_controls)).unwrap_or(Value::Null);
        }
        if let Some(fid) = frame_id_opt {
            cobj["controlsFrameId"] = json!(fid);
        }
        cobj["controls"] = serde_json::to_value(visible_controls).unwrap_or(json!([]));
        controls_payload = Some(cobj);
    }
    let timings_obj = if let Some(cms) = post_controls_ms {
        json!({ "totalMs": total_ms, "controlsMs": cms })
    } else {
        json!({ "totalMs": total_ms })
    };
    let summary = req
        .steps
        .iter()
        .map(|s| s.action.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    let text = if ok {
        results.join(", ")
    } else {
        "No visible change detected after action. Observe the screen before continuing."
            .to_string()
    };
    let meta = json!({
        "outcome": outcome_label,
        "results": results,
        "dhashDistance": dhash_dist,
        "sourceDhashDistance": source_dhash_distance,
        "diff": diff_res,
        "frameId": frame_id_opt,
        "timings": timings_obj,
    });
    let task_id = state.record_task(
        raw_sid,
        "act",
        summary,
        ok,
        kind,
        text.clone(),
        created_at,
        Some(meta),
    );
    let _ = state.latest_frame(raw_sid);
    let mut resp = json!({
        "ok": ok,
        "taskId": task_id,
        "kind": kind,
        "outcome": outcome_label,
        "text": text,
        "sessionId": raw_sid,
        "epochSeq": epoch,
        "results": results,
        "dhashDistance": dhash_dist,
        "sourceDhashDistance": source_dhash_distance,
        "diff": diff_res,
        "timings": timings_obj,
    });
    if let (Some(dst), Some(Value::Object(src))) = (resp.as_object_mut(), controls_payload) {
        for (k, v) in src {
            dst.insert(k, v);
        }
    }
    if let Some(fid) = frame_id_opt {
        resp["frameId"] = json!(fid);
    }
    if let Some(url) = image_url_opt {
        resp["imageDataUrl"] = json!(url);
    }
    let loop_kind_owned = loop_info
        .as_ref()
        .and_then(|v| v.get("kind").and_then(|k| k.as_str()))
        .map(String::from);
    if is_looping {
        if let Some(li) = loop_info {
            resp["loopWarning"] = li;
        }
    }
    let had_type_step = req
        .steps
        .iter()
        .any(|s| s.action == "type" && !s.paste && !s.headless);
    if let Some(rec) = build_recovery_hint(
        outcome_label,
        kind,
        is_looping,
        loop_kind_owned.as_deref(),
        had_type_step,
    ) {
        resp["recovery"] = rec;
    }
    (200, resp)
}

fn http_reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        409 => "Conflict",
        413 => "Payload Too Large",
        431 => "Request Header Fields Too Large",
        503 => "Service Unavailable",
        _ => "Internal Server Error",
    }
}

fn read_line_bounded(
    reader: &mut BufReader<TcpStream>,
    max_bytes: usize,
) -> Result<Option<String>, &'static str> {
    let mut line = String::new();
    let n = reader
        .by_ref()
        .take((max_bytes + 1) as u64)
        .read_line(&mut line)
        .map_err(|_| "io_error")?;
    if n == 0 {
        return Ok(None);
    }
    if line.len() > max_bytes && !line.ends_with('\n') {
        return Err("header_too_large");
    }
    if line.len() > max_bytes {
        return Err("header_too_large");
    }
    Ok(Some(line))
}

fn handle_client(mut stream: TcpStream, state: Arc<DaemonState>) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let cloned = match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    };
    let mut reader = BufReader::new(cloned);
    let req_line = match read_line_bounded(&mut reader, MAX_HEADER_LINE_BYTES) {
        Ok(Some(l)) => l,
        Ok(None) => return,
        Err("header_too_large") => {
            send_json(
                &mut stream,
                431,
                http_reason(431),
                &json!({ "ok": false, "error": "Request line too large." }),
            );
            return;
        }
        Err(_) => return,
    };
    let parts: Vec<&str> = req_line.trim().split_whitespace().collect();
    if parts.len() < 2 {
        send_json(
            &mut stream,
            400,
            "Bad Request",
            &json!({ "ok": false, "error": "Malformed request line." }),
        );
        return;
    }
    let method = parts[0];
    let target = parts[1];

    let mut headers: HashMap<String, String> = HashMap::new();
    let mut content_length: usize = 0;
    let mut header_count: usize = 0;
    loop {
        let line = match read_line_bounded(&mut reader, MAX_HEADER_LINE_BYTES) {
            Ok(Some(l)) => l,
            Ok(None) => break,
            Err("header_too_large") => {
                send_json(
                    &mut stream,
                    431,
                    http_reason(431),
                    &json!({ "ok": false, "error": "Header line too large." }),
                );
                return;
            }
            Err(_) => break,
        };
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if trimmed.is_empty() {
            break;
        }
        header_count += 1;
        if header_count > MAX_HEADER_LINES {
            send_json(
                &mut stream,
                431,
                http_reason(431),
                &json!({ "ok": false, "error": "Too many headers." }),
            );
            return;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_string();
            if key == "content-length" {
                content_length = val.parse().unwrap_or(0);
            }
            headers.insert(key, val);
        }
    }

    if headers.contains_key("origin") {
        send_json(
            &mut stream,
            403,
            "Forbidden",
            &json!({ "ok": false, "error": "Forbidden origin." }),
        );
        return;
    }
    if let Some(host) = headers.get("host") {
        if !valid_host(host, state.port) {
            send_json(
                &mut stream,
                403,
                "Forbidden",
                &json!({ "ok": false, "error": "Forbidden host." }),
            );
            return;
        }
    } else {
        send_json(
            &mut stream,
            403,
            "Forbidden",
            &json!({ "ok": false, "error": "Missing host." }),
        );
        return;
    }
    let expected_auth = format!("Bearer {}", state.token);
    let authorized = headers
        .get("authorization")
        .map(|h| constant_time_eq(h.as_bytes(), expected_auth.as_bytes()))
        .unwrap_or(false);
    if !authorized {
        send_json(
            &mut stream,
            401,
            "Unauthorized",
            &json!({ "ok": false, "error": "Unauthorized" }),
        );
        return;
    }

    if content_length > MAX_BODY_BYTES {
        send_json(
            &mut stream,
            413,
            "Payload Too Large",
            &json!({ "ok": false, "error": "Request body too large." }),
        );
        return;
    }
    let mut body = vec![0u8; content_length];
    if content_length > 0 && reader.read_exact(&mut body).is_err() {
        send_json(
            &mut stream,
            400,
            "Bad Request",
            &json!({ "ok": false, "error": "Incomplete body." }),
        );
        return;
    }

    let (path, query_str) = match target.split_once('?') {
        Some((p, q)) => (p, q),
        None => (target, ""),
    };
    let query = parse_query(query_str);
    let header_session = headers.get("x-opensky-session").cloned();

    match (method, path) {
        ("GET", "/health") => {
            send_json(
                &mut stream,
                200,
                "OK",
                &json!({
                    "ok": true,
                    "backend": "rust-c2",
                    "epochSeq": epoch_seq(),
                    "workingSetMb": process_memory_mb(),
                    "rawInputActive": raw_input_active(),
                }),
            );
        }
        ("GET", "/status") => {
            let want_diag = query.get("diagnostics").map(|v| v == "true").unwrap_or(false);
            let resp = exec_status(&state, want_diag);
            send_json(&mut stream, 200, "OK", &resp);
        }
        ("GET", "/diagnostics") => {
            let st = exec_status(&state, true);
            send_json(
                &mut stream,
                200,
                "OK",
                &json!({ "ok": true, "diagnostics": st["diagnostics"] }),
            );
        }
        ("GET", "/tasks") => {
            let raw_sid = header_session
                .as_deref()
                .or_else(|| query.get("sessionId").map(|s| s.as_str()));
            if let Some(sid) = raw_sid {
                if !valid_session_id(sid) {
                    send_json(
                        &mut stream,
                        400,
                        "Bad Request",
                        &json!({ "ok": false, "error": "Invalid sessionId." }),
                    );
                    return;
                }
            }
            let limit: usize = query
                .get("limit")
                .and_then(|v| v.parse().ok())
                .unwrap_or(20);
            send_json(
                &mut stream,
                200,
                "OK",
                &json!({
                    "ok": true,
                    "tasks": state.list_tasks(raw_sid, limit),
                }),
            );
        }
        ("GET", p) if p.starts_with("/tasks/") => {
            let raw_id = &p["/tasks/".len()..];
            let Ok(task_id) = raw_id.parse::<u64>() else {
                send_json(
                    &mut stream,
                    404,
                    "Not Found",
                    &json!({ "ok": false, "error": "Task not found." }),
                );
                return;
            };
            let raw_sid = header_session
                .as_deref()
                .or_else(|| query.get("sessionId").map(|s| s.as_str()));
            if let Some(sid) = raw_sid {
                if !valid_session_id(sid) {
                    send_json(
                        &mut stream,
                        400,
                        "Bad Request",
                        &json!({ "ok": false, "error": "Invalid sessionId." }),
                    );
                    return;
                }
            }
            match state.get_task(task_id, raw_sid) {
                Some(task) => send_json(&mut stream, 200, "OK", &json!({ "ok": true, "task": task })),
                None => send_json(
                    &mut stream,
                    404,
                    "Not Found",
                    &json!({ "ok": false, "error": "Task not found." }),
                ),
            }
        }
        ("GET", "/observe") => {
            let raw_sid = header_session
                .as_deref()
                .or_else(|| query.get("sessionId").map(|s| s.as_str()))
                .unwrap_or("default");
            let region = match parse_region(&query) {
                Ok(r) => r,
                Err(e) => {
                    send_json(
                        &mut stream,
                        400,
                        "Bad Request",
                        &json!({ "ok": false, "error": e }),
                    );
                    return;
                }
            };
            let controls_mode = query
                .get("controlsMode")
                .map(|s| if s == "skeleton" { "skeleton" } else { "interactive" })
                .unwrap_or("interactive");
            let params = ObserveParams {
                include_image: query.get("image").map(|v| v != "false").unwrap_or(true),
                include_controls: query.get("controls").map(|v| v == "true").unwrap_or(false),
                include_windows: query.get("windows").map(|v| v == "true").unwrap_or(false),
                include_ocr: query.get("ocr").map(|v| v == "true").unwrap_or(false),
                annotate: query.get("annotate").map(|v| v == "true").unwrap_or(false),
                diff_controls_flag: query.get("diffControls").map(|v| v == "true").unwrap_or(false),
                compact_controls: query.get("compactControls").map(|v| v == "true").unwrap_or(false),
                controls_mode,
                control_query: query
                    .get("controlQuery")
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
                display_id: query.get("displayId").and_then(|s| s.parse().ok()),
                region,
            };
            let (status, resp) = exec_observe(&state, raw_sid, &params);
            send_json(&mut stream, status, http_reason(status), &resp);
        }
        ("POST", "/wait_for") => {
            let req: WaitForRequest = match serde_json::from_slice(&body) {
                Ok(r) => r,
                Err(_) => {
                    send_json(
                        &mut stream,
                        400,
                        "Bad Request",
                        &json!({ "ok": false, "error": "Invalid JSON body." }),
                    );
                    return;
                }
            };
            let raw_sid = header_session
                .as_deref()
                .or(req.session_id.as_deref())
                .unwrap_or("default");
            let (status, resp) = exec_wait_for(&state, raw_sid, &req);
            send_json(&mut stream, status, http_reason(status), &resp);
        }
        ("GET", "/shortcuts") => {
            let app = query.get("app").map(|s| s.as_str()).unwrap_or("");
            let q = query.get("query").map(|s| s.as_str()).unwrap_or("");
            let shortcuts = shortcuts_native::list_shortcuts_for_app(app);
            let matched = if q.is_empty() {
                None
            } else {
                shortcuts_native::resolve_shortcut_for_app(q, app)
            };
            send_json(
                &mut stream,
                200,
                "OK",
                &json!({
                    "ok": true,
                    "app": app,
                    "matched": matched,
                    "shortcuts": shortcuts,
                }),
            );
        }
        ("GET", "/playbooks") => {
            let Some(pb_path) = playbooks_native::playbooks_file_path() else {
                send_json(
                    &mut stream,
                    500,
                    "Internal Server Error",
                    &json!({ "ok": false, "error": "APPDATA is not set." }),
                );
                return;
            };
            let app = query.get("app").map(|s| s.as_str());
            let q = query.get("query").map(|s| s.as_str());
            let (status, resp) = exec_playbooks_get_at(&pb_path, app, q);
            send_json(&mut stream, status, http_reason(status), &resp);
        }
        ("POST", "/playbooks") => {
            let Some(pb_path) = playbooks_native::playbooks_file_path() else {
                send_json(
                    &mut stream,
                    500,
                    "Internal Server Error",
                    &json!({ "ok": false, "error": "APPDATA is not set." }),
                );
                return;
            };
            let val: Value = match serde_json::from_slice(&body) {
                Ok(v) => v,
                Err(_) => {
                    send_json(
                        &mut stream,
                        400,
                        "Bad Request",
                        &json!({ "ok": false, "error": "Invalid JSON body." }),
                    );
                    return;
                }
            };
            let (status, resp) = exec_playbooks_post_at(&pb_path, &val);
            send_json(&mut stream, status, http_reason(status), &resp);
        }
        ("GET", "/notes") => {
            let app_filter = query.get("app").map(|s| s.as_str());
            let (status, resp) = exec_notes("list", app_filter, None, None);
            send_json(&mut stream, status, http_reason(status), &resp);
        }
        ("POST", "/notes") => {
            let val: Value = match serde_json::from_slice(&body) {
                Ok(v) => v,
                Err(_) => {
                    send_json(
                        &mut stream,
                        400,
                        "Bad Request",
                        &json!({ "ok": false, "error": "Invalid JSON body." }),
                    );
                    return;
                }
            };
            let action = val.get("action").and_then(|v| v.as_str()).unwrap_or("list");
            let app = val.get("app").and_then(|v| v.as_str());
            let note = val.get("note").and_then(|v| v.as_str());
            let index = val.get("index").and_then(|v| v.as_u64()).map(|n| n as usize);
            let (status, resp) = exec_notes(action, app, note, index);
            send_json(&mut stream, status, http_reason(status), &resp);
        }
        ("POST", "/stop") => {
            let val: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
            let req_sid = header_session
                .as_deref()
                .or_else(|| val.get("sessionId").and_then(|v| v.as_str()));
            let scope = val
                .get("scope")
                .and_then(|v| v.as_str())
                .unwrap_or("all");
            let resp = exec_stop_scoped(&state, req_sid, scope);
            send_json(&mut stream, 200, "OK", &resp);
        }
        ("POST", "/act") => {
            let req: ActRequest = match serde_json::from_slice(&body) {
                Ok(r) => r,
                Err(_) => {
                    send_json(
                        &mut stream,
                        400,
                        "Bad Request",
                        &json!({ "ok": false, "error": "Invalid JSON body." }),
                    );
                    return;
                }
            };
            let raw_sid = header_session
                .as_deref()
                .or(req.session_id.as_deref())
                .unwrap_or("default");
            let (status, resp) = exec_act(&state, raw_sid, &req);
            send_json(&mut stream, status, http_reason(status), &resp);
        }
        _ => {
            send_json(
                &mut stream,
                404,
                "Not Found",
                &json!({ "ok": false, "error": "Not found" }),
            );
        }
    }
}

fn daemon_info_path() -> Option<PathBuf> {
    let app_data = std::env::var_os("APPDATA")?;
    Some(PathBuf::from(app_data).join("Opensky").join("native-daemon.json"))
}

struct DaemonFileGuard(Option<PathBuf>);

impl Drop for DaemonFileGuard {
    fn drop(&mut self) {
        if let Some(ref p) = self.0 {
            let _ = fs::remove_file(p);
        }
    }
}

fn write_daemon_info(path: &PathBuf, port: u16, token: &str) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let info = json!({
        "port": port,
        "token": token,
        "pid": std::process::id(),
        "version": env!("CARGO_PKG_VERSION"),
        "backend": "rust-c2",
    });
    let _ = fs::write(path, serde_json::to_string(&info).unwrap_or_default());
}

fn serve_loop(listener: TcpListener, state: Arc<DaemonState>, stop: Arc<AtomicBool>) {
    use std::sync::atomic::AtomicUsize;
    let _ = listener.set_nonblocking(true);
    let active_conns = Arc::new(AtomicUsize::new(0));
    struct ConnGuard(Arc<AtomicUsize>);
    impl Drop for ConnGuard {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::AcqRel);
        }
    }
    while !stop.load(Ordering::Acquire) {
        match listener.accept() {
            Ok((mut stream, _)) => {
                let _ = stream.set_nonblocking(false);
                if active_conns.load(Ordering::Acquire) >= MAX_CONCURRENT_CONNS {
                    send_json(
                        &mut stream,
                        503,
                        http_reason(503),
                        &json!({ "ok": false, "error": "Server busy." }),
                    );
                    continue;
                }
                active_conns.fetch_add(1, Ordering::AcqRel);
                let guard = ConnGuard(Arc::clone(&active_conns));
                let st = Arc::clone(&state);
                thread::spawn(move || {
                    let _g = guard;
                    handle_client(stream, st);
                });
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(30));
            }
            Err(_) => {
                if stop.load(Ordering::Acquire) {
                    break;
                }
                thread::sleep(Duration::from_millis(30));
            }
        }
    }
}

pub struct EmbeddedDaemon {
    port: u16,
    stop: Arc<AtomicBool>,
    handle: Option<thread::JoinHandle<()>>,
}

impl EmbeddedDaemon {
    #[allow(dead_code)]
    pub fn port(&self) -> u16 {
        self.port
    }

    #[allow(dead_code)]
    pub fn is_running(&self) -> bool {
        !self.stop.load(Ordering::Acquire)
            && self.handle.as_ref().map(|h| !h.is_finished()).unwrap_or(false)
    }

    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = TcpStream::connect_timeout(
            &std::net::SocketAddr::from(([127, 0, 0, 1], self.port)),
            Duration::from_millis(50),
        );
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

impl Drop for EmbeddedDaemon {
    fn drop(&mut self) {
        self.stop();
    }
}

pub fn start_embedded_daemon_at(info_path: Option<PathBuf>) -> Result<EmbeddedDaemon, String> {
    let _ = start_raw_input_monitor();
    let token = generate_token_hex()?;
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("Failed to bind daemon socket: {}", e))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read local addr: {}", e))?
        .port();
    let state = Arc::new(DaemonState::new(token.clone(), port));
    if let Some(ref path) = info_path {
        write_daemon_info(path, port, &token);
    }
    let stop = Arc::new(AtomicBool::new(false));
    let stop_bg = Arc::clone(&stop);
    let handle = thread::Builder::new()
        .name("opensky-c2-daemon".to_string())
        .spawn(move || {
            let _guard = DaemonFileGuard(info_path);
            serve_loop(listener, state, stop_bg);
        })
        .map_err(|e| format!("Failed to spawn embedded daemon: {}", e))?;
    Ok(EmbeddedDaemon {
        port,
        stop,
        handle: Some(handle),
    })
}

pub fn start_embedded_daemon() -> Result<EmbeddedDaemon, String> {
    start_embedded_daemon_at(daemon_info_path())
}

pub fn run_daemon() -> Result<(), String> {
    let _ = start_raw_input_monitor();
    let token = generate_token_hex()?;
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("Failed to bind daemon socket: {}", e))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read local addr: {}", e))?
        .port();
    let state = Arc::new(DaemonState::new(token.clone(), port));
    let info_path = daemon_info_path();
    if let Some(ref path) = info_path {
        write_daemon_info(path, port, &token);
    }
    let _guard = DaemonFileGuard(info_path);
    println!(
        "{}",
        json!({ "ready": true, "port": port, "backend": "rust-c2" })
    );
    let _ = std::io::stdout().flush();
    let stop = Arc::new(AtomicBool::new(false));
    serve_loop(listener, state, stop);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn send_http(
        port: u16,
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        body: &str,
    ) -> (u16, Value) {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect");
        let mut req = format!(
            "{} {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n",
            method, path, port
        );
        for (k, v) in headers {
            req.push_str(&format!("{}: {}\r\n", k, v));
        }
        if !body.is_empty() {
            req.push_str(&format!(
                "Content-Type: application/json\r\nContent-Length: {}\r\n",
                body.len()
            ));
        }
        req.push_str("\r\n");
        req.push_str(body);
        stream.write_all(req.as_bytes()).expect("write");
        let mut raw = String::new();
        stream.read_to_string(&mut raw).expect("read");
        let (head, json_body) = raw.split_once("\r\n\r\n").expect("http split");
        let status: u16 = head
            .lines()
            .next()
            .unwrap_or("")
            .split_whitespace()
            .nth(1)
            .unwrap_or("0")
            .parse()
            .unwrap_or(0);
        let parsed: Value = serde_json::from_str(json_body).unwrap_or(Value::Null);
        (status, parsed)
    }

    #[test]
    fn daemon_enforces_auth_origin_sessions_dry_run_and_consent() {
        let _epoch_guard = crate::input_native::epoch_test_lock();
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        let token = generate_token_hex().expect("token");
        let state = Arc::new(DaemonState::new(token.clone(), port));
        let st_bg = Arc::clone(&state);
        thread::spawn(move || {
            for incoming in listener.incoming().take(12) {
                if let Ok(stream) = incoming {
                    handle_client(stream, Arc::clone(&st_bg));
                }
            }
        });
        let auth = format!("Bearer {}", token);

        // 401 without bearer token
        let (s1, _) = send_http(port, "GET", "/health", &[], "");
        assert_eq!(s1, 401);

        // 403 with Origin header
        let (s2, _) = send_http(
            port,
            "GET",
            "/health",
            &[("Authorization", &auth), ("Origin", "https://evil.example")],
            "",
        );
        assert_eq!(s2, 403);

        // 200 /status?diagnostics=true
        let (s3, b3) = send_http(
            port,
            "GET",
            "/status?diagnostics=true",
            &[("Authorization", &auth)],
            "",
        );
        assert_eq!(s3, 200);
        assert_eq!(b3["backend"], "rust-c2");
        assert!(b3["diagnostics"]["displays"].is_array());

        // 200 two-session /observe (image=false keeps test headless-safe)
        let (s4, b4) = send_http(
            port,
            "GET",
            "/observe?image=false",
            &[("Authorization", &auth), ("X-Opensky-Session", "alpha")],
            "",
        );
        assert_eq!(s4, 200);
        assert_eq!(b4["sessionId"], "alpha");

        let (s5, b5) = send_http(
            port,
            "GET",
            "/observe?image=false",
            &[("Authorization", &auth), ("X-Opensky-Session", "beta")],
            "",
        );
        assert_eq!(s5, 200);
        assert_eq!(b5["sessionId"], "beta");

        // 200 /act dryRun even with effect=delete and text chord
        let (s6, b6) = send_http(
            port,
            "POST",
            "/act",
            &[("Authorization", &auth), ("X-Opensky-Session", "alpha")],
            r#"{"dryRun":true,"steps":[{"action":"click","x":100,"y":100,"effect":"delete"},{"action":"press","text":"ctrl+shift+s","effect":"none"}]}"#,
        );
        assert_eq!(s6, 200);
        assert_eq!(b6["dryRun"], true);
        assert_eq!(b6["steps"][0]["needsApproval"], true);
        assert_eq!(b6["steps"][1]["keys"], json!(["ctrl", "shift", "s"]));

        // 400 upfront batch validation rejects unsupported key before step 0
        let (s6b, _) = send_http(
            port,
            "POST",
            "/act",
            &[("Authorization", &auth), ("X-Opensky-Session", "alpha")],
            r#"{"dryRun":true,"steps":[{"action":"wait","ms":10,"effect":"none"},{"action":"press","text":"bogus_key_xyz","effect":"none"}]}"#,
        );
        assert_eq!(s6b, 400);

        // 403 /act fail-closed on effect != none when !dryRun
        let (s7, b7) = send_http(
            port,
            "POST",
            "/act",
            &[("Authorization", &auth), ("X-Opensky-Session", "alpha")],
            r#"{"steps":[{"action":"click","x":100,"y":100,"effect":"delete"}]}"#,
        );
        assert_eq!(s7, 403);
        assert_eq!(b7["kind"], "approval_required");

        // 200 wait-only /act records session-scoped task without invalidating beta
        let (s7b, b7b) = send_http(
            port,
            "POST",
            "/act",
            &[("Authorization", &auth), ("X-Opensky-Session", "alpha")],
            r#"{"steps":[{"action":"wait","ms":10,"effect":"none"}]}"#,
        );
        assert_eq!(s7b, 200);
        assert_eq!(b7b["ok"], true);
        assert_eq!(b7b["outcome"], "confirmed");
        let tid = b7b["taskId"].as_u64().unwrap();

        // /tasks/:id visible to alpha, 404 to beta
        let (s7c, b7c) = send_http(
            port,
            "GET",
            &format!("/tasks/{tid}"),
            &[("Authorization", &auth), ("X-Opensky-Session", "alpha")],
            "",
        );
        assert_eq!(s7c, 200);
        assert_eq!(b7c["task"]["outcome"], "confirmed");
        let (s7d, _) = send_http(
            port,
            "GET",
            &format!("/tasks/{tid}"),
            &[("Authorization", &auth), ("X-Opensky-Session", "beta")],
            "",
        );
        assert_eq!(s7d, 404);

        // 200 /stop bumps epoch
        let (s8, b8) = send_http(port, "POST", "/stop", &[("Authorization", &auth)], "{}");
        assert_eq!(s8, 200);
        assert_eq!(b8["stopped"], true);
    }

    #[test]
    fn daemon_frame_ring_enforces_global_cap_without_bgra() {
        let state = DaemonState::new("tok".to_string(), 12345);
        for sid_idx in 0..12 {
            let sid = format!("s{sid_idx}");
            for frame_idx in 0..MAX_FRAMES_PER_SESSION {
                state.push_frame(
                    &sid,
                    (sid_idx * 100 + frame_idx + 1) as u64,
                    1,
                    0,
                    0xdead_beef,
                    [0u64; TILE_COUNT],
                    1440,
                    960,
                    None,
                );
            }
        }
        let map = state.sessions.lock().unwrap();
        let total: usize = map.values().map(|s| s.frames.len()).sum();
        assert!(total <= MAX_TOTAL_FRAMES);
        assert_eq!(total, MAX_TOTAL_FRAMES);
        drop(map);
        assert!(state.get_frame("s11", 1108).is_some());
    }

    #[test]
    fn classifies_act_outcome_and_strips_task_image_meta() {
        assert_eq!(classify_act_outcome(false, None), (true, "done", "confirmed"));
        assert_eq!(classify_act_outcome(true, Some(true)), (true, "done", "confirmed"));
        assert_eq!(classify_act_outcome(true, Some(false)), (false, "notice", "unverified"));
        assert_eq!(classify_act_outcome(true, None), (false, "notice", "unverified"));

        let state = DaemonState::new("tok".to_string(), 12345);
        let id = state.record_task(
            "sess-x",
            "act",
            "click".to_string(),
            false,
            "notice",
            "no change".to_string(),
            1000,
            Some(json!({ "outcome": "unverified", "imageDataUrl": "data:image/jpeg;base64,HUGE" })),
        );
        let task = state.get_task(id, Some("sess-x")).unwrap();
        assert_eq!(task["outcome"], "unverified");
        assert!(task.get("imageDataUrl").is_none());
        assert!(state.get_task(id, Some("sess-y")).is_none());
    }

    #[test]
    fn loop_tracker_and_mid_batch_window_guard_work() {
        let mut lt = LoopTracker::default();
        assert_eq!(lt.record("s1", "a".into(), "App", true)["looping"], false);
        assert_eq!(lt.record("s1", "a".into(), "App", true)["looping"], false);
        let rep = lt.record("s1", "a".into(), "App", true);
        assert_eq!(rep["looping"], true);
        assert_eq!(rep["period"], 1);

        lt.clear_all();
        lt.record("s1", "x".into(), "App", true);
        lt.record("s1", "y".into(), "App", true);
        lt.record("s1", "x".into(), "App", true);
        let cyc2 = lt.record("s1", "y".into(), "App", true);
        assert_eq!(cyc2["looping"], true);
        assert_eq!(cyc2["period"], 2);

        lt.clear_all();
        for s in ["p", "q", "r", "p", "q"] {
            assert_eq!(lt.record("s2", s.into(), "App", true)["looping"], false);
        }
        let cyc3 = lt.record("s2", "r".into(), "App", true);
        assert_eq!(cyc3["looping"], true);
        assert_eq!(cyc3["period"], 3);

        lt.clear_all();
        lt.record("s3", "m1".into(), "App", false);
        lt.record("s3", "m2".into(), "App", false);
        let stag = lt.record("s3", "m3".into(), "App", false);
        assert_eq!(stag["looping"], true);
        assert_eq!(stag["kind"], "stagnation");

        assert!(should_abort_mid_batch_window_change("click", "type", 10, 20));
        assert!(!should_abort_mid_batch_window_change("hotkey", "type", 10, 20));
        assert!(!should_abort_mid_batch_window_change("click", "wait", 10, 20));
        assert!(!should_abort_mid_batch_window_change("click", "type", 10, 10));
    }

    #[test]
    fn embedded_daemon_lifecycle_and_wait_for_endpoint() {
        let _epoch_guard = crate::input_native::epoch_test_lock();
        let dir = std::env::temp_dir().join(format!("opendive-emb-{}", std::process::id()));
        let info_path = dir.join("native-daemon.json");
        let mut daemon = start_embedded_daemon_at(Some(info_path.clone())).expect("start embedded");
        assert!(daemon.is_running());
        assert!(info_path.exists());
        let raw = fs::read_to_string(&info_path).expect("read info");
        let parsed: Value = serde_json::from_str(&raw).expect("parse info");
        let port = parsed["port"].as_u64().unwrap() as u16;
        let token = parsed["token"].as_str().unwrap().to_string();
        let auth = format!("Bearer {token}");
        assert_eq!(port, daemon.port());

        // /health responds on embedded daemon
        let (sh, bh) = send_http(port, "GET", "/health", &[("Authorization", &auth)], "");
        assert_eq!(sh, 200);
        assert_eq!(bh["backend"], "rust-c2");

        // /wait_for rejects empty predicate
        let (se, _) = send_http(
            port,
            "POST",
            "/wait_for",
            &[("Authorization", &auth)],
            r#"{"waitFor":{},"includeImage":false}"#,
        );
        assert_eq!(se, 400);

        // /wait_for times out cleanly when activeApp does not match
        let (st, bt) = send_http(
            port,
            "POST",
            "/wait_for",
            &[("Authorization", &auth), ("X-Opensky-Session", "wf-test")],
            r#"{"waitFor":{"activeApp":"__never_exists_xyz__","timeoutMs":120,"pollMs":50},"includeImage":false}"#,
        );
        assert_eq!(st, 200);
        assert_eq!(bt["waitFor"]["matched"], false);
        assert_eq!(bt["waitFor"]["reason"], "timeout");
        assert!(bt["waitFor"]["attempts"].as_u64().unwrap() >= 1);

        // /wait_for accepts controlQuery as sole predicate and times out cleanly
        let (stq, btq) = send_http(
            port,
            "POST",
            "/wait_for",
            &[("Authorization", &auth), ("X-Opensky-Session", "wf-q")],
            r#"{"waitFor":{"controlQuery":"role:btn __never_exists_xyz__","timeoutMs":120,"pollMs":50},"includeImage":false}"#,
        );
        assert_eq!(stq, 200);
        assert_eq!(btq["waitFor"]["matched"], false);
        assert_eq!(btq["waitFor"]["reason"], "timeout");

        // /wait_for rejects unknown sourceFrameId with 409
        let (sc, _) = send_http(
            port,
            "POST",
            "/wait_for",
            &[("Authorization", &auth), ("X-Opensky-Session", "wf-test")],
            r#"{"waitFor":{"visualChange":true,"sourceFrameId":999999,"timeoutMs":120,"pollMs":50},"includeImage":false}"#,
        );
        assert_eq!(sc, 409);

        // /shortcuts endpoint serves bilingual UFO2 adapters
        let (ss, bs) = send_http(
            port,
            "GET",
            "/shortcuts?app=vscode&query=command%20palette",
            &[("Authorization", &auth)],
            "",
        );
        assert_eq!(ss, 200);
        assert_eq!(bs["matched"]["text"], "primary+shift+p");

        // Adversarial validation: oversized type and focus_window dryRun
        let big_text = "a".repeat(5001);
        let (st_big, _) = send_http(
            port,
            "POST",
            "/act",
            &[("Authorization", &auth)],
            &serde_json::to_string(&json!({"dryRun": true, "steps": [{"action": "type", "text": big_text, "effect": "none"}]})).unwrap(),
        );
        assert_eq!(st_big, 400);
        let (sf_dry, bf_dry) = send_http(
            port,
            "POST",
            "/act",
            &[("Authorization", &auth)],
            r#"{"dryRun":true,"steps":[{"action":"focus_window","text":"__missing_window_xyz__","effect":"none"}]}"#,
        );
        assert_eq!(sf_dry, 200);
        assert_eq!(bf_dry["steps"][0]["matchedWindowsCount"], 0);
        let (sf_empty, _) = send_http(
            port,
            "POST",
            "/act",
            &[("Authorization", &auth)],
            r#"{"dryRun":true,"steps":[{"action":"focus_window","text":"   ","effect":"none"}]}"#,
        );
        assert_eq!(sf_empty, 400);

        // dryRun preserves paste flag for CJK fast clipboard paste
        let (sp, bp) = send_http(
            port,
            "POST",
            "/act",
            &[("Authorization", &auth)],
            r#"{"dryRun":true,"steps":[{"action":"type","text":"你好","paste":true,"effect":"none"}]}"#,
        );
        assert_eq!(sp, 200);
        assert_eq!(bp["steps"][0]["paste"], true);

        // Local cost classifier blocks dangerous chords even when effect="none"
        let (sc_dry, bc_dry) = send_http(
            port,
            "POST",
            "/act",
            &[("Authorization", &auth)],
            r#"{"dryRun":true,"steps":[{"action":"press","text":"ctrl+enter","effect":"none"}]}"#,
        );
        assert_eq!(sc_dry, 200);
        assert_eq!(bc_dry["steps"][0]["needsApproval"], true);
        assert_eq!(bc_dry["steps"][0]["approvalKind"], "send");

        let (sc_live, bc_live) = send_http(
            port,
            "POST",
            "/act",
            &[("Authorization", &auth)],
            r#"{"dryRun":false,"steps":[{"action":"press","text":"ctrl+enter","effect":"none"}]}"#,
        );
        assert_eq!(sc_live, 403);
        assert_eq!(bc_live["kind"], "approval_required");
        assert_eq!(bc_live["approvalKind"], "send");

        // focus_window("PowerShell") followed by multiline type/enter must fail closed
        let (sf_dry, bf_dry) = send_http(
            port,
            "POST",
            "/act",
            &[("Authorization", &auth)],
            r#"{"dryRun":true,"steps":[{"action":"focus_window","text":"PowerShell","effect":"none"},{"action":"type","text":"whoami\n","effect":"none"}]}"#,
        );
        assert_eq!(sf_dry, 200);
        assert_eq!(bf_dry["steps"][1]["needsApproval"], true);
        assert_eq!(bf_dry["steps"][1]["approvalKind"], "run");

        let (sf_live, bf_live) = send_http(
            port,
            "POST",
            "/act",
            &[("Authorization", &auth)],
            r#"{"dryRun":false,"steps":[{"action":"focus_window","text":"PowerShell","effect":"none"},{"action":"type","text":"whoami\n","effect":"none"}]}"#,
        );
        assert_eq!(sf_live, 403);
        assert_eq!(bf_live["kind"], "approval_required");
        assert_eq!(bf_live["approvalKind"], "run");

        // Post-action UIA snapshot + compact + diff directly on POST /act
        let (sa_ctrl, ba_ctrl) = send_http(
            port,
            "POST",
            "/act",
            &[("Authorization", &auth), ("X-Opensky-Session", "act-ctrl")],
            r#"{"steps":[{"action":"wait","ms":10,"effect":"none"}],"includeControls":true,"compactControls":true,"diffControls":true}"#,
        );
        assert_eq!(sa_ctrl, 200);
        assert!(ba_ctrl["controls"].is_array());
        assert!(ba_ctrl["controlsCompact"].is_string());
        assert!(ba_ctrl["controlsLeaseId"].as_u64().unwrap_or(0) >= 1);
        assert!(ba_ctrl["timings"]["controlsMs"].is_number());

        // Recovery hint unit matrix
        assert!(build_recovery_hint("confirmed", "done", false, None, false).is_none());
        assert_eq!(build_recovery_hint("", "uipi_blocked", false, None, false).unwrap()["strategy"], "elevate_or_handoff");
        assert_eq!(build_recovery_hint("visual_drift", "paused", false, None, false).unwrap()["strategy"], "reobserve_fresh");
        assert_eq!(build_recovery_hint("window_changed", "paused", false, None, false).unwrap()["strategy"], "refocus_or_reobserve");
        assert_eq!(build_recovery_hint("confirmed", "done", true, Some("cycle"), false).unwrap()["strategy"], "break_loop");
        assert_eq!(build_recovery_hint("unverified", "notice", false, None, true).unwrap()["strategy"], "retry_type_with_paste");
        assert_eq!(build_recovery_hint("unverified", "notice", false, None, false).unwrap()["strategy"], "verify_or_fallback_uia");
        assert_eq!(build_recovery_hint("", "stopped", false, None, false).unwrap()["strategy"], "wait_for_user");

        // Shared playbooks endpoint helpers (isolated temp path, zero env race)
        let pb_file = dir.join("playbooks.json");
        let (pbs, pbb) = exec_playbooks_post_at(
            &pb_file,
            &json!({
                "action": "save",
                "app": "Code.exe",
                "title": "Open symbol",
                "tags": ["symbol"],
                "steps": [
                    { "action": "press", "text": "primary+p", "effect": "none" },
                    { "action": "type", "text": "{{name}}", "effect": "none" }
                ]
            }),
        );
        assert_eq!(pbs, 200);
        let pb_id = pbb["playbook"]["id"].as_str().unwrap().to_string();
        let (pgl, pgb) = exec_playbooks_get_at(&pb_file, Some("vscode"), Some("symbol"));
        assert_eq!(pgl, 200);
        assert_eq!(pgb["playbooks"].as_array().unwrap().len(), 1);
        assert_eq!(pgb["stats"]["total"], 1);
        let (pro, prb) = exec_playbooks_post_at(
            &pb_file,
            &json!({ "action": "recordOutcome", "id": pb_id, "ok": true }),
        );
        assert_eq!(pro, 200);
        assert_eq!(prb["playbook"]["successCount"], 1);
        let (p404, _) = exec_playbooks_post_at(
            &pb_file,
            &json!({ "action": "recordOutcome", "id": "missing", "ok": true }),
        );
        assert_eq!(p404, 404);
        let (pbind, pbind_b) = exec_playbooks_post_at(
            &pb_file,
            &json!({ "action": "bind", "id": pb_id, "params": { "name": "foo" } }),
        );
        assert_eq!(pbind, 200);
        assert_eq!(pbind_b["bound"]["steps"][1]["text"], "foo");
        let (pbad, _) = exec_playbooks_post_at(&pb_file, &json!({ "action": "bogus" }));
        assert_eq!(pbad, 400);
        let (prm, prmb) =
            exec_playbooks_post_at(&pb_file, &json!({ "action": "remove", "id": pb_id }));
        assert_eq!(prm, 200);
        assert_eq!(prmb["removed"], true);

        // HTTP header DoS caps: oversized header line and too many headers -> 431
        let big_hdr = "X-Pad: ".to_string() + &"a".repeat(MAX_HEADER_LINE_BYTES + 64);
        let mut s_big = TcpStream::connect(("127.0.0.1", port)).expect("connect big hdr");
        let _ = write!(s_big, "GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{big_hdr}\r\n\r\n");
        let mut r_big = String::new();
        let _ = s_big.read_to_string(&mut r_big);
        assert!(r_big.starts_with("HTTP/1.1 431 "), "expected 431 got: {r_big}");

        let mut many_hdrs = String::new();
        for i in 0..(MAX_HEADER_LINES + 5) {
            many_hdrs.push_str(&format!("X-H-{i}: v\r\n"));
        }
        let mut s_many = TcpStream::connect(("127.0.0.1", port)).expect("connect many hdrs");
        let _ = write!(s_many, "GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{many_hdrs}\r\n");
        let mut r_many = String::new();
        let _ = s_many.read_to_string(&mut r_many);
        assert!(r_many.starts_with("HTTP/1.1 431 "), "expected 431 got: {r_many}");

        // Scoped /stop clears only requested session
        let (sa_s, _) = send_http(
            port,
            "GET",
            "/observe?image=false",
            &[("Authorization", &auth), ("X-Opensky-Session", "keep-me")],
            "",
        );
        assert_eq!(sa_s, 200);
        let (ss_s, bs_s) = send_http(
            port,
            "POST",
            "/stop",
            &[("Authorization", &auth), ("X-Opensky-Session", "drop-me")],
            r#"{"scope":"session"}"#,
        );
        assert_eq!(ss_s, 200);
        assert_eq!(bs_s["scope"], "session");
        assert_eq!(bs_s["sessionId"], "drop-me");

        daemon.stop();
        assert!(!daemon.is_running());
        assert!(!info_path.exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
