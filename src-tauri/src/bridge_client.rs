use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::time::Duration;

#[derive(Debug, Clone, Deserialize)]
pub struct BridgeConfig {
    pub port: u16,
    pub token: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeStatus {
    pub reachable: bool,
    pub busy: bool,
    pub paused: bool,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub pid: Option<u64>,
    pub error: Option<String>,
}

const TAURI_SESSION_ID: &str = "tauri-native";
const MAX_HTTP_RESPONSE_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStatus {
    pub reachable: bool,
    pub backend: Option<String>,
    pub epoch_seq: Option<u64>,
    pub working_set_mb: Option<f64>,
    pub raw_input_active: Option<bool>,
    pub active_sessions: Option<usize>,
    pub error: Option<String>,
}

fn bridge_config_path() -> Option<PathBuf> {
    let appdata = std::env::var_os("APPDATA")?;
    Some(PathBuf::from(appdata).join("Opensky").join("mcp-bridge.json"))
}

fn daemon_config_path() -> Option<PathBuf> {
    let appdata = std::env::var_os("APPDATA")?;
    Some(PathBuf::from(appdata).join("Opensky").join("native-daemon.json"))
}

pub fn load_bridge_config() -> Result<BridgeConfig, String> {
    let path = bridge_config_path().ok_or_else(|| "APPDATA is not set".to_string())?;
    load_bridge_config_from(&path)
}

pub fn load_bridge_config_from(path: &std::path::Path) -> Result<BridgeConfig, String> {
    let raw = fs::read_to_string(path)
        .map_err(|e| format!("Cannot read bridge config {}: {e}", path.display()))?;
    let cfg: BridgeConfig =
        serde_json::from_str(&raw).map_err(|e| format!("Invalid bridge config JSON: {e}"))?;
    if cfg.port == 0 || cfg.token.trim().is_empty() {
        return Err("Bridge config missing valid port or token".to_string());
    }
    Ok(cfg)
}

fn decode_chunked(mut body: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    while !body.is_empty() {
        let Some(pos) = body.windows(2).position(|w| w == b"\r\n") else {
            break;
        };
        let Ok(size_str) = std::str::from_utf8(&body[..pos]) else {
            break;
        };
        let size_hex = size_str.split(';').next().unwrap_or("").trim();
        let Ok(size) = usize::from_str_radix(size_hex, 16) else {
            break;
        };
        if size == 0 {
            break;
        }
        let start = pos + 2;
        if body.len() < start + size {
            out.extend_from_slice(&body[start..]);
            break;
        }
        out.extend_from_slice(&body[start..start + size]);
        let next = start + size;
        body = if body.len() >= next + 2 && &body[next..next + 2] == b"\r\n" {
            &body[next + 2..]
        } else {
            &body[next..]
        };
    }
    out
}

pub fn http_json_at(
    port: u16,
    token: &str,
    method: &str,
    path: &str,
    body: Option<&Value>,
    read_timeout: Duration,
    session_id: Option<&str>,
) -> Result<(u16, Value), String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(2))
        .map_err(|e| format!("Bridge connect failed: {e}"))?;
    let _ = stream.set_read_timeout(Some(read_timeout));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));

    let payload = body.map(|v| serde_json::to_vec(v).unwrap_or_default());
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\nAccept: application/json\r\n"
    );
    if let Some(sid) = session_id {
        if !sid.is_empty() {
            req.push_str(&format!("X-Opensky-Session: {sid}\r\n"));
        }
    }
    if let Some(ref bytes) = payload {
        req.push_str("Content-Type: application/json\r\n");
        req.push_str(&format!("Content-Length: {}\r\n", bytes.len()));
    }
    req.push_str("\r\n");

    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("Bridge write header failed: {e}"))?;
    if let Some(ref bytes) = payload {
        stream
            .write_all(bytes)
            .map_err(|e| format!("Bridge write body failed: {e}"))?;
    }
    let _ = stream.flush();

    let mut raw = Vec::new();
    stream
        .take(MAX_HTTP_RESPONSE_BYTES)
        .read_to_end(&mut raw)
        .map_err(|e| format!("Bridge read failed: {e}"))?;

    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "Malformed HTTP response from bridge".to_string())?;
    let header_text = String::from_utf8_lossy(&raw[..split]);
    let mut lines = header_text.lines();
    let status_line = lines.next().unwrap_or("");
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let is_chunked = lines.any(|l| {
        let lower = l.to_ascii_lowercase();
        lower.starts_with("transfer-encoding:") && lower.contains("chunked")
    });
    let raw_body = &raw[split + 4..];
    let body_bytes = if is_chunked {
        decode_chunked(raw_body)
    } else {
        raw_body.to_vec()
    };
    let parsed: Value = if body_bytes.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&body_bytes)
            .unwrap_or_else(|_| json!({ "raw": String::from_utf8_lossy(&body_bytes).to_string() }))
    };
    Ok((status, parsed))
}

pub fn bridge_status() -> BridgeStatus {
    let cfg = match load_bridge_config() {
        Ok(c) => c,
        Err(err) => {
            return BridgeStatus {
                reachable: false,
                busy: false,
                paused: false,
                provider: None,
                model: None,
                pid: None,
                error: Some(err),
            }
        }
    };
    match http_json_at(
        cfg.port,
        &cfg.token,
        "GET",
        "/status",
        None,
        Duration::from_secs(2),
        None,
    ) {
        Ok((200, val)) => BridgeStatus {
            reachable: val.get("ok").and_then(|v| v.as_bool()).unwrap_or(true),
            busy: val.get("busy").and_then(|v| v.as_bool()).unwrap_or(false),
            paused: val.get("paused").and_then(|v| v.as_bool()).unwrap_or(false),
            provider: val.get("provider").and_then(|v| v.as_str()).map(String::from),
            model: val.get("model").and_then(|v| v.as_str()).map(String::from),
            pid: val.get("pid").and_then(|v| v.as_u64()),
            error: None,
        },
        Ok((code, val)) => BridgeStatus {
            reachable: false,
            busy: false,
            paused: false,
            provider: None,
            model: None,
            pid: None,
            error: Some(format!("HTTP {code}: {val}")),
        },
        Err(err) => BridgeStatus {
            reachable: false,
            busy: false,
            paused: false,
            provider: None,
            model: None,
            pid: None,
            error: Some(err),
        },
    }
}

pub fn parse_daemon_diagnostics(val: &Value) -> DaemonStatus {
    let diag = val.get("diagnostics").unwrap_or(val);
    DaemonStatus {
        reachable: val.get("ok").and_then(|v| v.as_bool()).unwrap_or(true),
        backend: diag.get("backend").and_then(|v| v.as_str()).map(String::from),
        epoch_seq: diag.get("epochSeq").and_then(|v| v.as_u64()),
        working_set_mb: diag.get("workingSetMb").and_then(|v| v.as_f64()),
        raw_input_active: diag.get("rawInputActive").and_then(|v| v.as_bool()),
        active_sessions: diag
            .get("sessions")
            .and_then(|s| s.get("activeSessions"))
            .and_then(|v| v.as_u64())
            .map(|n| n as usize),
        error: None,
    }
}

pub fn daemon_status() -> DaemonStatus {
    let cfg = match daemon_config_path().ok_or_else(|| "APPDATA is not set".to_string()).and_then(|p| load_bridge_config_from(&p)) {
        Ok(c) => c,
        Err(err) => {
            return DaemonStatus {
                reachable: false,
                backend: None,
                epoch_seq: None,
                working_set_mb: None,
                raw_input_active: None,
                active_sessions: None,
                error: Some(err),
            }
        }
    };
    match http_json_at(
        cfg.port,
        &cfg.token,
        "GET",
        "/diagnostics",
        None,
        Duration::from_secs(2),
        Some(TAURI_SESSION_ID),
    ) {
        Ok((200, val)) => parse_daemon_diagnostics(&val),
        Ok((code, val)) => DaemonStatus {
            reachable: false,
            backend: None,
            epoch_seq: None,
            working_set_mb: None,
            raw_input_active: None,
            active_sessions: None,
            error: Some(format!("HTTP {code}: {val}")),
        },
        Err(err) => DaemonStatus {
            reachable: false,
            backend: None,
            epoch_seq: None,
            working_set_mb: None,
            raw_input_active: None,
            active_sessions: None,
            error: Some(err),
        },
    }
}

pub fn bridge_submit(text: &str) -> Result<Value, String> {
    let cfg = load_bridge_config()?;
    let body = json!({ "text": text, "waitMs": 15000 });
    let (status, val) = http_json_at(
        cfg.port,
        &cfg.token,
        "POST",
        "/run",
        Some(&body),
        Duration::from_secs(20),
        Some(TAURI_SESSION_ID),
    )?;
    if !(200..300).contains(&status) {
        return Err(format!("HTTP {status}: {val}"));
    }
    Ok(val)
}

pub fn bridge_stop() -> Result<Value, String> {
    let new_epoch = crate::input_native::bump_epoch();
    crate::input_native::release_all();
    crate::overlay_d2d::hide_reticle();
    let body = json!({});
    let bridge_stopped = match load_bridge_config() {
        Ok(cfg) => http_json_at(
            cfg.port,
            &cfg.token,
            "POST",
            "/stop",
            Some(&body),
            Duration::from_secs(5),
            Some(TAURI_SESSION_ID),
        )
        .map(|(s, _)| (200..300).contains(&s))
        .unwrap_or(false),
        Err(_) => false,
    };
    let daemon_stopped = match daemon_config_path().and_then(|p| load_bridge_config_from(&p).ok()) {
        Some(cfg) => http_json_at(
            cfg.port,
            &cfg.token,
            "POST",
            "/stop",
            Some(&body),
            Duration::from_secs(5),
            Some(TAURI_SESSION_ID),
        )
        .map(|(s, _)| (200..300).contains(&s))
        .unwrap_or(false),
        None => false,
    };
    Ok(json!({
        "ok": true,
        "stopped": true,
        "bridgeStopped": bridge_stopped,
        "daemonStopped": daemon_stopped,
        "epochSeq": new_epoch,
    }))
}

fn fetch_tasks_with_configs(
    limit: u32,
    bridge_cfg: Option<BridgeConfig>,
    daemon_cfg: Option<BridgeConfig>,
) -> Result<Value, String> {
    let clamped = limit.clamp(1, 50);
    let path = format!("/tasks?limit={clamped}");
    let mut last_err = "Neither Electron bridge nor Rust C2 daemon is reachable.".to_string();
    if let Some(cfg) = bridge_cfg {
        match http_json_at(
            cfg.port,
            &cfg.token,
            "GET",
            &path,
            None,
            Duration::from_secs(5),
            Some(TAURI_SESSION_ID),
        ) {
            Ok((status, mut val)) if (200..300).contains(&status) => {
                if let Some(obj) = val.as_object_mut() {
                    obj.entry("source".to_string()).or_insert_with(|| json!("electron"));
                }
                return Ok(val);
            }
            Ok((status, val)) => last_err = format!("HTTP {status}: {val}"),
            Err(e) => last_err = e,
        }
    }
    if let Some(cfg) = daemon_cfg {
        match http_json_at(
            cfg.port,
            &cfg.token,
            "GET",
            &path,
            None,
            Duration::from_secs(5),
            Some(TAURI_SESSION_ID),
        ) {
            Ok((status, mut val)) if (200..300).contains(&status) => {
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("source".to_string(), json!("rust-c2"));
                }
                return Ok(val);
            }
            Ok((status, val)) => last_err = format!("HTTP {status}: {val}"),
            Err(e) => last_err = e,
        }
    }
    Err(last_err)
}

pub fn bridge_tasks(limit: u32) -> Result<Value, String> {
    let bridge_cfg = load_bridge_config().ok();
    let daemon_cfg = daemon_config_path().and_then(|p| load_bridge_config_from(&p).ok());
    fetch_tasks_with_configs(limit, bridge_cfg, daemon_cfg)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    #[test]
    fn http_json_sends_bearer_and_parses_json_roundtrip() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            let mut req_bytes = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                let n = sock.read(&mut buf).unwrap();
                if n == 0 {
                    break;
                }
                req_bytes.extend_from_slice(&buf[..n]);
                if req_bytes.windows(14).any(|w| w == br#""text":"hello""#) {
                    break;
                }
            }
            let req = String::from_utf8_lossy(&req_bytes).to_string();
            assert!(req.contains("POST /run HTTP/1.1"));
            assert!(req.contains("Authorization: Bearer secret-tok"));
            assert!(req.contains("X-Opensky-Session: tauri-native"));
            assert!(req.contains("\"text\":\"hello\""));
            let body = r#"{"ok":true,"echo":"hello"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            sock.write_all(resp.as_bytes()).unwrap();
        });

        let (status, val) = http_json_at(
            port,
            "secret-tok",
            "POST",
            "/run",
            Some(&json!({ "text": "hello" })),
            Duration::from_secs(3),
            Some("tauri-native"),
        )
        .expect("roundtrip ok");
        assert_eq!(status, 200);
        assert_eq!(val["ok"], true);
        assert_eq!(val["echo"], "hello");
        handle.join().unwrap();
    }

    #[test]
    fn decodes_chunked_and_parses_daemon_diagnostics() {
        let chunked = b"b\r\n{\"ok\":true}\r\n0\r\n\r\n";
        assert_eq!(decode_chunked(chunked), br#"{"ok":true}"#);

        let val = json!({
            "ok": true,
            "diagnostics": {
                "backend": "rust-c2",
                "epochSeq": 7,
                "workingSetMb": 14.5,
                "rawInputActive": true,
                "sessions": { "activeSessions": 2 }
            }
        });
        let st = parse_daemon_diagnostics(&val);
        assert!(st.reachable);
        assert_eq!(st.backend.as_deref(), Some("rust-c2"));
        assert_eq!(st.epoch_seq, Some(7));
        assert_eq!(st.active_sessions, Some(2));
        assert_eq!(st.raw_input_active, Some(true));
    }

    #[test]
    fn load_bridge_config_rejects_missing_file() {
        let err = load_bridge_config_from(std::path::Path::new("D:/nonexistent_opensky_bridge.json"));
        assert!(err.is_err());
    }

    #[test]
    fn fetch_tasks_falls_back_to_rust_c2_daemon() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let _ = sock.read(&mut buf);
            let body = r#"{"ok":true,"tasks":[{"id":7}]}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            sock.write_all(resp.as_bytes()).unwrap();
        });
        let val = fetch_tasks_with_configs(
            10,
            None,
            Some(BridgeConfig {
                port,
                token: "tok".to_string(),
            }),
        )
        .expect("fallback should succeed");
        assert_eq!(val["source"], "rust-c2");
        assert_eq!(val["tasks"][0]["id"], 7);
        handle.join().unwrap();
    }
}
