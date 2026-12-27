// Pure-Rust native stdio MCP server (`opensky-native.exe --mcp`).
// Zero Node.js or Electron overhead: directly dispatches JSON-RPC 2.0 MCP calls
// to daemon::exec_* helpers while preserving session isolation, epoch fencing,
// dryRun previews, and fail-closed consent enforcement.

use serde_json::{json, Value};
use std::io::{self, BufRead, Write};

use crate::capture_native::{release_capture_surface, NormRegion};
use crate::daemon::{
    exec_act, exec_notes, exec_observe, exec_playbooks_get_at, exec_playbooks_post_at,
    exec_status, exec_stop_scoped, exec_wait_for, valid_session_id, ActRequest, DaemonState,
    ObserveParams, WaitForRequest,
};
use crate::input_native::start_raw_input_monitor;
use crate::playbooks_native;
use crate::shortcuts_native;

const PROTOCOL_VERSION: &str = "2024-11-05";
const MAX_RPC_LINE_BYTES: usize = 128 * 1024;

fn tool_definitions() -> Value {
    json!([
        {
            "name": "opensky_status",
            "description": "Inspect native Rust C2 runtime status, epoch counter, working set MB, and optional display/session diagnostics.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "diagnostics": { "type": "boolean" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "opensky_observe",
            "description": "Capture screen (DXGI with automatic GDI fallback), UIA controls, local WinRT OCR, Set-of-Mark numbered overlay, or run an epoch-fenced waitFor poll.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "includeImage": { "type": "boolean" },
                    "includeControls": { "type": "boolean" },
                    "includeOcrText": { "type": "boolean" },
                    "includeWindows": { "type": "boolean" },
                    "controlsMode": { "type": "string", "enum": ["interactive", "skeleton"] },
                    "controlQuery": { "type": "string" },
                    "compactControls": { "type": "boolean" },
                    "diffControls": { "type": "boolean" },
                    "annotate": { "type": "boolean" },
                    "displayId": { "type": "integer" },
                    "region": {
                        "type": "object",
                        "required": ["x", "y", "w", "h"],
                        "properties": {
                            "x": { "type": "number", "minimum": 0, "maximum": 1000 },
                            "y": { "type": "number", "minimum": 0, "maximum": 1000 },
                            "w": { "type": "number", "minimum": 0, "maximum": 1000 },
                            "h": { "type": "number", "minimum": 0, "maximum": 1000 }
                        },
                        "additionalProperties": false
                    },
                    "waitFor": {
                        "type": "object",
                        "properties": {
                            "activeApp": { "type": "string" },
                            "controlName": { "type": "string" },
                            "controlQuery": { "type": "string" },
                            "ocrText": { "type": "string" },
                            "visualChange": { "type": "boolean" },
                            "sourceFrameId": { "type": "integer", "minimum": 1 },
                            "timeoutMs": { "type": "integer", "minimum": 100, "maximum": 15000 },
                            "pollMs": { "type": "integer", "minimum": 50, "maximum": 1000 }
                        },
                        "additionalProperties": false
                    },
                    "sessionId": { "type": "string" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "opensky_act",
            "description": "Validate and execute 1-8 desktop actions directly via Rust C2 with 6x6 tile drift gate, UIPI checks, and fail-closed approval enforcement.",
            "inputSchema": {
                "type": "object",
                "required": ["steps"],
                "properties": {
                    "steps": { "type": "array", "minItems": 1, "maxItems": 8 },
                    "dryRun": { "type": "boolean" },
                    "sourceFrameId": { "type": "integer", "minimum": 1 },
                    "controlsLeaseId": { "type": "integer", "minimum": 1 },
                    "includeImage": { "type": "boolean" },
                    "includeControls": { "type": "boolean" },
                    "compactControls": { "type": "boolean" },
                    "diffControls": { "type": "boolean" },
                    "controlQuery": { "type": "string" },
                    "displayId": { "type": "integer" },
                    "sessionId": { "type": "string" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "opensky_task_status",
            "description": "Inspect a task recorded by opensky_act scoped to sessionId.",
            "inputSchema": {
                "type": "object",
                "required": ["taskId"],
                "properties": {
                    "taskId": { "type": "integer", "minimum": 1 },
                    "sessionId": { "type": "string" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "opensky_tasks",
            "description": "List recent native C2 tasks (newest first).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50 },
                    "sessionId": { "type": "string" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "opensky_stop",
            "description": "Stop active work, release held input, hide reticle, and clear frame/lease rings. Pass scope='session' with sessionId to clear only that session.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string" },
                    "scope": { "type": "string", "enum": ["session", "all"] }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "opensky_app_notes",
            "description": "Manage shared per-app reference notes in %APPDATA%/Opensky/app-notes.json.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "add", "remove", "clear"] },
                    "app": { "type": "string" },
                    "note": { "type": "string" },
                    "index": { "type": "integer", "minimum": 1 }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "opensky_shortcuts",
            "description": "Look up bilingual UFO2-style deterministic keyboard shortcut adapters scoped to an application.",
            "inputSchema": {
                "type": "object",
                "required": ["app"],
                "properties": {
                    "app": { "type": "string" },
                    "query": { "type": "string" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "opensky_playbooks",
            "description": "Manage shared OS-Copilot parameterized playbooks in %APPDATA%/Opensky/playbooks.json.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "match", "save", "remove", "recordOutcome", "bind"] },
                    "app": { "type": "string" },
                    "query": { "type": "string" },
                    "id": { "type": "string" },
                    "title": { "type": "string" },
                    "description": { "type": "string" },
                    "tags": { "type": "array", "items": { "type": "string" } },
                    "steps": { "type": "array" },
                    "ok": { "type": "boolean" },
                    "params": { "type": "object" }
                },
                "additionalProperties": false
            }
        }
    ])
}

fn split_image_content(mut payload: Value, include_image: bool) -> (Vec<Value>, bool) {
    let mut image_block = None;
    if let Some(obj) = payload.as_object_mut() {
        if let Some(raw_url) = obj.remove("imageDataUrl") {
            if include_image {
                if let Some(url) = raw_url.as_str() {
                    if let Some(rest) = url.strip_prefix("data:") {
                        if let Some((mime_part, b64)) = rest.split_once(";base64,") {
                            if !mime_part.is_empty() && !b64.is_empty() {
                                image_block = Some(json!({
                                    "type": "image",
                                    "mimeType": mime_part,
                                    "data": b64,
                                }));
                            }
                        }
                    }
                }
            }
        }
    }
    let is_error = payload.get("ok").and_then(|v| v.as_bool()) == Some(false);
    let mut content = vec![json!({
        "type": "text",
        "text": serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string()),
    })];
    if let Some(img) = image_block {
        content.push(img);
    }
    (content, is_error)
}

fn rpc_ok(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn rpc_err(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

fn call_tool(state: &DaemonState, name: &str, args: &Value) -> Result<Value, (i64, String)> {
    let sid = args
        .get("sessionId")
        .and_then(|v| v.as_str())
        .unwrap_or("mcp-stdio");
    match name {
        "opensky_status" => {
            let want_diag = args
                .get("diagnostics")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let payload = exec_status(state, want_diag);
            let (content, is_error) = split_image_content(payload, false);
            Ok(json!({ "content": content, "isError": is_error }))
        }
        "opensky_observe" => {
            if let Some(wf) = args.get("waitFor") {
                let mut req_obj = args.as_object().cloned().unwrap_or_default();
                req_obj.insert("waitFor".to_string(), wf.clone());
                let req: WaitForRequest = serde_json::from_value(Value::Object(req_obj))
                    .map_err(|e| (-32602, format!("Invalid waitFor args: {e}")))?;
                let include_image = req.include_image;
                let (status, mut payload) = exec_wait_for(state, sid, &req);
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("httpStatus".to_string(), json!(status));
                }
                let (content, is_error) = split_image_content(payload, include_image);
                return Ok(json!({ "content": content, "isError": is_error }));
            }
            let include_image = args
                .get("includeImage")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let region = if let Some(rval) = args.get("region") {
                let r: NormRegion = serde_json::from_value(rval.clone())
                    .map_err(|_| (-32602, "Invalid region.".to_string()))?;
                r.validate().map_err(|e| (-32602, e))?;
                Some(r)
            } else {
                None
            };
            let controls_mode = if args.get("controlsMode").and_then(|v| v.as_str()) == Some("skeleton")
            {
                "skeleton"
            } else {
                "interactive"
            };
            let params = ObserveParams {
                include_image,
                include_controls: args
                    .get("includeControls")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
                include_windows: args
                    .get("includeWindows")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
                include_ocr: args
                    .get("includeOcrText")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
                annotate: args
                    .get("annotate")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
                diff_controls_flag: args
                    .get("diffControls")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
                compact_controls: args
                    .get("compactControls")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
                controls_mode,
                control_query: args
                    .get("controlQuery")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
                display_id: args.get("displayId").and_then(|v| v.as_i64()),
                region,
            };
            let (status, mut payload) = exec_observe(state, sid, &params);
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("httpStatus".to_string(), json!(status));
            }
            let (content, is_error) = split_image_content(payload, include_image);
            Ok(json!({ "content": content, "isError": is_error }))
        }
        "opensky_act" => {
            let req: ActRequest = serde_json::from_value(args.clone())
                .map_err(|e| (-32602, format!("Invalid act args: {e}")))?;
            let include_image = req.include_image && !req.dry_run;
            let (status, mut payload) = exec_act(state, sid, &req);
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("httpStatus".to_string(), json!(status));
            }
            let (content, is_error) = split_image_content(payload, include_image);
            Ok(json!({ "content": content, "isError": is_error }))
        }
        "opensky_task_status" => {
            if !valid_session_id(sid) {
                return Ok(json!({
                    "content": [{ "type": "text", "text": json!({ "ok": false, "httpStatus": 400, "error": "Invalid sessionId." }).to_string() }],
                    "isError": true
                }));
            }
            let Some(task_id) = args.get("taskId").and_then(|v| v.as_u64()) else {
                return Err((-32602, "taskId must be a positive integer.".to_string()));
            };
            let payload = match state.get_task(task_id, Some(sid)) {
                Some(task) => json!({ "ok": true, "httpStatus": 200, "task": task }),
                None => json!({ "ok": false, "httpStatus": 404, "error": "Task not found." }),
            };
            let (content, is_error) = split_image_content(payload, false);
            Ok(json!({ "content": content, "isError": is_error }))
        }
        "opensky_tasks" => {
            if !valid_session_id(sid) {
                return Ok(json!({
                    "content": [{ "type": "text", "text": json!({ "ok": false, "httpStatus": 400, "error": "Invalid sessionId." }).to_string() }],
                    "isError": true
                }));
            }
            let limit = args
                .get("limit")
                .and_then(|v| v.as_u64())
                .unwrap_or(20) as usize;
            let payload = json!({
                "ok": true,
                "httpStatus": 200,
                "tasks": state.list_tasks(Some(sid), limit),
            });
            let (content, is_error) = split_image_content(payload, false);
            Ok(json!({ "content": content, "isError": is_error }))
        }
        "opensky_stop" => {
            let scope = args
                .get("scope")
                .and_then(|v| v.as_str())
                .unwrap_or("all");
            let req_sid = args.get("sessionId").and_then(|v| v.as_str());
            let payload = exec_stop_scoped(state, req_sid, scope);
            let (content, is_error) = split_image_content(payload, false);
            Ok(json!({ "content": content, "isError": is_error }))
        }
        "opensky_app_notes" => {
            let action = args
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("list");
            let app = args.get("app").and_then(|v| v.as_str());
            let note = args.get("note").and_then(|v| v.as_str());
            let index = args.get("index").and_then(|v| v.as_u64()).map(|n| n as usize);
            let (status, mut payload) = exec_notes(action, app, note, index);
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("httpStatus".to_string(), json!(status));
            }
            let (content, is_error) = split_image_content(payload, false);
            Ok(json!({ "content": content, "isError": is_error }))
        }
        "opensky_shortcuts" => {
            let app = args.get("app").and_then(|v| v.as_str()).unwrap_or("");
            let query = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
            let shortcuts = shortcuts_native::list_shortcuts_for_app(app);
            let matched = if query.trim().is_empty() {
                None
            } else {
                shortcuts_native::resolve_shortcut_for_app(query, app)
            };
            let payload = json!({
                "ok": true,
                "httpStatus": 200,
                "app": app,
                "matched": matched,
                "shortcuts": shortcuts,
            });
            let (content, is_error) = split_image_content(payload, false);
            Ok(json!({ "content": content, "isError": is_error }))
        }
        "opensky_playbooks" => {
            let Some(pb_path) = playbooks_native::playbooks_file_path() else {
                let payload = json!({
                    "ok": false,
                    "httpStatus": 500,
                    "error": "APPDATA is not set.",
                });
                let (content, is_error) = split_image_content(payload, false);
                return Ok(json!({ "content": content, "isError": is_error }));
            };
            let action = args
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("list");
            let (status, mut payload) = if action == "list" || action == "match" {
                let app = args.get("app").and_then(|v| v.as_str());
                let query = args.get("query").and_then(|v| v.as_str());
                exec_playbooks_get_at(&pb_path, app, query)
            } else {
                exec_playbooks_post_at(&pb_path, args)
            };
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("httpStatus".to_string(), json!(status));
            }
            let (content, is_error) = split_image_content(payload, false);
            Ok(json!({ "content": content, "isError": is_error }))
        }
        _ => Err((-32601, format!("Unknown tool: {name}"))),
    }
}

pub(crate) fn handle_rpc_message(state: &DaemonState, msg: &Value) -> Option<Value> {
    let id = msg.get("id").cloned();
    let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));

    // Notifications carry no id and receive no reply.
    let Some(req_id) = id else {
        return None;
    };

    match method {
        "initialize" => Some(rpc_ok(
            req_id,
            json!({
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": { "tools": {} },
                "serverInfo": {
                    "name": "opensky-native",
                    "version": env!("CARGO_PKG_VERSION"),
                },
            }),
        )),
        "ping" => Some(rpc_ok(req_id, json!({}))),
        "tools/list" => Some(rpc_ok(req_id, json!({ "tools": tool_definitions() }))),
        "tools/call" => {
            let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match call_tool(state, name, &args) {
                Ok(res) => Some(rpc_ok(req_id, res)),
                Err((code, message)) => Some(rpc_err(req_id, code, &message)),
            }
        }
        _ => Some(rpc_err(req_id, -32601, "Method not found")),
    }
}

pub(crate) fn handle_rpc_line(state: &DaemonState, line: &str) -> Option<Value> {
    if line.len() > MAX_RPC_LINE_BYTES {
        return Some(rpc_err(Value::Null, -32600, "Request too large"));
    }
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed: Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(_) => return Some(rpc_err(Value::Null, -32700, "Parse error")),
    };
    handle_rpc_message(state, &parsed)
}

pub(crate) fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    max_bytes: usize,
) -> io::Result<Option<Result<String, ()>>> {
    let mut buf = Vec::new();
    let mut oversized = false;
    loop {
        let avail = reader.fill_buf()?;
        if avail.is_empty() {
            if buf.is_empty() && !oversized {
                return Ok(None);
            }
            break;
        }
        if let Some(pos) = avail.iter().position(|&b| b == b'\n') {
            if !oversized {
                if buf.len() + pos + 1 <= max_bytes {
                    buf.extend_from_slice(&avail[..=pos]);
                } else {
                    oversized = true;
                }
            }
            reader.consume(pos + 1);
            break;
        }
        let len = avail.len();
        if !oversized {
            if buf.len() + len <= max_bytes {
                buf.extend_from_slice(avail);
            } else {
                oversized = true;
                buf.clear();
            }
        }
        reader.consume(len);
    }
    if oversized {
        return Ok(Some(Err(())));
    }
    match String::from_utf8(buf) {
        Ok(s) => Ok(Some(Ok(s))),
        Err(_) => Ok(Some(Err(()))),
    }
}

pub fn run_mcp_stdio() -> Result<(), String> {
    let _ = start_raw_input_monitor();
    let state = DaemonState::new(String::new(), 0);
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();
    let mut reader = stdin.lock();

    loop {
        let reply = match read_bounded_line(&mut reader, MAX_RPC_LINE_BYTES) {
            Ok(None) => break,
            Ok(Some(Err(()))) => Some(rpc_err(Value::Null, -32600, "Request too large")),
            Ok(Some(Ok(line))) => handle_rpc_line(&state, &line),
            Err(_) => break,
        };
        if let Some(reply) = reply {
            if let Ok(text) = serde_json::to_string(&reply) {
                let _ = writeln!(out, "{text}");
                let _ = out.flush();
            }
        }
    }
    release_capture_surface();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handles_mcp_initialize_ping_tools_list_and_direct_calls() {
        let _epoch_guard = crate::input_native::epoch_test_lock();
        let state = DaemonState::new(String::new(), 0);

        let init = handle_rpc_message(
            &state,
            &json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }),
        )
        .expect("init reply");
        assert_eq!(init["result"]["protocolVersion"], PROTOCOL_VERSION);
        assert_eq!(init["result"]["serverInfo"]["name"], "opensky-native");

        let notif = handle_rpc_message(
            &state,
            &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
        );
        assert!(notif.is_none());

        let ping = handle_rpc_message(
            &state,
            &json!({ "jsonrpc": "2.0", "id": 2, "method": "ping" }),
        )
        .expect("ping reply");
        assert_eq!(ping["result"], json!({}));

        let list = handle_rpc_message(
            &state,
            &json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/list" }),
        )
        .expect("tools/list reply");
        assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 9);

        let sc = handle_rpc_message(
            &state,
            &json!({
                "jsonrpc": "2.0",
                "id": 30,
                "method": "tools/call",
                "params": {
                    "name": "opensky_shortcuts",
                    "arguments": { "app": "vscode", "query": "命令面板" }
                }
            }),
        )
        .expect("shortcuts reply");
        assert_eq!(sc["result"]["isError"], false);
        let sc_json: Value =
            serde_json::from_str(sc["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(sc_json["matched"]["text"], "primary+shift+p");

        let status = handle_rpc_message(
            &state,
            &json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": { "name": "opensky_status", "arguments": { "diagnostics": true } }
            }),
        )
        .expect("status reply");
        assert_eq!(status["result"]["isError"], false);
        let st_json: Value =
            serde_json::from_str(status["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap();
        assert_eq!(st_json["backend"], "rust-c2");
        assert!(st_json["diagnostics"]["displays"].is_array());

        let dry = handle_rpc_message(
            &state,
            &json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {
                    "name": "opensky_act",
                    "arguments": {
                        "dryRun": true,
                        "steps": [{ "action": "click", "x": 100, "y": 100, "effect": "delete" }]
                    }
                }
            }),
        )
        .expect("dryRun reply");
        assert_eq!(dry["result"]["isError"], false);
        let dry_json: Value =
            serde_json::from_str(dry["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(dry_json["dryRun"], true);
        assert_eq!(dry_json["steps"][0]["needsApproval"], true);

        let denied = handle_rpc_message(
            &state,
            &json!({
                "jsonrpc": "2.0",
                "id": 6,
                "method": "tools/call",
                "params": {
                    "name": "opensky_act",
                    "arguments": {
                        "dryRun": false,
                        "steps": [{ "action": "click", "x": 100, "y": 100, "effect": "delete" }]
                    }
                }
            }),
        )
        .expect("denied reply");
        assert_eq!(denied["result"]["isError"], true);
        let den_json: Value =
            serde_json::from_str(denied["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(den_json["kind"], "approval_required");

        let unknown_tool = handle_rpc_message(
            &state,
            &json!({
                "jsonrpc": "2.0",
                "id": 7,
                "method": "tools/call",
                "params": { "name": "nope", "arguments": {} }
            }),
        )
        .expect("unknown tool reply");
        assert_eq!(unknown_tool["error"]["code"], -32601);

        let unknown_method = handle_rpc_message(
            &state,
            &json!({ "jsonrpc": "2.0", "id": 8, "method": "foo/bar" }),
        )
        .expect("unknown method reply");
        assert_eq!(unknown_method["error"]["code"], -32601);

        let stopped = handle_rpc_message(
            &state,
            &json!({
                "jsonrpc": "2.0",
                "id": 9,
                "method": "tools/call",
                "params": { "name": "opensky_stop", "arguments": {} }
            }),
        )
        .expect("stop reply");
        assert_eq!(stopped["result"]["isError"], false);

        // Oversized stdio line is rejected without exhausting memory, and next line still succeeds
        let input = format!("{}\n{{\"jsonrpc\":\"2.0\",\"id\":10,\"method\":\"ping\"}}\n", "x".repeat(64));
        let mut cursor = io::Cursor::new(input.into_bytes());
        assert_eq!(read_bounded_line(&mut cursor, 32).unwrap(), Some(Err(())));
        let next = read_bounded_line(&mut cursor, 128).unwrap().unwrap().unwrap();
        assert!(next.contains("\"id\":10"));

        // Oversized and malformed lines handled safely without panic
        let huge = "x".repeat(MAX_RPC_LINE_BYTES + 16);
        let err_big = handle_rpc_line(&state, &huge).expect("oversized reply");
        assert_eq!(err_big["error"]["code"], -32600);
        let err_bad = handle_rpc_line(&state, "{not-json").expect("parse error reply");
        assert_eq!(err_bad["error"]["code"], -32700);
        assert!(handle_rpc_line(&state, "   ").is_none());
    }
}
