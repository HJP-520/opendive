use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

use crate::capture_native::{
    analyze_diff_u32, capture_screen, compute_dhash, hamming_distance, NormRegion,
};
use crate::input_native::{
    bump_epoch, check_uipi_allowed, click_normalized, epoch_seq, move_normalized, press_chord,
    random_bytes, raw_input_active, release_all, scroll, start_raw_input_monitor, type_text,
    user_input_seq, user_move_seq,
};
use crate::uia_native::{
    active_lease_session_count, clear_all_leases, front_app, headless_click, headless_set_value,
    invalidate_session_leases, list_visible_windows, process_memory_mb, resolve_lease,
    snapshot_controls_for_session, HeadlessOutcome,
};

const MAX_BODY_BYTES: usize = 64 * 1024;
const MAX_SESSIONS: usize = 16;
const MAX_FRAMES_PER_SESSION: usize = 8;
const MAX_TOTAL_FRAMES: usize = 64;
const FRAME_TTL: Duration = Duration::from_secs(15);

#[allow(dead_code)]
#[derive(Clone)]
struct RingFrame {
    frame_id: u64,
    captured_at: Instant,
    captured_at_ms: u64,
    epoch: u64,
    dhash: u64,
    width: u32,
    height: u32,
    region: Option<NormRegion>,
}

struct SessionState {
    last_used: Instant,
    frames: VecDeque<RingFrame>,
}

struct DaemonState {
    token: String,
    port: u16,
    sessions: Mutex<HashMap<String, SessionState>>,
    exec_lock: Mutex<()>,
}

impl DaemonState {
    fn new(token: String, port: u16) -> Self {
        Self {
            token,
            port,
            sessions: Mutex::new(HashMap::new()),
            exec_lock: Mutex::new(()),
        }
    }

    fn push_frame(
        &self,
        session_id: &str,
        frame_id: u64,
        epoch: u64,
        dhash: u64,
        width: u32,
        height: u32,
        region: Option<NormRegion>,
    ) -> u64 {
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        if let Ok(mut map) = self.sessions.lock() {
            // Prune expired frames first to keep metadata memory bounded.
            for s in map.values_mut() {
                s.frames.retain(|f| f.captured_at.elapsed() <= FRAME_TTL);
            }
            let entry = map.entry(session_id.to_string()).or_insert_with(|| SessionState {
                last_used: Instant::now(),
                frames: VecDeque::new(),
            });
            entry.last_used = Instant::now();
            entry.frames.push_back(RingFrame {
                frame_id,
                captured_at: Instant::now(),
                captured_at_ms: now_ms,
                epoch,
                dhash,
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
            // Global frame cap across all sessions.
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

    fn clear_all(&self) {
        if let Ok(mut map) = self.sessions.lock() {
            for s in map.values_mut() {
                s.frames.clear();
            }
        }
        clear_all_leases();
    }

    fn session_ids(&self) -> Vec<String> {
        self.sessions
            .lock()
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default()
    }
}

static FRAME_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn next_frame_id() -> u64 {
    FRAME_COUNTER.fetch_add(1, std::sync::atomic::Ordering::AcqRel)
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

fn valid_session_id(raw: &str) -> bool {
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
            out.insert(key.to_string(), val.to_string());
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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActRequest {
    steps: Vec<ActStep>,
    #[serde(default)]
    dry_run: bool,
    source_frame_id: Option<u64>,
    session_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActStep {
    action: String,
    #[serde(default = "default_effect")]
    effect: String,
    x: Option<f64>,
    y: Option<f64>,
    dx: Option<i32>,
    dy: Option<i32>,
    text: Option<String>,
    keys: Option<Vec<String>>,
    button: Option<String>,
    count: Option<u32>,
    control_id: Option<String>,
    #[serde(default)]
    headless: bool,
}

fn default_effect() -> String {
    "none".to_string()
}

fn handle_client(mut stream: TcpStream, state: Arc<DaemonState>) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let cloned = match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    };
    let mut reader = BufReader::new(cloned);
    let mut req_line = String::new();
    if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
        return;
    }
    let parts: Vec<&str> = req_line.trim().split_whitespace().collect();
    if parts.len() < 2 {
        send_json(&mut stream, 400, "Bad Request", &json!({ "ok": false, "error": "Malformed request line." }));
        return;
    }
    let method = parts[0];
    let target = parts[1];

    let mut headers: HashMap<String, String> = HashMap::new();
    let mut content_length: usize = 0;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if trimmed.is_empty() {
            break;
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
        send_json(&mut stream, 403, "Forbidden", &json!({ "ok": false, "error": "Forbidden origin." }));
        return;
    }
    if let Some(host) = headers.get("host") {
        if !valid_host(host, state.port) {
            send_json(&mut stream, 403, "Forbidden", &json!({ "ok": false, "error": "Forbidden host." }));
            return;
        }
    } else {
        send_json(&mut stream, 403, "Forbidden", &json!({ "ok": false, "error": "Missing host." }));
        return;
    }
    let expected_auth = format!("Bearer {}", state.token);
    let authorized = headers
        .get("authorization")
        .map(|h| constant_time_eq(h.as_bytes(), expected_auth.as_bytes()))
        .unwrap_or(false);
    if !authorized {
        send_json(&mut stream, 401, "Unauthorized", &json!({ "ok": false, "error": "Unauthorized" }));
        return;
    }

    if content_length > MAX_BODY_BYTES {
        send_json(&mut stream, 413, "Payload Too Large", &json!({ "ok": false, "error": "Request body too large." }));
        return;
    }
    let mut body = vec![0u8; content_length];
    if content_length > 0 && reader.read_exact(&mut body).is_err() {
        send_json(&mut stream, 400, "Bad Request", &json!({ "ok": false, "error": "Incomplete body." }));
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
        ("GET", "/diagnostics") => {
            let sessions = state.session_ids();
            send_json(
                &mut stream,
                200,
                "OK",
                &json!({
                    "ok": true,
                    "diagnostics": {
                        "backend": "rust-c2",
                        "workingSetMb": process_memory_mb(),
                        "epochSeq": epoch_seq(),
                        "userInputSeq": user_input_seq(),
                        "userMoveSeq": user_move_seq(),
                        "rawInputActive": raw_input_active(),
                        "sessions": {
                            "activeSessions": sessions.len(),
                            "sessionIds": sessions,
                            "leaseSessions": active_lease_session_count(),
                        }
                    }
                }),
            );
        }
        ("GET", "/observe") => {
            let raw_sid = header_session
                .as_deref()
                .or_else(|| query.get("sessionId").map(|s| s.as_str()))
                .unwrap_or("default");
            if !valid_session_id(raw_sid) {
                send_json(&mut stream, 400, "Bad Request", &json!({ "ok": false, "error": "Invalid sessionId." }));
                return;
            }
            let include_image = query.get("image").map(|v| v != "false").unwrap_or(true);
            let include_controls = query.get("controls").map(|v| v == "true").unwrap_or(false);
            let include_windows = query.get("windows").map(|v| v == "true").unwrap_or(false);
            let region = match parse_region(&query) {
                Ok(r) => r,
                Err(e) => {
                    send_json(&mut stream, 400, "Bad Request", &json!({ "ok": false, "error": e }));
                    return;
                }
            };
            let epoch = epoch_seq();
            let active_app = front_app();
            let mut resp = json!({
                "ok": true,
                "backend": "rust-c2",
                "sessionId": raw_sid,
                "epochSeq": epoch,
                "activeApp": active_app,
            });
            if include_windows {
                let (windows, windows_ms) = list_visible_windows();
                resp["windows"] = serde_json::to_value(windows).unwrap_or(json!([]));
                resp["windowsMs"] = json!(windows_ms);
            }
            if include_controls {
                let (controls, controls_ms, truncated) =
                    snapshot_controls_for_session(raw_sid, 96, epoch);
                resp["controls"] = serde_json::to_value(controls).unwrap_or(json!([]));
                resp["controlsMs"] = json!(controls_ms);
                resp["controlsTruncated"] = json!(truncated);
            }
            if include_image {
                match capture_screen(region, 1440) {
                    Ok(frame) => {
                        let dhash = compute_dhash(&frame.bgra, frame.width, frame.height);
                        let frame_id = next_frame_id();
                        let captured_at_ms = state.push_frame(
                            raw_sid,
                            frame_id,
                            epoch,
                            dhash,
                            frame.width,
                            frame.height,
                            frame.region,
                        );
                        resp["frameId"] = json!(frame_id);
                        resp["capturedAt"] = json!(captured_at_ms);
                        resp["width"] = json!(frame.width);
                        resp["height"] = json!(frame.height);
                        resp["captureMs"] = json!(frame.capture_ms);
                        resp["dhash"] = json!(format!("{:016x}", dhash));
                        if let Some(r) = frame.region {
                            resp["region"] = serde_json::to_value(r).unwrap_or(Value::Null);
                        }
                    }
                    Err(e) => {
                        send_json(&mut stream, 500, "Internal Server Error", &json!({ "ok": false, "error": e }));
                        return;
                    }
                }
            }
            send_json(&mut stream, 200, "OK", &resp);
        }
        ("POST", "/stop") => {
            let new_epoch = bump_epoch();
            release_all();
            state.clear_all();
            send_json(
                &mut stream,
                200,
                "OK",
                &json!({ "ok": true, "stopped": true, "epochSeq": new_epoch }),
            );
        }
        ("POST", "/act") => {
            let req: ActRequest = match serde_json::from_slice(&body) {
                Ok(r) => r,
                Err(_) => {
                    send_json(&mut stream, 400, "Bad Request", &json!({ "ok": false, "error": "Invalid JSON body." }));
                    return;
                }
            };
            if req.steps.is_empty() || req.steps.len() > 8 {
                send_json(&mut stream, 400, "Bad Request", &json!({ "ok": false, "error": "steps must contain 1-8 items." }));
                return;
            }
            let raw_sid = header_session
                .as_deref()
                .or(req.session_id.as_deref())
                .unwrap_or("default");
            if !valid_session_id(raw_sid) {
                send_json(&mut stream, 400, "Bad Request", &json!({ "ok": false, "error": "Invalid sessionId." }));
                return;
            }
            let epoch = epoch_seq();
            let mut source_frame: Option<RingFrame> = None;
            if let Some(fid) = req.source_frame_id {
                let Some(frame) = state.get_frame(raw_sid, fid) else {
                    send_json(&mut stream, 409, "Conflict", &json!({ "ok": false, "kind": "paused", "error": "Referenced frame is unavailable." }));
                    return;
                };
                if frame.epoch != epoch || frame.captured_at.elapsed() > FRAME_TTL {
                    send_json(&mut stream, 409, "Conflict", &json!({ "ok": false, "kind": "paused", "error": "Referenced frame expired." }));
                    return;
                }
                source_frame = Some(frame);
            }
            if req.dry_run {
                let analyzed: Vec<Value> = req
                    .steps
                    .iter()
                    .enumerate()
                    .map(|(i, s)| {
                        let needs_approval = s.effect != "none";
                        let resolved = s
                            .control_id
                            .as_deref()
                            .and_then(|cid| resolve_lease(raw_sid, cid, epoch));
                        json!({
                            "index": i,
                            "action": s.action,
                            "effect": s.effect,
                            "needsApproval": needs_approval,
                            "x": resolved.as_ref().map(|c| c.nx).or(s.x),
                            "y": resolved.as_ref().map(|c| c.ny).or(s.y),
                            "controlFound": resolved.is_some(),
                        })
                    })
                    .collect();
                send_json(
                    &mut stream,
                    200,
                    "OK",
                    &json!({
                        "ok": true,
                        "kind": "dry_run",
                        "dryRun": true,
                        "executed": false,
                        "sessionId": raw_sid,
                        "steps": analyzed,
                    }),
                );
                return;
            }
            // Fail closed: standalone daemon has no interactive consent popup.
            if let Some(risky) = req.steps.iter().find(|s| s.effect != "none") {
                send_json(
                    &mut stream,
                    403,
                    "Forbidden",
                    &json!({
                        "ok": false,
                        "kind": "approval_required",
                        "error": format!("Step '{}' with effect '{}' requires interactive approval in the GUI.", risky.action, risky.effect),
                    }),
                );
                return;
            }

            let Ok(_guard) = state.exec_lock.lock() else {
                send_json(&mut stream, 500, "Internal Server Error", &json!({ "ok": false, "error": "Execution lock poisoned." }));
                return;
            };
            let fg = unsafe { GetForegroundWindow() };
            if !check_uipi_allowed(fg) {
                send_json(
                    &mut stream,
                    403,
                    "Forbidden",
                    &json!({
                        "ok": false,
                        "kind": "uipi_blocked",
                        "error": "Target window runs at a higher integrity level.",
                    }),
                );
                return;
            }

            let before = capture_screen(None, 1440).ok();
            let before_dhash = before
                .as_ref()
                .map(|f| compute_dhash(&f.bgra, f.width, f.height))
                .unwrap_or(0);
            let mut results = Vec::new();
            for step in &req.steps {
                if epoch_seq() != epoch {
                    send_json(&mut stream, 409, "Conflict", &json!({ "ok": false, "kind": "stopped", "error": "Cancelled: epoch changed." }));
                    return;
                }
                let outcome = match step.action.as_str() {
                    "move" => {
                        let (Some(nx), Some(ny)) = (step.x, step.y) else {
                            send_json(&mut stream, 400, "Bad Request", &json!({ "ok": false, "error": "move requires x and y." }));
                            return;
                        };
                        move_normalized(nx, ny, epoch).map(|_| "moved".to_string())
                    }
                    "click" | "double_click" => {
                        let count = if step.action == "double_click" {
                            2
                        } else {
                            step.count.unwrap_or(1)
                        };
                        if let Some(cid) = step.control_id.as_deref() {
                            if step.headless {
                                match headless_click(raw_sid, cid, epoch) {
                                    HeadlessOutcome::Invoked(via) => Ok(format!("headless:{}", via)),
                                    HeadlessOutcome::Stale => {
                                        Err("Paused · control lease expired.".to_string())
                                    }
                                    HeadlessOutcome::PointerFallback => {
                                        if let Some(c) = resolve_lease(raw_sid, cid, epoch) {
                                            click_normalized(
                                                c.nx,
                                                c.ny,
                                                step.button.as_deref().unwrap_or("left"),
                                                count,
                                                epoch,
                                            )
                                            .map(|_| "pointer_fallback".to_string())
                                        } else {
                                            Err("Paused · control lease expired.".to_string())
                                        }
                                    }
                                }
                            } else if let Some(c) = resolve_lease(raw_sid, cid, epoch) {
                                click_normalized(
                                    c.nx,
                                    c.ny,
                                    step.button.as_deref().unwrap_or("left"),
                                    count,
                                    epoch,
                                )
                                .map(|_| "clicked_control".to_string())
                            } else {
                                Err("Paused · control lease expired.".to_string())
                            }
                        } else {
                            let (Some(nx), Some(ny)) = (step.x, step.y) else {
                                send_json(&mut stream, 400, "Bad Request", &json!({ "ok": false, "error": "click requires x/y or controlId." }));
                                return;
                            };
                            click_normalized(
                                nx,
                                ny,
                                step.button.as_deref().unwrap_or("left"),
                                count,
                                epoch,
                            )
                            .map(|_| "clicked".to_string())
                        }
                    }
                    "scroll" => {
                        let nx = step.x.unwrap_or(500.0);
                        let ny = step.y.unwrap_or(500.0);
                        scroll(nx, ny, step.dx.unwrap_or(0), step.dy.unwrap_or(0), epoch)
                            .map(|_| "scrolled".to_string())
                    }
                    "key" | "hotkey" => {
                        let Some(keys) = step.keys.as_ref() else {
                            send_json(&mut stream, 400, "Bad Request", &json!({ "ok": false, "error": "key requires keys array." }));
                            return;
                        };
                        let refs: Vec<&str> = keys.iter().map(|s| s.as_str()).collect();
                        press_chord(&refs, epoch).map(|_| "pressed".to_string())
                    }
                    "type" => {
                        let text = step.text.as_deref().unwrap_or("");
                        if step.headless {
                            if let Some(cid) = step.control_id.as_deref() {
                                match headless_set_value(raw_sid, cid, text, epoch) {
                                    HeadlessOutcome::Invoked(via) => Ok(format!("headless:{}", via)),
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
                        } else {
                            type_text(text, epoch).map(|_| "typed".to_string())
                        }
                    }
                    other => Err(format!("Unsupported action: {}", other)),
                };
                match outcome {
                    Ok(via) => results.push(via),
                    Err(e) => {
                        send_json(&mut stream, 409, "Conflict", &json!({ "ok": false, "kind": "paused", "error": e, "results": results }));
                        return;
                    }
                }
            }

            state.invalidate_others(raw_sid);
            let after = capture_screen(None, 1440).ok();
            let (dhash_dist, diff) = match (&before, &after) {
                (Some(b), Some(a)) if b.width == a.width && b.height == a.height => {
                    let ad = compute_dhash(&a.bgra, a.width, a.height);
                    (
                        hamming_distance(before_dhash, ad),
                        Some(analyze_diff_u32(&b.bgra, &a.bgra, b.width, b.height, 16)),
                    )
                }
                _ => (0, None),
            };
            let _ = state.latest_frame(raw_sid);
            let source_dhash_distance = source_frame
                .as_ref()
                .map(|sf| hamming_distance(sf.dhash, before_dhash));
            send_json(
                &mut stream,
                200,
                "OK",
                &json!({
                    "ok": true,
                    "kind": "done",
                    "sessionId": raw_sid,
                    "epochSeq": epoch,
                    "results": results,
                    "dhashDistance": dhash_dist,
                    "sourceDhashDistance": source_dhash_distance,
                    "diff": diff,
                }),
            );
        }
        _ => {
            send_json(&mut stream, 404, "Not Found", &json!({ "ok": false, "error": "Not found" }));
        }
    }
}

fn daemon_info_path() -> Option<PathBuf> {
    let app_data = std::env::var_os("APPDATA")?;
    Some(PathBuf::from(app_data).join("Opensky").join("native-daemon.json"))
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
    if let Some(path) = daemon_info_path() {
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
        let _ = fs::write(&path, serde_json::to_string(&info).unwrap_or_default());
    }
    println!(
        "{}",
        json!({ "ready": true, "port": port, "backend": "rust-c2" })
    );
    for incoming in listener.incoming() {
        let Ok(stream) = incoming else {
            continue;
        };
        let st = Arc::clone(&state);
        thread::spawn(move || {
            handle_client(stream, st);
        });
    }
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
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        let token = generate_token_hex().expect("token");
        let state = Arc::new(DaemonState::new(token.clone(), port));
        let st_bg = Arc::clone(&state);
        thread::spawn(move || {
            for incoming in listener.incoming().take(8) {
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

        // 200 /health
        let (s3, b3) = send_http(port, "GET", "/health", &[("Authorization", &auth)], "");
        assert_eq!(s3, 200);
        assert_eq!(b3["backend"], "rust-c2");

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

        // 200 /act dryRun even with effect=delete
        let (s6, b6) = send_http(
            port,
            "POST",
            "/act",
            &[("Authorization", &auth), ("X-Opensky-Session", "alpha")],
            r#"{"dryRun":true,"steps":[{"action":"click","x":100,"y":100,"effect":"delete"}]}"#,
        );
        assert_eq!(s6, 200);
        assert_eq!(b6["dryRun"], true);
        assert_eq!(b6["steps"][0]["needsApproval"], true);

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
                    0xdead_beef,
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
}
