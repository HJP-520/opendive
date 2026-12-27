const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const {
  createMcpServer,
  defaultDaemonFile,
  defaultNativePath,
} = require("../app/headless/mcp");

function resolveNativeExe() {
  const candidates = [
    path.join(
      __dirname,
      "../src-tauri/target/x86_64-pc-windows-gnu/release/opensky-native.exe",
    ),
    path.join(__dirname, "../src-tauri/target/release/opensky-native.exe"),
    path.join(
      __dirname,
      "../src-tauri/target/x86_64-pc-windows-gnu/debug/opensky-native.exe",
    ),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

test("defaultNativePath honors OPENSKY_NATIVE_PATH and falls back cleanly", () => {
  assert.equal(
    defaultNativePath("win32", { OPENSKY_NATIVE_PATH: "D:\\my-native.exe" }),
    "D:\\my-native.exe",
  );
  assert.equal(defaultNativePath("linux", {}), "opensky-native");
  assert.match(
    defaultNativePath("win32", {
      LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local",
    }),
    /opensky-native\.exe$/i,
  );
});

test("rust-c2 autoLaunch spawns daemon and waits for readiness", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opendive-c2-launch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const daemonFile = path.join(dir, "native-daemon.json");
  const token = "b".repeat(64);
  let spawnedArgs = null;
  let server = null;

  const mcp = createMcpServer({
    backend: "rust-c2",
    daemonFile,
    nativePath: "opensky-native",
    env: {},
    spawnDaemon: (exe, args) => {
      spawnedArgs = { exe, args };
      server = http.createServer((req, res) => {
        if (req.headers.authorization !== `Bearer ${token}`) {
          res.writeHead(401);
          res.end(JSON.stringify({ ok: false }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            backend: "rust-c2",
            diagnostics: { backend: "rust-c2" },
          }),
        );
      });
      server.listen(0, "127.0.0.1", () => {
        fs.writeFileSync(
          daemonFile,
          JSON.stringify({ port: server.address().port, token }),
        );
      });
    },
  });
  t.after(() => server?.close());

  const launched = await mcp.handlers.opensky_gui_launch({ waitMs: 3000 });
  assert.equal(launched.ok, true);
  assert.equal(launched.launched, true);
  assert.deepEqual(spawnedArgs, { exe: "opensky-native", args: ["--daemon"] });

  const status = await mcp.handlers.opensky_status({ diagnostics: true });
  assert.equal(status.rustDaemonRunning, true);
});

test("defaultDaemonFile honors OPENSKY_DAEMON_FILE and APPDATA", () => {
  assert.equal(
    defaultDaemonFile("win32", { OPENSKY_DAEMON_FILE: "D:\\custom.json" }),
    "D:\\custom.json",
  );
  assert.match(
    defaultDaemonFile("win32", {
      APPDATA: "C:\\Users\\demo\\AppData\\Roaming",
    }),
    /Opensky[\\/]native-daemon\.json$/,
  );
});

test("MCP server routes rust-c2 backend calls to daemonFile with session headers", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opendive-rust-mcp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const daemonFile = path.join(dir, "native-daemon.json");
  const token = "a".repeat(64);
  const seen = [];

  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({
        method: req.method,
        url: req.url,
        session: req.headers["x-opensky-session"] || null,
        body: chunks.length
          ? JSON.parse(Buffer.concat(chunks).toString())
          : null,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url.startsWith("/status")) {
        res.end(
          JSON.stringify({
            ok: true,
            backend: "rust-c2",
            diagnostics: { backend: "rust-c2", displays: [{ id: 1 }] },
          }),
        );
        return;
      }
      if (req.url.startsWith("/observe")) {
        res.end(
          JSON.stringify({
            ok: true,
            backend: "rust-c2",
            frameId: 5,
            activeApp: "Demo",
          }),
        );
        return;
      }
      if (req.url.startsWith("/act")) {
        res.end(
          JSON.stringify({
            ok: true,
            dryRun: true,
            executed: false,
            taskId: 1,
          }),
        );
        return;
      }
      if (req.url.startsWith("/tasks")) {
        res.end(JSON.stringify({ ok: true, tasks: [{ id: 1 }] }));
        return;
      }
      if (req.url === "/wait_for") {
        res.end(
          JSON.stringify({
            ok: true,
            backend: "rust-c2",
            activeApp: "Demo",
            waitFor: {
              matched: true,
              reason: "matched",
              attempts: 1,
              elapsedMs: 1.2,
            },
          }),
        );
        return;
      }
      if (req.url === "/stop") {
        res.end(JSON.stringify({ ok: true, stopped: true }));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ ok: false }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();
  fs.writeFileSync(daemonFile, JSON.stringify({ port, token }));

  const mcp = createMcpServer({
    backend: "rust-c2",
    daemonFile,
    env: {},
  });
  const st = await mcp.handlers.opensky_status({ diagnostics: true });
  assert.equal(st.backend, "rust-c2");
  assert.equal(st.rustDaemonRunning, true);
  assert.equal(st.diagnostics.rustDaemonRunning, true);

  const obs = await mcp.handlers.opensky_observe({
    includeImage: false,
    sessionId: "client-r",
  });
  assert.equal(obs.ok, true);
  assert.equal(obs.frameId, 5);

  const act = await mcp.handlers.opensky_act({
    dryRun: true,
    steps: [{ action: "wait", effect: "none" }],
    sessionId: "client-r",
  });
  assert.equal(act.dryRun, true);

  const tasks = await mcp.handlers.opensky_tasks({ sessionId: "client-r" });
  assert.equal(tasks.tasks.length, 1);

  const wf = await mcp.handlers.opensky_observe({
    includeImage: false,
    waitFor: { activeApp: "demo", timeoutMs: 500, pollMs: 50 },
    sessionId: "client-r",
  });
  assert.equal(wf.ok, true);
  assert.equal(wf.waitFor.matched, true);
  assert.equal(seen.find((r) => r.url === "/wait_for").session, "client-r");

  const stop = await mcp.handlers.opensky_stop();
  assert.equal(stop.stopped, true);

  assert.equal(
    seen.find((r) => r.url.startsWith("/observe")).session,
    "client-r",
  );
  assert.equal(seen.find((r) => r.url.startsWith("/act")).session, "client-r");
  assert.equal(
    seen.find((r) => r.url.startsWith("/tasks")).session,
    "client-r",
  );
});

test(
  "real opensky-native.exe --daemon integrates with Node MCP without real desktop input",
  { skip: process.platform !== "win32" },
  async (t) => {
    const exe = resolveNativeExe();
    if (!exe) return t.skip("opensky-native.exe not built yet");
    const appData = fs.mkdtempSync(path.join(os.tmpdir(), "opendive-c2-e2e-"));
    const daemonFile = path.join(appData, "Opensky", "native-daemon.json");
    const child = spawn(exe, ["--daemon"], {
      env: { ...process.env, APPDATA: appData },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    t.after(() => {
      try {
        child.kill();
      } catch {}
      setTimeout(() => {
        try {
          fs.rmSync(appData, { recursive: true, force: true });
        } catch {}
      }, 150);
    });

    const ready = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error("Timed out waiting for rust-c2 daemon ready line")),
        8000,
      );
      const rl = createInterface({ input: child.stdout });
      rl.once("line", (line) => {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(line));
        } catch (err) {
          reject(err);
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(Error(`Daemon exited early with code ${code}`));
      });
    });
    assert.equal(ready.ready, true);
    assert.equal(ready.backend, "rust-c2");
    assert.equal(fs.existsSync(daemonFile), true);

    const mcp = createMcpServer({
      backend: "rust-c2",
      daemonFile,
      env: {},
    });

    const st = await mcp.handlers.opensky_status({ diagnostics: true });
    assert.equal(st.guiRunning, true);
    assert.equal(st.backend, "rust-c2");
    assert.equal(st.diagnostics.displays.length >= 1, true);

    // Full-frame WIC JPEG observation on session e2e-a
    const obsA = await mcp.handlers.opensky_observe({
      includeImage: true,
      includeControls: false,
      includeWindows: true,
      sessionId: "e2e-a",
    });
    assert.equal(obsA.ok, true);
    assert.equal(obsA.frameId >= 1, true);
    assert.equal(obsA._mcpImage?.mimeType, "image/jpeg");
    assert.match(obsA._mcpImage?.data || "", /^\/9j\//);

    // Region crop WIC PNG observation on session e2e-b
    const obsB = await mcp.handlers.opensky_observe({
      includeImage: true,
      includeControls: false,
      region: { x: 100, y: 100, w: 200, h: 150 },
      sessionId: "e2e-b",
    });
    assert.equal(obsB.ok, true);
    assert.equal(obsB._mcpImage?.mimeType, "image/png");
    assert.match(obsB._mcpImage?.data || "", /^iVBOR/);

    // dryRun with risky effect succeeds without touching the desktop
    const dry = await mcp.handlers.opensky_act({
      dryRun: true,
      sourceFrameId: obsA.frameId,
      steps: [{ action: "click", x: 500, y: 500, effect: "delete" }],
      sessionId: "e2e-a",
    });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.executed, false);
    assert.equal(dry.steps[0].needsApproval, true);

    // non-dryRun risky effect fails closed with 403 approval_required
    const denied = await mcp.handlers.opensky_act({
      dryRun: false,
      steps: [{ action: "click", x: 500, y: 500, effect: "delete" }],
      sessionId: "e2e-a",
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.httpStatus, 403);
    assert.equal(denied.kind, "approval_required");

    // Non-mutating wait-only act succeeds, logs task in e2e-a only, and preserves e2e-b frame
    const waitAct = await mcp.handlers.opensky_act({
      dryRun: false,
      steps: [{ action: "wait", effect: "none" }],
      sessionId: "e2e-a",
    });
    assert.equal(waitAct.ok, true);
    assert.equal(waitAct.outcome, "confirmed");

    const taskA = await mcp.handlers.opensky_task_status({
      taskId: waitAct.taskId,
      sessionId: "e2e-a",
    });
    assert.equal(taskA.httpStatus, 200);
    assert.equal(taskA.task.outcome, "confirmed");

    const taskB = await mcp.handlers.opensky_task_status({
      taskId: waitAct.taskId,
      sessionId: "e2e-b",
    });
    assert.equal(taskB.httpStatus, 404);

    // e2e-b's frame survived e2e-a's wait-only act
    const dryB = await mcp.handlers.opensky_act({
      dryRun: true,
      sourceFrameId: obsB.frameId,
      steps: [{ action: "click", x: 50, y: 50, effect: "none" }],
      sessionId: "e2e-b",
    });
    assert.equal(dryB.ok, true);
    assert.equal(dryB.dryRun, true);

    // Pure-Rust WinRT OCR on ROI with image=false
    const ocrObs = await mcp.handlers.opensky_observe({
      includeImage: false,
      includeOcrText: true,
      region: { x: 0, y: 0, w: 400, h: 200 },
      sessionId: "e2e-a",
    });
    assert.equal(ocrObs.ok, true);
    assert.ok(["ok", "unavailable"].includes(ocrObs.ocrStatus));

    // Compact controls + semantic diffControls on Rust UIA
    const ctrlObs = await mcp.handlers.opensky_observe({
      includeImage: false,
      includeControls: true,
      compactControls: true,
      diffControls: true,
      sessionId: "e2e-a",
    });
    assert.equal(ctrlObs.ok, true);
    assert.equal(ctrlObs.controlsLeaseId >= 1, true);
    assert.equal(typeof ctrlObs.controlsCompact, "string");

    // Set-of-Mark annotated full-frame observation
    const somObs = await mcp.handlers.opensky_observe({
      includeImage: true,
      includeControls: true,
      annotate: true,
      sessionId: "e2e-a",
    });
    assert.equal(somObs.ok, true);
    assert.equal(somObs._mcpImage?.mimeType, "image/jpeg");
    if (Array.isArray(somObs.controls) && somObs.controls.length > 0) {
      assert.equal(somObs.annotated, true);
    }

    // Shared app-notes parity inside isolated temp APPDATA
    const addedNote = await mcp.handlers.opensky_app_notes({
      action: "add",
      app: "TestApp",
      note: "Use Ctrl+S to save",
    });
    assert.equal(addedNote.ok, true);
    const listedNote = await mcp.handlers.opensky_app_notes({
      action: "list",
      app: "TestApp",
    });
    assert.deepEqual(listedNote.notes, ["Use Ctrl+S to save"]);
    const clearedNote = await mcp.handlers.opensky_app_notes({
      action: "clear",
      app: "TestApp",
    });
    assert.equal(clearedNote.ok, true);

    // Epoch-fenced waitFor primitive on real daemon (activeApp timeout without touching desktop)
    const wfTimeout = await mcp.handlers.opensky_observe({
      includeImage: false,
      waitFor: {
        activeApp: "__never_matching_app_xyz__",
        timeoutMs: 120,
        pollMs: 50,
      },
      sessionId: "e2e-a",
    });
    assert.equal(wfTimeout.ok, true);
    assert.equal(wfTimeout.waitFor.matched, false);
    assert.equal(wfTimeout.waitFor.reason, "timeout");
    assert.equal(wfTimeout.waitFor.attempts >= 1, true);

    // Stop clears frames and bumps epoch
    const stopped = await mcp.handlers.opensky_stop();
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped, true);
  },
);
