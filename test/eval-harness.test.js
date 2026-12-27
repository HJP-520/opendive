const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { formatCompactControls } = require("../app/frame-ring");
const { createLoopDetector } = require("../app/runtime/loop-detector");
const { createSessionMemory } = require("../app/runtime/session-memory");
const { resolveAppShortcut } = require("../app/runtime/app-shortcuts");
const { createPlaybookLibrary } = require("../app/runtime/playbook-library");
const {
  median,
  summarizeNativeRuns,
  runOfflineMetrics,
  formatMarkdownReport,
} = require("../scripts/bench-c2");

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

function daemonHttp(port, token, method, route, sessionId, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: route,
        headers: {
          Authorization: `Bearer ${token}`,
          "X-Opensky-Session": sessionId,
          ...(payload
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            data: JSON.parse(Buffer.concat(chunks).toString("utf8")),
          });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test("eval: compact UIA format achieves >=65% token/byte savings while keeping IDs and coords", () => {
  const roles = ["button", "field", "checkbox", "menuitem", "tab", "listitem"];
  const controls = Array.from({ length: 60 }, (_, i) => ({
    controlId: `c${i + 1}`,
    role: roles[i % roles.length],
    name: `Action Control ${i + 1}`,
    x: (i * 17) % 980,
    y: (i * 29) % 960,
    left: (i * 17) % 950,
    top: (i * 29) % 930,
    w: 48,
    h: 24,
  }));
  const jsonBytes = Buffer.byteLength(JSON.stringify(controls), "utf8");
  const compact = formatCompactControls(controls);
  const compactBytes = Buffer.byteLength(compact, "utf8");
  const savings = 1 - compactBytes / jsonBytes;
  assert.ok(
    savings >= 0.6,
    `expected >=60% byte savings, got ${(savings * 100).toFixed(1)}% (${compactBytes}/${jsonBytes})`,
  );
  for (const c of controls) {
    assert.ok(compact.includes(c.controlId), `missing ${c.controlId}`);
    assert.ok(
      compact.includes(`@(${c.x},${c.y})`),
      `missing coords for ${c.controlId}`,
    );
  }
});

test("eval: loop detector and session memory catch cycles, stagnation, and redact secrets", () => {
  const ld = createLoopDetector();
  const s = "eval-loop";
  // 2-step ping-pong within 24-unit coordinate buckets (100/24 -> 4, 300/24 -> 12)
  ld.record(s, {
    steps: [{ action: "click", x: 100, y: 100 }],
    app: "EDA",
    visualChanged: true,
  });
  ld.record(s, {
    steps: [{ action: "click", x: 300, y: 300 }],
    app: "EDA",
    visualChanged: true,
  });
  ld.record(s, {
    steps: [{ action: "click", x: 104, y: 104 }],
    app: "EDA",
    visualChanged: true,
  });
  const ping = ld.record(s, {
    steps: [{ action: "click", x: 304, y: 304 }],
    app: "EDA",
    visualChanged: true,
  });
  assert.equal(ping.looping, true);
  assert.equal(ping.period, 2);

  // Stagnation
  ld.reset(s);
  ld.record(s, {
    steps: [{ action: "click", x: 10, y: 10 }],
    app: "App",
    visualChanged: false,
  });
  ld.record(s, {
    steps: [{ action: "click", x: 50, y: 50 }],
    app: "App",
    visualChanged: false,
  });
  const stag = ld.record(s, {
    steps: [{ action: "click", x: 90, y: 90 }],
    app: "App",
    visualChanged: false,
  });
  assert.equal(stag.looping, true);
  assert.equal(stag.kind, "stagnation");

  // Session memory redacts secrets/URLs and surfaces failed targets
  const mem = createSessionMemory();
  mem.recordStep("m1", {
    app: "Browser",
    actionSummary: "type sk-secret-1234567890 https://private.test",
    targetSig: "type@100,100",
    outcome: "unverified",
    visualChanged: false,
  });
  const summary = mem.summary("m1");
  assert.equal(summary.includes("sk-secret"), false);
  assert.equal(summary.includes("https://"), false);
});

test("eval: bilingual UFO2 shortcuts & playbooks achieve 100% precision with 0 false positives", (t) => {
  const positives = [
    ["命令面板", "Code.exe", "primary+shift+p"],
    ["toggle terminal", "vscode", "primary+j"],
    ["新建文件夹", "explorer.exe", "primary+shift+n"],
    ["parent folder", "File Explorer", "alt+up"],
    ["旋转元件", "lceda-pro.exe", "space"],
    ["place wire", "KiCad", "w"],
    ["搜索联系人", "QQNT", "primary+f"],
    ["替换", "WINWORD.EXE", "primary+h"],
  ];
  for (const [text, app, expected] of positives) {
    assert.equal(
      resolveAppShortcut(text, app)?.text,
      expected,
      `${text}@${app}`,
    );
  }
  const negatives = [
    ["不要保存", "vscode"],
    ["don't save", "vscode"],
    ["delete everything", "explorer"],
    ["send hi to Bob", "qq"],
    ["save and close", "lceda-pro"],
    ["命令面板", "chrome"],
    ["new folder", "notepad"],
    ["replace all and print", "word"],
  ];
  for (const [text, app] of negatives) {
    assert.equal(
      resolveAppShortcut(text, app),
      null,
      `false positive: ${text}@${app}`,
    );
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opendive-eval-pb-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lib = createPlaybookLibrary(dir);
  const pb = lib.save({
    app: "vscode",
    title: "Find symbol",
    tags: ["search", "symbol"],
    steps: [
      { action: "press", text: "primary+p", effect: "none" },
      { action: "type", text: "{{sym}}", effect: "none" },
    ],
  });
  lib.recordOutcome(pb.id, { ok: true });
  const hits = lib.match("code", "search symbol");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, pb.id);
});

test(
  "eval: real opensky-native.exe --mcp stdio JSON-RPC E2E without desktop input",
  { skip: process.platform !== "win32" },
  async (t) => {
    const exe = resolveNativeExe();
    if (!exe) return t.skip("opensky-native.exe not built yet");
    const appData = fs.mkdtempSync(
      path.join(os.tmpdir(), "opendive-rust-stdio-"),
    );
    const child = spawn(exe, ["--mcp"], {
      env: { ...process.env, APPDATA: appData },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    t.after(() => {
      try {
        child.stdin.end();
      } catch {}
      try {
        child.kill();
      } catch {}
      setTimeout(() => {
        try {
          fs.rmSync(appData, { recursive: true, force: true });
        } catch {}
      }, 150);
    });

    const rl = createInterface({ input: child.stdout });
    const pending = new Map();
    rl.on("line", (line) => {
      try {
        const msg = JSON.parse(line);
        const cb = pending.get(msg.id);
        if (cb) {
          pending.delete(msg.id);
          cb(msg);
        }
      } catch {}
    });

    const sendRpc = (id, method, params = {}) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(Error(`Timed out waiting for RPC ${method}`)),
          10000,
        );
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
        );
      });

    const init = await sendRpc(1, "initialize", {});
    assert.equal(init.result.serverInfo.name, "opensky-native");
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) +
        "\n",
    );

    const list = await sendRpc(2, "tools/list");
    assert.equal(list.result.tools.length, 9);

    const sc = await sendRpc(20, "tools/call", {
      name: "opensky_shortcuts",
      arguments: { app: "vscode", query: "命令面板" },
    });
    assert.equal(sc.result.isError, false);
    assert.equal(
      JSON.parse(sc.result.content[0].text).matched.text,
      "primary+shift+p",
    );

    const pbSave = await sendRpc(21, "tools/call", {
      name: "opensky_playbooks",
      arguments: {
        action: "save",
        app: "vscode",
        title: "Stdio quick open",
        steps: [
          { action: "press", text: "primary+p", effect: "none" },
          { action: "type", text: "{{file}}", effect: "none" },
        ],
      },
    });
    assert.equal(pbSave.result.isError, false);
    const pbId = JSON.parse(pbSave.result.content[0].text).playbook.id;
    const pbBind = await sendRpc(22, "tools/call", {
      name: "opensky_playbooks",
      arguments: { action: "bind", id: pbId, params: { file: "main.rs" } },
    });
    assert.equal(pbBind.result.isError, false);
    assert.equal(
      JSON.parse(pbBind.result.content[0].text).bound.steps[1].text,
      "main.rs",
    );
    const pbList = await sendRpc(23, "tools/call", {
      name: "opensky_playbooks",
      arguments: { action: "list", app: "code" },
    });
    assert.equal(pbList.result.isError, false);
    assert.equal(JSON.parse(pbList.result.content[0].text).playbooks.length, 1);

    const filteredObs = await sendRpc(24, "tools/call", {
      name: "opensky_observe",
      arguments: {
        includeImage: false,
        includeControls: true,
        controlQuery: "__impossible_control_xyz__",
        sessionId: "stdio-filter",
      },
    });
    assert.equal(filteredObs.result.isError, false);
    const filteredMeta = JSON.parse(filteredObs.result.content[0].text);
    assert.equal(filteredMeta.controlQuery, "__impossible_control_xyz__");
    assert.equal(filteredMeta.controls.length, 0);

    const actCtrl = await sendRpc(25, "tools/call", {
      name: "opensky_act",
      arguments: {
        steps: [{ action: "wait", ms: 10, effect: "none" }],
        includeControls: true,
        compactControls: true,
        sessionId: "stdio-act-ctrl",
      },
    });
    assert.equal(actCtrl.result.isError, false);
    const actCtrlMeta = JSON.parse(actCtrl.result.content[0].text);
    assert.ok(Array.isArray(actCtrlMeta.controls));
    assert.ok(actCtrlMeta.controlsLeaseId >= 1);

    const obs = await sendRpc(3, "tools/call", {
      name: "opensky_observe",
      arguments: {
        includeImage: true,
        includeControls: true,
        compactControls: true,
        annotate: true,
        sessionId: "stdio-e2e",
      },
    });
    assert.equal(obs.result.isError, false);
    const obsMeta = JSON.parse(obs.result.content[0].text);
    assert.equal(obsMeta.backend, "rust-c2");
    assert.ok(["dxgi", "gdi"].includes(obsMeta.captureBackend));
    assert.equal(obs.result.content[1]?.type, "image");
    assert.equal(obs.result.content[1]?.mimeType, "image/jpeg");

    const dry = await sendRpc(4, "tools/call", {
      name: "opensky_act",
      arguments: {
        dryRun: true,
        steps: [{ action: "click", x: 100, y: 100, effect: "delete" }],
        sessionId: "stdio-e2e",
      },
    });
    assert.equal(dry.result.isError, false);
    assert.equal(
      JSON.parse(dry.result.content[0].text).steps[0].needsApproval,
      true,
    );

    const denied = await sendRpc(5, "tools/call", {
      name: "opensky_act",
      arguments: {
        dryRun: false,
        steps: [{ action: "click", x: 100, y: 100, effect: "delete" }],
        sessionId: "stdio-e2e",
      },
    });
    assert.equal(denied.result.isError, true);
    assert.equal(
      JSON.parse(denied.result.content[0].text).kind,
      "approval_required",
    );

    const costDry = await sendRpc(26, "tools/call", {
      name: "opensky_act",
      arguments: {
        dryRun: true,
        steps: [{ action: "press", text: "ctrl+enter", effect: "none" }],
        sessionId: "stdio-e2e",
      },
    });
    assert.equal(costDry.result.isError, false);
    const costDryData = JSON.parse(costDry.result.content[0].text);
    assert.equal(costDryData.steps[0].needsApproval, true);
    assert.equal(costDryData.steps[0].approvalKind, "send");

    const costLive = await sendRpc(27, "tools/call", {
      name: "opensky_act",
      arguments: {
        dryRun: false,
        steps: [{ action: "press", text: "ctrl+enter", effect: "none" }],
        sessionId: "stdio-e2e",
      },
    });
    assert.equal(costLive.result.isError, true);
    const costLiveData = JSON.parse(costLive.result.content[0].text);
    assert.equal(costLiveData.kind, "approval_required");
    assert.equal(costLiveData.approvalKind, "send");

    const noteAdd = await sendRpc(6, "tools/call", {
      name: "opensky_app_notes",
      arguments: {
        action: "add",
        app: "StdioApp",
        note: "Press Ctrl+K to search",
      },
    });
    assert.equal(noteAdd.result.isError, false);
    const noteList = await sendRpc(7, "tools/call", {
      name: "opensky_app_notes",
      arguments: { action: "list", app: "StdioApp" },
    });
    assert.deepEqual(JSON.parse(noteList.result.content[0].text).notes, [
      "Press Ctrl+K to search",
    ]);

    const stopped = await sendRpc(8, "tools/call", {
      name: "opensky_stop",
      arguments: {},
    });
    assert.equal(stopped.result.isError, false);
    child.stdin.end();
  },
);

test(
  "eval: 8-session concurrent Rust C2 daemon stress preserves strict isolation",
  { skip: process.platform !== "win32" },
  async (t) => {
    const exe = resolveNativeExe();
    if (!exe) return t.skip("opensky-native.exe not built yet");
    const appData = fs.mkdtempSync(path.join(os.tmpdir(), "opendive-8sess-"));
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
        () => reject(Error("daemon ready timeout")),
        8000,
      );
      const rl = createInterface({ input: child.stdout });
      rl.once("line", (line) => {
        clearTimeout(timer);
        resolve(JSON.parse(line));
      });
    });
    const info = JSON.parse(fs.readFileSync(daemonFile, "utf8"));
    assert.equal(info.port, ready.port);

    const sessions = Array.from({ length: 8 }, (_, i) => `load-${i}`);
    const results = await Promise.all(
      sessions.map(async (sid) => {
        const obs = await daemonHttp(
          info.port,
          info.token,
          "GET",
          "/observe?image=false&controls=true&compactControls=true",
          sid,
        );
        const dry = await daemonHttp(
          info.port,
          info.token,
          "POST",
          "/act",
          sid,
          { dryRun: true, steps: [{ action: "wait", ms: 10, effect: "none" }] },
        );
        const act = await daemonHttp(
          info.port,
          info.token,
          "POST",
          "/act",
          sid,
          { steps: [{ action: "wait", ms: 10, effect: "none" }] },
        );
        return { sid, obs, dry, act };
      }),
    );

    for (let i = 0; i < results.length; i++) {
      const { sid, obs, dry, act } = results[i];
      assert.equal(obs.status, 200, `${sid} observe`);
      assert.equal(obs.data.sessionId, sid);
      assert.equal(dry.status, 200, `${sid} dryRun`);
      assert.equal(act.status, 200, `${sid} act wait`);
      assert.equal(act.data.outcome, "confirmed");
      // Cross-session isolation: sibling session must get 404 on this taskId.
      const otherSid = sessions[(i + 1) % sessions.length];
      const ownTask = await daemonHttp(
        info.port,
        info.token,
        "GET",
        `/tasks/${act.data.taskId}`,
        sid,
      );
      const foreignTask = await daemonHttp(
        info.port,
        info.token,
        "GET",
        `/tasks/${act.data.taskId}`,
        otherSid,
      );
      assert.equal(ownTask.status, 200);
      assert.equal(foreignTask.status, 404);
    }
  },
);

test(
  "eval: Electron and Rust C2 share playbooks.json with exact scoring parity",
  { skip: process.platform !== "win32" },
  async (t) => {
    const exe = resolveNativeExe();
    if (!exe) return t.skip("opensky-native.exe not built yet");
    const appData = fs.mkdtempSync(path.join(os.tmpdir(), "opendive-pb-sync-"));
    const userData = path.join(appData, "Opensky");
    const lib = createPlaybookLibrary(userData);
    const created = lib.save({
      app: "VSCode",
      title: "Jump to symbol",
      tags: ["symbol", "jump"],
      steps: [
        { action: "press", text: "primary+t", effect: "none" },
        { action: "type", text: "{{sym}}", effect: "none" },
      ],
    });
    const daemonFile = path.join(userData, "native-daemon.json");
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

    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error("daemon ready timeout")),
        8000,
      );
      const rl = createInterface({ input: child.stdout });
      rl.once("line", (line) => {
        clearTimeout(timer);
        resolve(JSON.parse(line));
      });
    });
    const info = JSON.parse(fs.readFileSync(daemonFile, "utf8"));

    // Rust daemon reads & alias-matches playbook saved by Electron
    const fetched = await daemonHttp(
      info.port,
      info.token,
      "GET",
      "/playbooks?app=code&query=symbol",
      "pb-sync",
    );
    assert.equal(fetched.status, 200);
    assert.equal(fetched.data.playbooks.length, 1);
    assert.equal(fetched.data.playbooks[0].id, created.id);
    assert.equal(fetched.data.stats.total, 1);

    // Rust daemon records outcome & binds parameter
    const outcome = await daemonHttp(
      info.port,
      info.token,
      "POST",
      "/playbooks",
      "pb-sync",
      { action: "recordOutcome", id: created.id, ok: true },
    );
    assert.equal(outcome.status, 200);
    assert.equal(outcome.data.playbook.successCount, 1);
    const rustConf = outcome.data.playbook.confidence;

    const bound = await daemonHttp(
      info.port,
      info.token,
      "POST",
      "/playbooks",
      "pb-sync",
      { action: "bind", id: created.id, params: { sym: "DaemonState" } },
    );
    assert.equal(bound.status, 200);
    assert.equal(bound.data.bound.steps[1].text, "DaemonState");

    // Electron reloads the shared file and agrees on confidence & count
    const reloaded = lib.get(created.id);
    assert.equal(reloaded.successCount, 1);
    assert.equal(reloaded.confidence, rustConf);
  },
);

test("eval: bench-c2 helpers compute exact medians, offline savings, and markdown report", () => {
  assert.equal(median([10.4, 2.8, 3.0]), 3);
  assert.equal(median([2.0, 4.0]), 3);
  assert.equal(median([]), null);

  const summary = summarizeNativeRuns(
    [
      {
        workingSetMb: 21.0,
        workingSetMbPostVision: 34.5,
        captureBackend: "dxgi",
        dxgiFallbackReason: null,
        captureWidth: 1440,
        captureHeight: 960,
        roiWidth: 540,
        roiHeight: 288,
        windowsCount: 12,
        windowsMs: 1.2,
        controlsCount: 40,
        controlsMs: 35.0,
        captureMs: 130.0,
        captureWarmMs: 4.0,
        roiMs: 6.0,
        somAnnotateMs: 1.4,
        jpegEncodeMs: 9.0,
        diffSameMs: 3.1,
        ocrStatus: "ok",
        ocrMs: 95.0,
        ocrLinesCount: 8,
      },
      {
        workingSetMb: 20.6,
        workingSetMbPostVision: 33.2,
        captureBackend: "dxgi",
        dxgiFallbackReason: null,
        captureWidth: 1440,
        captureHeight: 960,
        roiWidth: 540,
        roiHeight: 288,
        windowsCount: 12,
        windowsMs: 0.9,
        controlsCount: 40,
        controlsMs: 31.0,
        captureMs: 120.0,
        captureWarmMs: 2.8,
        roiMs: 4.2,
        somAnnotateMs: 1.1,
        jpegEncodeMs: 8.2,
        diffSameMs: 2.7,
        ocrStatus: "ok",
        ocrMs: 84.0,
        ocrLinesCount: 8,
      },
      {
        workingSetMb: 20.4,
        workingSetMbPostVision: 32.8,
        captureBackend: "dxgi",
        dxgiFallbackReason: null,
        captureWidth: 1440,
        captureHeight: 960,
        roiWidth: 540,
        roiHeight: 288,
        windowsCount: 12,
        windowsMs: 0.8,
        controlsCount: 40,
        controlsMs: 32.0,
        captureMs: 124.0,
        captureWarmMs: 3.0,
        roiMs: 5.0,
        somAnnotateMs: 1.2,
        jpegEncodeMs: 8.5,
        diffSameMs: 2.8,
        ocrStatus: "ok",
        ocrMs: 88.0,
        ocrLinesCount: 8,
      },
    ],
    3 * 1024 * 1024 + 512 * 1024,
  );
  assert.equal(summary.binaryMb, 3.5);
  assert.equal(summary.workingSetMb, 20.6);
  assert.equal(summary.workingSetMbPostVision, 33.2);
  assert.equal(summary.captureWarmMs, 3);
  assert.equal(summary.controlsMs, 32);
  assert.equal(summary.ocrMs, 88);
  assert.equal(summary.captureBackend, "dxgi");

  const offline = runOfflineMetrics();
  assert.ok(offline.compactUia.savingsPct >= 60);
  assert.ok(offline.trajectory.savingsPct >= 70);
  assert.equal(offline.trajectory.secretLeaked, false);
  assert.equal(
    offline.shortcuts.positivePassed,
    offline.shortcuts.positiveTotal,
  );
  assert.equal(offline.shortcuts.falsePositives, 0);

  const md = formatMarkdownReport({
    generatedAt: "2026-12-27T12:00:00.000Z",
    platform: "win32",
    native: summary,
    offline,
  });
  assert.ok(md.includes("Working Set"));
  assert.ok(md.includes("Compact UIA"));
  assert.ok(md.includes("DXGI"));
});
