const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { setTimeout: delay } = require("node:timers/promises");
const { version } = require("../../package.json");
const { tool } = require("../commands");
const { normalizeSessionId } = require("../runtime/session-manager");

const PROTOCOL_VERSION = "2024-11-05";
const ENV_FLAGS = [
  "OPENROUTER_API_KEY",
  "AI_GATEWAY_API_KEY",
  "OPENCODE_API_KEY",
  "OPENSKY_CUSTOM_BASE_URL",
  "OPENSKY_CUSTOM_API_KEY",
  "OPENSKY_OLLAMA_PORT",
];

const SYSTEM_ENV_ALLOWLIST = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOME",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMDATA",
  "XDG_CONFIG_HOME",
  "XDG_RUNTIME_DIR",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "DBUS_SESSION_BUS_ADDRESS",
  "HYPRLAND_INSTANCE_SIGNATURE",
  "LANG",
  "LC_ALL",
  "TZ",
  "NODE_EXTRA_CA_CERTS",
  "OPENSKY_MODEL",
]);

const PROVIDER_ENV_KEYS = {
  openrouter: ["OPENROUTER_API_KEY"],
  vercel: ["AI_GATEWAY_API_KEY"],
  opencode: ["OPENCODE_API_KEY"],
  custom: ["OPENSKY_CUSTOM_BASE_URL", "OPENSKY_CUSTOM_API_KEY"],
  ollama: ["OPENSKY_OLLAMA_PORT"],
  chatgpt: [],
};

function defaultGuiPath(platform = process.platform, env = process.env) {
  if (env.OPENSKY_GUI_PATH) return env.OPENSKY_GUI_PATH;
  if (platform === "win32") {
    const localAppData =
      env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "Programs", "opensky", "Opensky.exe");
  }
  if (platform === "darwin") {
    return "/Applications/Opensky.app/Contents/MacOS/Opensky";
  }
  return "opensky";
}

function defaultNativePath(platform = process.platform, env = process.env) {
  if (env.OPENSKY_NATIVE_PATH) return env.OPENSKY_NATIVE_PATH;
  if (platform === "win32") {
    const localAppData =
      env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const installed = path.join(
      localAppData,
      "Programs",
      "opensky",
      "opensky-native.exe",
    );
    const candidates = [
      path.resolve(
        __dirname,
        "../../src-tauri/target/x86_64-pc-windows-gnu/release/opensky-native.exe",
      ),
      path.resolve(
        __dirname,
        "../../src-tauri/target/release/opensky-native.exe",
      ),
      installed,
    ];
    return candidates.find((p) => fs.existsSync(p)) || installed;
  }
  return "opensky-native";
}

function defaultBridgeFile(platform = process.platform, env = process.env) {
  if (env.OPENSKY_BRIDGE_FILE) return env.OPENSKY_BRIDGE_FILE;
  if (platform === "win32") {
    const appData =
      env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "Opensky", "mcp-bridge.json");
  }
  if (platform === "darwin") {
    return path.join(
      os.homedir(),
      "Library",
      "Application Support",
      "Opensky",
      "mcp-bridge.json",
    );
  }
  return path.join(
    env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
    "Opensky",
    "mcp-bridge.json",
  );
}

function defaultDaemonFile(platform = process.platform, env = process.env) {
  if (env.OPENSKY_DAEMON_FILE) return env.OPENSKY_DAEMON_FILE;
  if (platform === "win32") {
    const appData =
      env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "Opensky", "native-daemon.json");
  }
  return path.join(
    env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
    "Opensky",
    "native-daemon.json",
  );
}

function readBridgeInfo(bridgeFile) {
  try {
    if (!fs.existsSync(bridgeFile)) return null;
    const data = JSON.parse(fs.readFileSync(bridgeFile, "utf8"));
    if (
      typeof data?.port !== "number" ||
      data.port <= 0 ||
      typeof data?.token !== "string" ||
      !data.token
    ) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

function requestBridge(
  info,
  method,
  route,
  body = null,
  timeoutMs = 10000,
  sessionId = null,
) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        host: "127.0.0.1",
        port: info.port,
        path: route,
        method,
        headers: {
          Authorization: "Bearer " + info.token,
          ...(sessionId ? { "X-Opensky-Session": sessionId } : {}),
          ...(payload !== null
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              }
            : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({ status: res.statusCode, data: JSON.parse(raw) });
          } catch {
            reject(Error("Invalid JSON response from Opensky GUI bridge."));
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(Error("Timed out talking to Opensky GUI bridge."));
    });
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function liveBridge(bridgeFile) {
  const info = readBridgeInfo(bridgeFile);
  if (!info) return null;
  try {
    const res = await requestBridge(info, "GET", "/status", null, 2500);
    if (res.status === 200 && res.data?.ok) {
      return { info, status: res.data };
    }
  } catch {}
  return null;
}

async function liveDaemon(daemonFile) {
  const info = readBridgeInfo(daemonFile);
  if (!info) return null;
  try {
    const res = await requestBridge(info, "GET", "/status", null, 2500);
    if (res.status === 200 && res.data?.ok) {
      return { info, status: res.data };
    }
  } catch {}
  return null;
}

function envSummary(env = process.env) {
  return Object.fromEntries(
    ENV_FLAGS.map((name) => [name, Boolean(env[name])]),
  );
}

function buildCliEnv(env = process.env, provider) {
  const providerKeys = new Set(
    provider && Object.hasOwn(PROVIDER_ENV_KEYS, provider)
      ? PROVIDER_ENV_KEYS[provider]
      : ENV_FLAGS,
  );
  const out = {};
  for (const [key, value] of Object.entries(env || {})) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (SYSTEM_ENV_ALLOWLIST.has(upper) || providerKeys.has(upper)) {
      out[key] = value;
    }
  }
  return out;
}

function runCliProcess(
  {
    requests,
    provider,
    model,
    slow = false,
    timeoutMs = 90000,
    cliPath = path.resolve(__dirname, "../../bin/opensky-cli.js"),
  },
  env = process.env,
) {
  return new Promise((resolve) => {
    const args = [cliPath, "--json", "--stdin-json", "--external"];
    if (provider) args.push("--provider", provider);
    if (model) args.push("--model", model);
    if (slow) args.push("--slow");

    const child = spawn(process.execPath, args, {
      env: buildCliEnv(env, provider),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));

    child.on("close", (code) => {
      clearTimeout(timer);
      const events = [];
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          events.push(JSON.parse(trimmed));
        } catch {
          events.push({ type: "raw", text: trimmed });
        }
      }
      const results = events.filter(
        (e) => e.type === "done" || e.type === "error",
      );
      const actions = events.filter((e) => e.type === "action");
      const marks = events.filter((e) => e.type === "mark");
      resolve({
        ok: !timedOut && code === 0,
        exitCode: code,
        timedOut,
        results,
        actions,
        marks,
        events,
        stderr: stderr.trim(),
      });
    });

    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        exitCode: 1,
        timedOut: false,
        results: [],
        actions: [],
        marks: [],
        events: [],
        stderr: error.message,
      });
    });

    child.stdin.end(requests.map((r) => JSON.stringify(r)).join("\n") + "\n");
  });
}

const TOOLS = [
  {
    name: "opensky_status",
    description:
      "Inspect local Opensky desktop GUI status, installed paths, active provider/model, and configured API key env flags (never reveals key values). Pass diagnostics=true for structured elevation/UIPI, display/DPI, UIA worker latency, input monitor, and saved workflow info.",
    inputSchema: {
      type: "object",
      properties: {
        diagnostics: {
          type: "boolean",
          description:
            "Include structured machine diagnostics (elevation/UIPI, displays/DPI, UIA worker latency, input monitor, saved workflows).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "opensky_gui_launch",
    description:
      "Ensure the Opensky desktop GUI application is running and its local control bridge is ready for opensky_gui_send.",
    inputSchema: {
      type: "object",
      properties: {
        waitMs: {
          type: "number",
          description:
            "Maximum milliseconds to wait for the GUI bridge after launching (default 15000).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "opensky_gui_send",
    description:
      "Send a desktop control instruction, natural-language task, numbered command ('show numbers', 'click 2'), or saved workflow command to the Opensky Desktop GUI. Preserves all visual confirmation dialogs and safety checks.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description:
            "Exact Opensky prompt or built-in command (e.g. 'open downloads', 'scroll down', 'show numbers', 'point to the Search button', or a short task).",
        },
        autoLaunch: {
          type: "boolean",
          description:
            "Launch Opensky GUI automatically if it is not running yet (default true).",
        },
        waitMs: {
          type: "number",
          description:
            "Milliseconds to wait for completion (0 = fire and forget; default 60000; max 300000).",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
  {
    name: "opensky_act",
    description:
      "Execute validated desktop steps directly in the Opensky GUI without an extra internal model turn, while preserving full Guard safety checks and approval popups. Click steps may target a controlId returned by opensky_observe(includeControls=true) with optional headless=true (direct UIA pattern invocation falling back to pointer click), sourceFrameId verification, and dryRun resolution. Responses include structured outcome ('confirmed' | 'unverified' | 'failed') and verification flags.",
    inputSchema: {
      type: "object",
      properties: {
        steps: tool.parameters.properties.steps,
        autoLaunch: {
          type: "boolean",
          description:
            "Launch Opensky GUI automatically if it is not running yet (default true).",
        },
        waitMs: {
          type: "number",
          description:
            "Milliseconds to wait for completion (0 = return taskId immediately; default 30000; max 300000).",
        },
        includeImage: {
          type: "boolean",
          description:
            "Include a post-execution JPEG desktop screenshot in the MCP response (default false).",
        },
        includeControls: {
          type: "boolean",
          description:
            "Return post-action sanitized UIA controls and a fresh controlsLeaseId directly in the opensky_act response to skip a follow-up observe call (default false).",
        },
        compactControls: {
          type: "boolean",
          description:
            "Include token-compact single-line digest (controlsCompact) when includeControls is true.",
        },
        diffControls: {
          type: "boolean",
          description:
            "Include semantic control diff (controlsDiff) against the session's previous observation when includeControls is true.",
        },
        controlQuery: {
          type: "string",
          description:
            "Optional semantic filter (AND tokens, e.g. 'role:btn save') applied to returned post-action controls without invalidating leased controlId handles.",
        },
        dryRun: {
          type: "boolean",
          description:
            "Validate and analyze steps (normalized values, coordinate mapping, approval requirements, warnings) without capturing the screen, sending input, or pre-approving actions (default false).",
        },
        sourceFrameId: {
          type: "integer",
          minimum: 1,
          description:
            "Optional frameId returned by an earlier opensky_observe or opensky_act call. If the frame was evicted, cancelled, or expired (>15s), execution pauses instead of acting on stale visuals.",
        },
        controlsLeaseId: {
          type: "integer",
          minimum: 1,
          description:
            "Optional controlsLeaseId returned by an earlier opensky_observe call to bind controlId handles to that exact observation.",
        },
        sessionId: {
          type: "string",
          description:
            "Optional client session identifier (1-64 chars: letters, digits, '.', '_', '-') to isolate frame rings and control leases across concurrent MCP clients.",
        },
      },
      required: ["steps"],
      additionalProperties: false,
    },
  },
  {
    name: "opensky_task_status",
    description:
      "Check status and result of a GUI task by numeric taskId returned by opensky_gui_send or opensky_act.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "integer",
          minimum: 1,
          description: "Numeric taskId to inspect.",
        },
        autoLaunch: {
          type: "boolean",
          description:
            "Launch Opensky GUI automatically if it is not running yet (default false).",
        },
        sessionId: {
          type: "string",
          description:
            "Optional client session identifier to scope task status inspection.",
        },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    name: "opensky_tasks",
    description:
      "List recent Opensky GUI tasks and their current statuses (newest first).",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "Maximum tasks to return (default 20).",
        },
        autoLaunch: {
          type: "boolean",
          description:
            "Launch Opensky GUI automatically if it is not running yet (default false).",
        },
        sessionId: {
          type: "string",
          description:
            "Optional client session identifier to filter listed tasks.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "opensky_cli_run",
    description:
      "Run headless opensky-cli commands without opening the GUI window. Best for instant local shortcuts ('open downloads', 'scroll down', 'type ...', 'press ...'), read-only screen QA ('what is on screen?'), or two-step click-then-type flows.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Single request or built-in command to run.",
        },
        requests: {
          type: "array",
          items: { type: "string" },
          description:
            "Multiple sequential requests (e.g. ['click the search input', 'type hello', 'press enter']). Mutually exclusive with text.",
        },
        provider: {
          type: "string",
          enum: [
            "openrouter",
            "vercel",
            "custom",
            "opencode",
            "ollama",
            "chatgpt",
          ],
          description: "Optional model provider override.",
        },
        model: {
          type: "string",
          description:
            "Optional model ID override (required when provider='custom').",
        },
        slow: {
          type: "boolean",
          description: "Move pointer slowly (default false).",
        },
        timeoutMs: {
          type: "number",
          description: "Subprocess timeout in milliseconds (default 90000).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "opensky_stop",
    description:
      "Immediately stop any active Opensky GUI task, release held input, and cancel pending operations. Pass scope='session' with sessionId to clear only that session.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Optional session identifier to scope the stop request.",
        },
        scope: {
          type: "string",
          enum: ["session", "all"],
          description:
            "Stop only the given session ('session') or halt globally ('all').",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "opensky_observe",
    description:
      "Capture a desktop screenshot along with the currently active foreground app, display bounds, and cursor position without running an AI turn. Set autoLaunch=true to start Opensky GUI if it is not running, or includeControls=true to return sanitized interactive UIA controls with short controlId handles (works with includeImage=true or includeImage=false).",
    inputSchema: {
      type: "object",
      properties: {
        autoLaunch: {
          type: "boolean",
          description:
            "Automatically launch Opensky GUI if it is not running (default false).",
        },
        includeImage: {
          type: "boolean",
          description:
            "Include the JPEG desktop screenshot as an MCP image content block (default true).",
        },
        includeControls: {
          type: "boolean",
          description:
            "Include sanitized interactive UIA controls with short controlId handles (default false). Works with includeImage=true or includeImage=false.",
        },
        includeOcrText: {
          type: "boolean",
          description:
            "Run local zero-cost Windows WinRT OCR to return normalized 0-1000 text boxes (ocrText) for custom-drawn canvas apps where UIA controls are sparse.",
        },
        includeWindows: {
          type: "boolean",
          description:
            "Include z-ordered visible top-level windows (excluding DWM-cloaked and own windows, with password manager titles redacted).",
        },
        controlsMode: {
          type: "string",
          enum: ["interactive", "skeleton"],
          description:
            "Control scan mode when includeControls=true: 'interactive' (default) returns actionable controls, 'skeleton' returns top-level named containers with childCount for subtree drill-down.",
        },
        controlRootId: {
          type: "string",
          description:
            "Optional container/control handle (e.g. 'c2') from a previous skeleton/interactive observe to drill into its subtree. Requires includeControls=true.",
        },
        controlQuery: {
          type: "string",
          description:
            "Optional semantic filter (AND tokens, e.g. 'role:btn save' or 'role:chk state:checked') applied to returned controls without invalidating their leased controlId handles.",
        },
        region: {
          type: "object",
          description:
            "Optional normalized crop region (0-1000) to capture a PNG zoom or run 1:1 physical ROI OCR without replacing the full-screen guard baseline. Requires includeImage=true or includeOcrText=true.",
          required: ["x", "y", "w", "h"],
          properties: {
            x: { type: "number", minimum: 0, maximum: 1000 },
            y: { type: "number", minimum: 0, maximum: 1000 },
            w: { type: "number", minimum: 0, maximum: 1000 },
            h: { type: "number", minimum: 0, maximum: 1000 },
          },
          additionalProperties: false,
        },
        controlsLeaseId: {
          type: "integer",
          minimum: 1,
          description:
            "Optional controlsLeaseId returned by an earlier opensky_observe call to bind controlRootId drill-down to that exact observation.",
        },
        compactControls: {
          type: "boolean",
          description:
            "Include a token-compact single-line digest (controlsCompact) alongside structured controls when includeControls is true.",
        },
        diffControls: {
          type: "boolean",
          description:
            "Include semantic control diff (added, removed, changed, unchangedCount) against the session's previous observation when includeControls is true.",
        },
        annotate: {
          type: "boolean",
          description:
            "Overlay numbered Set-of-Mark bounding boxes (1..64) onto the full-frame screenshot matching c1..c64 (supported on Electron Windows GDI and rust-c2 backends). Clean unannotated frames remain in the guard/frame ring.",
        },
        waitFor: {
          type: "object",
          description:
            "Optional epoch-fenced polling condition (routes to POST /wait_for) to wait until activeApp, controlName, ocrText, and/or visualChange matches (or timeout/stop occurs) before returning the observation.",
          properties: {
            activeApp: {
              type: "string",
              description: "Case-insensitive substring expected in activeApp.",
            },
            controlName: {
              type: "string",
              description:
                "Case-insensitive substring expected in a UIA control name.",
            },
            controlQuery: {
              type: "string",
              description:
                "Semantic UIA filter (e.g. 'role:chk state:checked auto' or 'role:btn Save') expected to match at least one control.",
            },
            ocrText: {
              type: "string",
              description:
                "Case-insensitive substring expected in local WinRT OCR text.",
            },
            visualChange: {
              type: "boolean",
              description:
                "Wait until screen content changes from sourceFrameId (or the first polled frame).",
            },
            sourceFrameId: {
              type: "integer",
              minimum: 1,
              description:
                "Optional baseline frameId for visualChange comparison.",
            },
            timeoutMs: {
              type: "integer",
              minimum: 100,
              maximum: 15000,
              description:
                "Maximum wait time in milliseconds (default 5000, max 15000).",
            },
            pollMs: {
              type: "integer",
              minimum: 50,
              maximum: 1000,
              description:
                "Polling interval in milliseconds (default 150, range 50-1000).",
            },
          },
          additionalProperties: false,
        },
        sessionId: {
          type: "string",
          description:
            "Optional client session identifier (1-64 chars: letters, digits, '.', '_', '-') to isolate frame rings and control leases across concurrent MCP clients.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "opensky_app_notes",
    description:
      "Manage persistent per-app short reference hints (sanitized against prompt injection and secrets) injected into live turn context.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "add", "remove", "clear"],
          description: "Operation to perform (default list).",
        },
        app: {
          type: "string",
          description: "Target app name (e.g. 'lceda-pro', 'qq', 'chrome').",
        },
        note: {
          type: "string",
          description:
            "Single-line note text for action='add' (max 200 chars).",
        },
        index: {
          type: "integer",
          minimum: 1,
          description: "1-based note index for action='remove'.",
        },
        autoLaunch: {
          type: "boolean",
          description:
            "Launch Opensky GUI automatically if it is not running yet (default false).",
        },
      },
      additionalProperties: false,
    },
  },
];

function createHandlers({
  env = process.env,
  platform = process.platform,
  guiPath = defaultGuiPath(platform, env),
  bridgeFile = defaultBridgeFile(platform, env),
  cliPath = path.resolve(__dirname, "../../bin/opensky-cli.js"),
  spawnGui = (exe, args) => {
    const child = spawn(exe, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    child.on("error", () => {});
    child.unref();
    return child;
  },
  runCli = runCliProcess,
  sessionId: defaultSessionId = null,
  backend = env.OPENSKY_BACKEND || "electron",
  daemonFile = defaultDaemonFile(platform, env),
  nativePath = defaultNativePath(platform, env),
  spawnDaemon = (exe, args) => {
    const child = spawn(exe, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
    return child;
  },
} = {}) {
  const normalizedDefaultSession = normalizeSessionId(defaultSessionId);
  const useRustDaemon = String(backend).toLowerCase() === "rust-c2";

  async function liveEndpoint() {
    return useRustDaemon ? liveDaemon(daemonFile) : liveBridge(bridgeFile);
  }

  async function launchAndWait(waitMs = 15000) {
    const existing = await liveEndpoint();
    if (existing) return { launched: false, ...existing };
    if (useRustDaemon) {
      if (path.isAbsolute(nativePath) && !fs.existsSync(nativePath)) {
        throw Error(`Rust C2 executable not found at ${nativePath}`);
      }
      spawnDaemon(nativePath, ["--daemon"]);
      const deadline = Date.now() + Math.max(1000, Math.min(60000, waitMs));
      while (Date.now() < deadline) {
        await delay(150);
        const ready = await liveDaemon(daemonFile);
        if (ready) return { launched: true, ...ready };
      }
      throw Error(
        `Rust C2 daemon did not expose ${daemonFile} before timeout.`,
      );
    }
    if (path.isAbsolute(guiPath) && !fs.existsSync(guiPath)) {
      throw Error(`Opensky GUI executable not found at ${guiPath}`);
    }
    spawnGui(guiPath, []);
    const deadline = Date.now() + Math.max(1000, Math.min(60000, waitMs));
    while (Date.now() < deadline) {
      await delay(250);
      const ready = await liveBridge(bridgeFile);
      if (ready) return { launched: true, ...ready };
    }
    throw Error(
      "Opensky GUI did not expose its local bridge before timeout. Ensure Opensky is running and not blocked by a modal dialog.",
    );
  }

  async function ensureBridge(autoLaunch) {
    const existing = await liveEndpoint();
    if (existing) return { bridge: existing, launched: false };
    if (!autoLaunch) {
      throw Error(
        useRustDaemon
          ? `Rust C2 daemon is not running (expected ${daemonFile}). Start it with opensky_gui_launch or pass autoLaunch=true.`
          : "Opensky GUI is not running. Start it with opensky_gui_launch or pass autoLaunch=true.",
      );
    }
    const started = await launchAndWait(15000);
    return {
      bridge: { info: started.info, status: started.status },
      launched: started.launched,
    };
  }

  function extractImageResult(payload, includeImage) {
    const { imageDataUrl, ...rest } = payload;
    if (includeImage && typeof imageDataUrl === "string") {
      const match =
        /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(
          imageDataUrl.trim(),
        );
      if (match) {
        return {
          ...rest,
          _mcpImage: { mimeType: match[1], data: match[2] },
        };
      }
    }
    return rest;
  }

  return {
    async opensky_status({ diagnostics = false } = {}) {
      const bridge = await liveEndpoint();
      const rustDaemonRunning = useRustDaemon
        ? Boolean(bridge)
        : Boolean(await liveDaemon(daemonFile));
      let diag = null;
      if (diagnostics) {
        if (bridge) {
          try {
            const res = await requestBridge(
              bridge.info,
              "GET",
              "/status?diagnostics=true",
              null,
              5000,
            );
            diag = res.data?.diagnostics ?? null;
          } catch {}
        } else {
          diag = {
            platform,
            elevated: null,
            bridgeRunning: false,
          };
        }
        if (diag && typeof diag === "object") {
          diag = { ...diag, rustDaemonRunning };
        }
      }
      return {
        guiInstalled: path.isAbsolute(guiPath) ? fs.existsSync(guiPath) : true,
        guiPath,
        guiRunning: Boolean(bridge),
        guiState: bridge?.status || null,
        backend: useRustDaemon ? "rust-c2" : "electron",
        rustDaemonRunning,
        cliInstalled: fs.existsSync(cliPath),
        cliEntry: cliPath,
        envConfigured: envSummary(env),
        ...(diagnostics ? { diagnostics: diag } : {}),
      };
    },
    async opensky_gui_launch({ waitMs = 15000 } = {}) {
      const res = await launchAndWait(waitMs);
      return {
        ok: true,
        launched: res.launched,
        guiPath,
        status: res.status,
      };
    },
    async opensky_gui_send({
      text,
      autoLaunch = true,
      waitMs = 60000,
      sessionId = null,
    } = {}) {
      if (typeof text !== "string" || !text.trim()) {
        throw Error("text must be a non-empty string.");
      }
      const activeSession =
        normalizeSessionId(sessionId) ?? normalizedDefaultSession;
      const { bridge, launched } = await ensureBridge(autoLaunch);
      const timeout =
        typeof waitMs === "number" && Number.isFinite(waitMs)
          ? Math.max(0, Math.min(300000, waitMs))
          : 60000;
      const res = await requestBridge(
        bridge.info,
        "POST",
        "/run",
        { text: text.trim(), waitMs: timeout },
        timeout + 5000,
        activeSession,
      );
      return { launched, httpStatus: res.status, ...res.data };
    },
    async opensky_act({
      steps,
      autoLaunch = true,
      waitMs = 30000,
      includeImage = false,
      includeControls = false,
      compactControls = false,
      diffControls = false,
      controlQuery = null,
      dryRun = false,
      sourceFrameId = null,
      controlsLeaseId = null,
      sessionId = null,
    } = {}) {
      if (!Array.isArray(steps) || !steps.length) {
        throw Error("steps must be a non-empty array.");
      }
      if (
        sourceFrameId != null &&
        (!Number.isInteger(sourceFrameId) || sourceFrameId < 1)
      ) {
        throw Error("sourceFrameId must be a positive integer.");
      }
      if (
        controlsLeaseId != null &&
        (!Number.isInteger(controlsLeaseId) || controlsLeaseId < 1)
      ) {
        throw Error("controlsLeaseId must be a positive integer.");
      }
      const activeSession =
        normalizeSessionId(sessionId) ?? normalizedDefaultSession;
      const { bridge, launched } = await ensureBridge(autoLaunch);
      const timeout =
        typeof waitMs === "number" && Number.isFinite(waitMs)
          ? Math.max(0, Math.min(300000, waitMs))
          : 30000;
      const wantImage = Boolean(includeImage) && !dryRun;
      const res = await requestBridge(
        bridge.info,
        "POST",
        "/act",
        {
          steps,
          waitMs: timeout,
          includeImage: wantImage,
          ...(!dryRun && includeControls ? { includeControls: true } : {}),
          ...(!dryRun && compactControls ? { compactControls: true } : {}),
          ...(!dryRun && diffControls ? { diffControls: true } : {}),
          ...(!dryRun && typeof controlQuery === "string" && controlQuery.trim()
            ? { controlQuery: controlQuery.trim() }
            : {}),
          dryRun: Boolean(dryRun),
          ...(sourceFrameId != null ? { sourceFrameId } : {}),
          ...(controlsLeaseId != null ? { controlsLeaseId } : {}),
        },
        timeout + 5000,
        activeSession,
      );
      return extractImageResult(
        { launched, httpStatus: res.status, ...res.data },
        wantImage,
      );
    },
    async opensky_task_status({
      taskId,
      autoLaunch = false,
      sessionId = null,
    } = {}) {
      if (!Number.isInteger(taskId) || taskId < 1) {
        throw Error("taskId must be a positive integer.");
      }
      const activeSession =
        normalizeSessionId(sessionId) ?? normalizedDefaultSession;
      const { bridge, launched } = await ensureBridge(autoLaunch);
      const res = await requestBridge(
        bridge.info,
        "GET",
        `/tasks/${taskId}`,
        null,
        10000,
        activeSession,
      );
      return { launched, httpStatus: res.status, ...res.data };
    },
    async opensky_tasks({
      limit = 20,
      autoLaunch = false,
      sessionId = null,
    } = {}) {
      if (
        limit != null &&
        (!Number.isInteger(limit) || limit < 1 || limit > 50)
      ) {
        throw Error("limit must be an integer between 1 and 50.");
      }
      const activeSession =
        normalizeSessionId(sessionId) ?? normalizedDefaultSession;
      const { bridge, launched } = await ensureBridge(autoLaunch);
      const res = await requestBridge(
        bridge.info,
        "GET",
        `/tasks?limit=${limit ?? 20}`,
        null,
        10000,
        activeSession,
      );
      return { launched, httpStatus: res.status, ...res.data };
    },
    async opensky_cli_run({
      text,
      requests,
      provider,
      model,
      slow = false,
      timeoutMs = 90000,
    } = {}) {
      const hasText = typeof text === "string" && text.trim().length > 0;
      const hasRequests = Array.isArray(requests) && requests.length > 0;
      if (hasText && hasRequests) {
        throw Error("Provide either text or requests, not both.");
      }
      const list = Array.isArray(requests)
        ? requests.map((s) => String(s).trim()).filter(Boolean)
        : hasText
          ? [text.trim()]
          : [];
      if (!list.length) {
        throw Error("Provide either a non-empty text or requests array.");
      }
      return runCli(
        {
          requests: list,
          provider,
          model,
          slow: Boolean(slow),
          timeoutMs:
            typeof timeoutMs === "number" && Number.isFinite(timeoutMs)
              ? Math.max(1000, Math.min(300000, timeoutMs))
              : 90000,
          cliPath,
        },
        env,
      );
    },
    async opensky_stop({ sessionId = null, scope = null } = {}) {
      const bridge = await liveEndpoint();
      if (bridge) {
        const body = {};
        if (scope === "session" || scope === "all") body.scope = scope;
        if (sessionId) body.sessionId = sessionId;
        const sid = sessionId || normalizedDefaultSession || null;
        const res = await requestBridge(
          bridge.info,
          "POST",
          "/stop",
          body,
          5000,
          sid,
        );
        return { ok: true, method: "bridge", ...res.data };
      }
      if (!path.isAbsolute(guiPath) || fs.existsSync(guiPath)) {
        spawnGui(guiPath, ["--stop"]);
        return { ok: true, method: "argv-stop", stopped: true };
      }
      return { ok: true, method: "noop", stopped: false };
    },
    async opensky_observe({
      autoLaunch = false,
      includeImage = true,
      includeControls = false,
      includeOcrText = false,
      includeWindows = false,
      controlsMode = "interactive",
      controlRootId = null,
      controlQuery = null,
      controlsLeaseId = null,
      compactControls = false,
      diffControls = false,
      annotate = false,
      waitFor = null,
      region = null,
      sessionId = null,
    } = {}) {
      if (waitFor != null) {
        if (typeof waitFor !== "object" || Array.isArray(waitFor)) {
          throw Error("waitFor must be an object.");
        }
        const hasApp =
          typeof waitFor.activeApp === "string" &&
          waitFor.activeApp.trim().length > 0;
        const hasControl =
          typeof waitFor.controlName === "string" &&
          waitFor.controlName.trim().length > 0;
        const hasControlQuery =
          typeof waitFor.controlQuery === "string" &&
          waitFor.controlQuery.trim().length > 0;
        const hasOcr =
          typeof waitFor.ocrText === "string" &&
          waitFor.ocrText.trim().length > 0;
        const hasVisual = waitFor.visualChange === true;
        if (
          !hasApp &&
          !hasControl &&
          !hasControlQuery &&
          !hasOcr &&
          !hasVisual
        ) {
          throw Error(
            "waitFor requires at least one condition (activeApp, controlName, controlQuery, ocrText, or visualChange).",
          );
        }
        if (
          waitFor.sourceFrameId != null &&
          (!Number.isInteger(waitFor.sourceFrameId) ||
            waitFor.sourceFrameId < 1)
        ) {
          throw Error("waitFor.sourceFrameId must be a positive integer.");
        }
        if (
          waitFor.timeoutMs != null &&
          (!Number.isFinite(waitFor.timeoutMs) ||
            waitFor.timeoutMs < 100 ||
            waitFor.timeoutMs > 15000)
        ) {
          throw Error("waitFor.timeoutMs must be between 100 and 15000.");
        }
        if (
          waitFor.pollMs != null &&
          (!Number.isFinite(waitFor.pollMs) ||
            waitFor.pollMs < 50 ||
            waitFor.pollMs > 1000)
        ) {
          throw Error("waitFor.pollMs must be between 50 and 1000.");
        }
      }
      if (region != null) {
        if (!includeImage && !includeOcrText) {
          throw Error(
            "region requires includeImage=true or includeOcrText=true.",
          );
        }
        if (
          typeof region !== "object" ||
          Array.isArray(region) ||
          ![region.x, region.y, region.w, region.h].every((n) =>
            Number.isFinite(n),
          ) ||
          region.x < 0 ||
          region.y < 0 ||
          region.w <= 0 ||
          region.h <= 0 ||
          region.x + region.w > 1000 ||
          region.y + region.h > 1000
        ) {
          throw Error("Invalid observe region.");
        }
      }
      if (!["interactive", "skeleton"].includes(controlsMode)) {
        throw Error("Invalid controlsMode.");
      }
      if (controlRootId != null) {
        if (!includeControls) {
          throw Error("controlRootId requires includeControls=true.");
        }
        if (
          typeof controlRootId !== "string" ||
          !/^c[1-9]\d{0,3}$/.test(controlRootId)
        ) {
          throw Error("Invalid controlRootId.");
        }
      }
      if (
        controlsLeaseId != null &&
        (!Number.isInteger(controlsLeaseId) || controlsLeaseId < 1)
      ) {
        throw Error("Invalid controlsLeaseId.");
      }
      const activeSession =
        normalizeSessionId(sessionId) ?? normalizedDefaultSession;
      if (waitFor != null) {
        const { bridge, launched } = await ensureBridge(autoLaunch);
        const waitTimeout =
          typeof waitFor.timeoutMs === "number" &&
          Number.isFinite(waitFor.timeoutMs)
            ? waitFor.timeoutMs
            : 5000;
        const res = await requestBridge(
          bridge.info,
          "POST",
          "/wait_for",
          {
            waitFor,
            includeImage: Boolean(includeImage),
            includeControls: Boolean(includeControls),
            includeOcrText: Boolean(includeOcrText),
            includeWindows: Boolean(includeWindows),
            controlsMode,
            ...(controlRootId != null ? { controlRootId } : {}),
            ...(typeof controlQuery === "string" && controlQuery.trim()
              ? { controlQuery: controlQuery.trim() }
              : {}),
            ...(controlsLeaseId != null ? { controlsLeaseId } : {}),
            compactControls: Boolean(compactControls),
            diffControls: Boolean(diffControls),
            annotate: Boolean(annotate),
            ...(region ? { region } : {}),
          },
          waitTimeout + 10000,
          activeSession,
        );
        const data = res.data || {};
        if (res.status !== 200 || data.ok === false) {
          return { ok: false, launched, httpStatus: res.status, ...data };
        }
        return extractImageResult(
          { ok: true, launched, ...data },
          Boolean(includeImage),
        );
      }
      const query = new URLSearchParams();
      if (!includeImage) query.set("image", "false");
      if (includeControls) query.set("controls", "true");
      if (includeOcrText) query.set("ocr", "true");
      if (includeWindows) query.set("windows", "true");
      if (controlsMode !== "interactive")
        query.set("controlsMode", controlsMode);
      if (controlRootId != null) query.set("controlRootId", controlRootId);
      if (typeof controlQuery === "string" && controlQuery.trim())
        query.set("controlQuery", controlQuery.trim());
      if (controlsLeaseId != null)
        query.set("controlsLeaseId", String(controlsLeaseId));
      if (compactControls) query.set("compactControls", "true");
      if (diffControls) query.set("diffControls", "true");
      if (annotate) query.set("annotate", "true");
      if (region) {
        query.set("x", String(region.x));
        query.set("y", String(region.y));
        query.set("w", String(region.w));
        query.set("h", String(region.h));
      }
      const route = query.size ? `/observe?${query.toString()}` : "/observe";
      const { bridge, launched } = await ensureBridge(autoLaunch);
      const res = await requestBridge(
        bridge.info,
        "GET",
        route,
        null,
        15000,
        activeSession,
      );
      const data = res.data || {};
      if (res.status !== 200 || data.ok === false) {
        return { ok: false, launched, httpStatus: res.status, ...data };
      }
      return extractImageResult(
        { ok: true, launched, ...data },
        Boolean(includeImage),
      );
    },
    async opensky_app_notes({
      action = "list",
      app,
      note,
      index,
      autoLaunch = false,
    } = {}) {
      const { bridge, launched } = await ensureBridge(autoLaunch);
      if (action === "list") {
        const qs =
          typeof app === "string" && app.trim()
            ? `?app=${encodeURIComponent(app.trim())}`
            : "";
        const res = await requestBridge(
          bridge.info,
          "GET",
          `/notes${qs}`,
          null,
          10000,
        );
        return { launched, httpStatus: res.status, ...res.data };
      }
      const res = await requestBridge(
        bridge.info,
        "POST",
        "/notes",
        { action, app, note, index },
        10000,
      );
      return { launched, httpStatus: res.status, ...res.data };
    },
  };
}

function createMcpServer(options = {}) {
  const handlers = createHandlers(options);

  async function handleMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
      return {
        jsonrpc: "2.0",
        id: msg?.id ?? null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }
    const { id, method, params } = msg;
    // Notifications have no id and expect no response.
    if (id === undefined) return null;

    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "opensky", version },
        },
      };
    }
    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }
    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    }
    if (method === "tools/call") {
      const name = params?.name;
      if (!Object.hasOwn(handlers, name)) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${name}` },
        };
      }
      try {
        const rawResult = await handlers[name](params?.arguments || {});
        const mcpImage = rawResult?._mcpImage;
        const result = mcpImage
          ? (() => {
              const copy = { ...rawResult };
              delete copy._mcpImage;
              return copy;
            })()
          : rawResult;
        const content = [
          { type: "text", text: JSON.stringify(result, null, 2) },
          ...(mcpImage
            ? [
                {
                  type: "image",
                  data: mcpImage.data,
                  mimeType: mcpImage.mimeType,
                },
              ]
            : []),
        ];
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content,
            isError: result?.ok === false,
          },
        };
      } catch (error) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  { ok: false, error: error?.message || String(error) },
                  null,
                  2,
                ),
              },
            ],
            isError: true,
          },
        };
      }
    }
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  function startStdio(stdin = process.stdin, stdout = process.stdout) {
    const rl = createInterface({ input: stdin, crlfDelay: Infinity });
    const write = (obj) => stdout.write(JSON.stringify(obj) + "\n");
    rl.on("line", async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        write({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        return;
      }
      const reply = await handleMessage(msg);
      if (reply) write(reply);
    });
    return rl;
  }

  return { handleMessage, startStdio, TOOLS, handlers };
}

module.exports = {
  TOOLS,
  buildCliEnv,
  createHandlers,
  createMcpServer,
  defaultBridgeFile,
  defaultDaemonFile,
  defaultGuiPath,
  defaultNativePath,
  runCliProcess,
};
