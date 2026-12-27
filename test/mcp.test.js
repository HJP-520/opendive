const Module = require("node:module");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const loaded = [];
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === "electron") loaded.push(request);
  return load.call(this, request, ...rest);
};

const { createMcpBridge } = require("../app/mcp-bridge");
const {
  createMcpServer,
  TOOLS,
  buildCliEnv,
  runCliProcess,
} = require("../app/headless/mcp");

test("the MCP server loads without Electron", () => {
  assert.equal(TOOLS.length, 10);
  assert.deepEqual(loaded, []);
});

test("MCP bridge enforces bearer auth, tracks runs, and cleans up", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-mcp-bridge-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let busy = false;
  let stopped = false;
  let submitted = [];
  const bridge = createMcpBridge({
    userDataDir: dir,
    state: () => ({
      busy,
      configured: true,
      provider: "opencode",
      model: "hy4-flash",
      version: "0.9.0",
      pid: process.pid,
    }),
    submit: async (text) => {
      submitted.push(text);
      busy = true;
      setTimeout(() => {
        busy = false;
        bridge.notifyEnd("done", "Opened downloads");
      }, 25);
    },
    halt: () => {
      stopped = true;
      busy = false;
    },
  });
  t.after(() => bridge.close());

  const addr = await bridge.start();
  const info = JSON.parse(
    fs.readFileSync(path.join(dir, "mcp-bridge.json"), "utf8"),
  );
  assert.equal(info.port, addr.port);
  assert.match(info.token, /^[0-9a-f]{64}$/);

  const unauth = await fetch(`http://127.0.0.1:${info.port}/status`);
  assert.equal(unauth.status, 401);

  const statusRes = await fetch(`http://127.0.0.1:${info.port}/status`, {
    headers: { Authorization: "Bearer " + info.token },
  });
  assert.equal(statusRes.status, 200);
  const statusData = await statusRes.json();
  assert.equal(statusData.provider, "opencode");
  assert.equal(statusData.model, "hy4-flash");

  const runRes = await fetch(`http://127.0.0.1:${info.port}/run`, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + info.token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text: "open downloads", waitMs: 5000 }),
  });
  assert.equal(runRes.status, 200);
  const runData = await runRes.json();
  assert.deepEqual(runData, {
    ok: true,
    taskId: 1,
    kind: "done",
    text: "Opened downloads",
  });
  assert.deepEqual(submitted, ["open downloads"]);

  const taskRes = await fetch(`http://127.0.0.1:${info.port}/tasks/1`, {
    headers: { Authorization: "Bearer " + info.token },
  });
  assert.equal(taskRes.status, 200);
  const taskJson = await taskRes.json();
  assert.equal(taskJson.task.status, "completed");
  assert.equal(taskJson.task.type, "run");

  const missingTaskRes = await fetch(
    `http://127.0.0.1:${info.port}/tasks/999`,
    {
      headers: { Authorization: "Bearer " + info.token },
    },
  );
  assert.equal(missingTaskRes.status, 404);

  const stopRes = await fetch(`http://127.0.0.1:${info.port}/stop`, {
    method: "POST",
    headers: { Authorization: "Bearer " + info.token },
  });
  assert.equal(stopRes.status, 200);
  assert.equal(stopped, true);

  bridge.close();
  assert.equal(fs.existsSync(path.join(dir, "mcp-bridge.json")), false);
});

test("MCP bridge reports setup state when submit exits without becoming busy", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-mcp-setup-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const bridge = createMcpBridge({
    userDataDir: dir,
    state: () => ({
      busy: false,
      configured: false,
      provider: "chatgpt",
      model: "",
      version: "0.9.0",
      pid: process.pid,
    }),
    submit: async () => {},
    halt: () => {},
  });
  t.after(() => bridge.close());

  const addr = await bridge.start();
  const info = JSON.parse(
    fs.readFileSync(path.join(dir, "mcp-bridge.json"), "utf8"),
  );
  const res = await fetch(`http://127.0.0.1:${addr.port}/run`, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + info.token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text: "click save", waitMs: 2000 }),
  });
  const data = await res.json();
  assert.equal(data.ok, false);
  assert.equal(data.kind, "setup");
});

test("MCP JSON-RPC server handles protocol lifecycle, GUI launch/send, direct act, tasks, app notes, CLI run, and stop", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-mcp-server-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bridgeFile = path.join(dir, "mcp-bridge.json");
  const fakeGui = path.join(dir, "Opensky.exe");
  fs.writeFileSync(fakeGui, "");

  const { createAppNotes } = require("../app/app-notes");
  const notes = createAppNotes(dir);
  let bridge = null;
  let guiBusy = false;
  let releaseDelayed = null;
  t.after(() => bridge?.close());

  const cliCalls = [];
  const server = createMcpServer({
    env: { OPENCODE_API_KEY: "oc_sk_secret_do_not_leak" },
    platform: "win32",
    guiPath: fakeGui,
    bridgeFile,
    spawnGui: (_exe, args) => {
      if (args.includes("--stop")) return;
      bridge = createMcpBridge({
        userDataDir: dir,
        state: () => ({
          busy: guiBusy,
          configured: true,
          provider: "opencode",
          model: "hy4-flash",
          version: "0.9.0",
          pid: process.pid,
        }),
        submit: async (text) => {
          guiBusy = true;
          if (text === "delayed task") {
            await new Promise((resolve) => (releaseDelayed = resolve));
            guiBusy = false;
            bridge.notifyEnd("done", "Finished delayed");
            return;
          }
          setTimeout(() => {
            guiBusy = false;
            bridge.notifyEnd("reply", "GUI saw: " + text);
          }, 15);
        },
        act: async (steps, { includeImage }) => ({
          ok: true,
          kind: "done",
          text: `Ran ${steps.length} steps`,
          ...(includeImage
            ? {
                activeApp: "LCEDA",
                imageDataUrl: "data:image/jpeg;base64,/9j/4AAQ",
              }
            : {}),
        }),
        halt: () => {
          guiBusy = false;
          releaseDelayed?.();
        },
        observe: async () => ({
          activeApp: "QQ",
          bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          cursor: { x: 960, y: 540, normalizedX: 500, normalizedY: 500 },
          imageDataUrl: "data:image/jpeg;base64,/9j/4AAQ",
        }),
        notes,
      });
      bridge.start();
    },
    runCli: async (opts) => {
      cliCalls.push(opts);
      return {
        ok: true,
        exitCode: 0,
        timedOut: false,
        results: [
          { type: "done", text: "Executed " + opts.requests.join(",") },
        ],
        actions: [],
        marks: [],
        events: [],
        stderr: "",
      };
    },
  });

  const init = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {},
  });
  assert.equal(init.result.serverInfo.name, "opensky");

  assert.equal(
    await server.handleMessage({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    }),
    null,
  );

  const list = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
  });
  assert.deepEqual(
    list.result.tools.map((tool) => tool.name),
    [
      "opensky_status",
      "opensky_gui_launch",
      "opensky_gui_send",
      "opensky_act",
      "opensky_task_status",
      "opensky_tasks",
      "opensky_cli_run",
      "opensky_stop",
      "opensky_observe",
      "opensky_app_notes",
    ],
  );

  const status = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "opensky_status", arguments: {} },
  });
  const statusJson = JSON.parse(status.result.content[0].text);
  assert.equal(statusJson.envConfigured.OPENCODE_API_KEY, true);
  assert(!status.result.content[0].text.includes("oc_sk_secret"));

  const guiSend = await server.handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "opensky_gui_send",
      arguments: { text: "show numbers", autoLaunch: true },
    },
  });
  const guiJson = JSON.parse(guiSend.result.content[0].text);
  assert.equal(guiJson.ok, true);
  assert.equal(guiJson.launched, true);
  assert.equal(guiJson.taskId, 1);
  assert.equal(guiJson.text, "GUI saw: show numbers");

  const actBad = await server.handleMessage({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: {
      name: "opensky_act",
      arguments: { steps: [{ action: "explode", effect: "none" }] },
    },
  });
  assert.equal(actBad.result.isError, true);
  assert.equal(JSON.parse(actBad.result.content[0].text).httpStatus, 400);

  const actGood = await server.handleMessage({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: {
      name: "opensky_act",
      arguments: {
        steps: [
          { action: "click", x: 500, y: 500, effect: "none" },
          { action: "drag", x: 100, y: 100, x2: 200, y2: 200, effect: "none" },
        ],
        includeImage: true,
      },
    },
  });
  assert.equal(actGood.result.isError, false);
  const actJson = JSON.parse(actGood.result.content[0].text);
  assert.equal(actJson.ok, true);
  assert.equal(actJson.taskId, 2);
  assert.equal(actJson.activeApp, "LCEDA");
  assert.equal(actJson.imageDataUrl, undefined);
  assert.equal(actGood.result.content[1].type, "image");

  const asyncSend = await server.handleMessage({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: {
      name: "opensky_gui_send",
      arguments: { text: "delayed task", waitMs: 0 },
    },
  });
  const asyncJson = JSON.parse(asyncSend.result.content[0].text);
  assert.equal(asyncJson.httpStatus, 202);
  assert.equal(asyncJson.taskId, 3);
  assert.equal(asyncJson.pending, true);

  const runningStatus = await server.handleMessage({
    jsonrpc: "2.0",
    id: 8,
    method: "tools/call",
    params: { name: "opensky_task_status", arguments: { taskId: 3 } },
  });
  assert.equal(
    JSON.parse(runningStatus.result.content[0].text).task.status,
    "running",
  );
  releaseDelayed();
  await new Promise((r) => setTimeout(r, 20));
  const doneStatus = await server.handleMessage({
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: { name: "opensky_task_status", arguments: { taskId: 3 } },
  });
  assert.equal(
    JSON.parse(doneStatus.result.content[0].text).task.status,
    "completed",
  );

  const listTasks = await server.handleMessage({
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: { name: "opensky_tasks", arguments: { limit: 10 } },
  });
  assert.equal(JSON.parse(listTasks.result.content[0].text).tasks.length, 3);

  const addNote = await server.handleMessage({
    jsonrpc: "2.0",
    id: 11,
    method: "tools/call",
    params: {
      name: "opensky_app_notes",
      arguments: {
        action: "add",
        app: "lceda-pro.exe",
        note: "Press R to rotate components",
      },
    },
  });
  assert.deepEqual(JSON.parse(addNote.result.content[0].text).notes, [
    "Press R to rotate components",
  ]);
  const listNotes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 12,
    method: "tools/call",
    params: {
      name: "opensky_app_notes",
      arguments: { action: "list", app: "lceda-pro" },
    },
  });
  assert.deepEqual(JSON.parse(listNotes.result.content[0].text).notes, [
    "Press R to rotate components",
  ]);
  await server.handleMessage({
    jsonrpc: "2.0",
    id: 13,
    method: "tools/call",
    params: {
      name: "opensky_app_notes",
      arguments: { action: "remove", app: "lceda-pro", index: 1 },
    },
  });
  await server.handleMessage({
    jsonrpc: "2.0",
    id: 14,
    method: "tools/call",
    params: {
      name: "opensky_app_notes",
      arguments: { action: "clear", app: "lceda-pro" },
    },
  });

  const cliRun = await server.handleMessage({
    jsonrpc: "2.0",
    id: 15,
    method: "tools/call",
    params: {
      name: "opensky_cli_run",
      arguments: {
        requests: ["click search", "type hello"],
        provider: "opencode",
      },
    },
  });
  const cliJson = JSON.parse(cliRun.result.content[0].text);
  assert.equal(cliJson.ok, true);
  assert.equal(cliCalls[0].provider, "opencode");
  assert.deepEqual(cliCalls[0].requests, ["click search", "type hello"]);

  const stopRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 16,
    method: "tools/call",
    params: { name: "opensky_stop", arguments: {} },
  });
  const stopJson = JSON.parse(stopRes.result.content[0].text);
  assert.equal(stopJson.ok, true);
  assert.equal(stopJson.method, "bridge");

  const obsRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 17,
    method: "tools/call",
    params: { name: "opensky_observe", arguments: {} },
  });
  assert.equal(obsRes.result.isError, false);
  assert.equal(obsRes.result.content.length, 2);
  const obsJson = JSON.parse(obsRes.result.content[0].text);
  assert.equal(obsJson.ok, true);
  assert.equal(obsJson.activeApp, "QQ");
  assert.equal(obsJson.cursor.normalizedX, 500);
  assert.equal(obsJson.imageDataUrl, undefined);
  assert.deepEqual(obsRes.result.content[1], {
    type: "image",
    mimeType: "image/jpeg",
    data: "/9j/4AAQ",
  });
});

function rawHttpRequest({
  port,
  hostHeader,
  method = "GET",
  route = "/status",
  token,
}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: route,
        method,
        headers: {
          Host: hostHeader,
          ...(token ? { Authorization: "Bearer " + token } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("MCP bridge rejects bad Origin/Host, requires effect, and supports dryRun and observe params", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-mcp-sec-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const observeCalls = [];
  const actCalls = [];
  let busy = true;
  const bridge = createMcpBridge({
    userDataDir: dir,
    state: () => ({
      busy,
      configured: true,
      provider: "opencode",
      model: "hy4-flash",
      version: "0.9.0",
      pid: process.pid,
      elevated: false,
    }),
    submit: async () => {},
    act: async (steps, opts) => {
      actCalls.push({ steps, opts });
      if (opts?.dryRun) {
        return {
          ok: true,
          kind: "dry_run",
          dryRun: true,
          executed: false,
          preApproved: false,
          text: "Dry run validated 1 step(s).",
          steps: [
            { index: 0, step: steps[0], needsReview: true, wouldAsk: false },
          ],
        };
      }
      return { ok: true, kind: "done", text: "Executed" };
    },
    halt: () => {},
    observe: async (opts) => {
      observeCalls.push(opts);
      if (!opts.includeImage) return { activeApp: "Notepad" };
      if (opts.region) {
        return {
          activeApp: "LCEDA",
          region: opts.region,
          imageDataUrl: "data:image/png;base64,iVBORw==",
        };
      }
      return {
        activeApp: "LCEDA",
        imageDataUrl: "data:image/jpeg;base64,/9j/4AAQ",
      };
    },
  });
  t.after(() => bridge.close());

  const addr = await bridge.start();
  const info = JSON.parse(
    fs.readFileSync(path.join(dir, "mcp-bridge.json"), "utf8"),
  );

  const badOrigin = await fetch(`http://127.0.0.1:${addr.port}/status`, {
    headers: {
      Origin: "https://evil.example",
      Authorization: "Bearer " + info.token,
    },
  });
  assert.equal(badOrigin.status, 403);

  const badHost = await rawHttpRequest({
    port: addr.port,
    hostHeader: "evil.example:" + addr.port,
    token: info.token,
  });
  assert.equal(badHost.status, 403);

  const missingEffect = await fetch(`http://127.0.0.1:${addr.port}/act`, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + info.token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ steps: [{ action: "click", x: 10, y: 20 }] }),
  });
  assert.equal(missingEffect.status, 400);

  const dryRes = await fetch(`http://127.0.0.1:${addr.port}/act`, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + info.token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      dryRun: true,
      steps: [{ action: "click", x: 100, y: 200, effect: "none" }],
    }),
  });
  assert.equal(dryRes.status, 200);
  const dryData = await dryRes.json();
  assert.equal(dryData.dryRun, true);
  assert.equal(dryData.executed, false);
  assert.equal(dryData.preApproved, false);
  assert.equal(actCalls[0].opts.dryRun, true);

  const metaRes = await fetch(
    `http://127.0.0.1:${addr.port}/observe?image=false`,
    { headers: { Authorization: "Bearer " + info.token } },
  );
  assert.equal(metaRes.status, 200);
  const metaJson = await metaRes.json();
  assert.equal(metaJson.activeApp, "Notepad");
  assert.equal(metaJson.imageDataUrl, undefined);
  assert.deepEqual(observeCalls[0], { includeImage: false, region: null });

  const regionRes = await fetch(
    `http://127.0.0.1:${addr.port}/observe?x=10&y=20&w=100&h=80`,
    { headers: { Authorization: "Bearer " + info.token } },
  );
  assert.equal(regionRes.status, 200);
  const regionJson = await regionRes.json();
  assert.deepEqual(regionJson.region, { x: 10, y: 20, w: 100, h: 80 });
  assert.deepEqual(observeCalls[1], {
    includeImage: true,
    region: { x: 10, y: 20, w: 100, h: 80 },
  });

  const badRegion = await fetch(
    `http://127.0.0.1:${addr.port}/observe?image=false&x=10&y=20&w=100&h=80`,
    { headers: { Authorization: "Bearer " + info.token } },
  );
  assert.equal(badRegion.status, 400);

  const outOfBounds = await fetch(
    `http://127.0.0.1:${addr.port}/observe?x=950&y=0&w=100&h=10`,
    { headers: { Authorization: "Bearer " + info.token } },
  );
  assert.equal(outOfBounds.status, 400);
});

test("MCP server exposes dryRun, region observe, cli exclusivity, elevated status, and scoped env", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-mcp-ext-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bridgeFile = path.join(dir, "mcp-bridge.json");
  let bridge = null;
  t.after(() => bridge?.close());

  bridge = createMcpBridge({
    userDataDir: dir,
    state: () => ({
      busy: false,
      configured: true,
      provider: "opencode",
      model: "hy4-flash",
      version: "0.9.0",
      pid: process.pid,
      elevated: true,
    }),
    submit: async () => {},
    act: async (steps, opts) => ({
      ok: true,
      kind: opts.dryRun ? "dry_run" : "done",
      dryRun: Boolean(opts.dryRun),
      executed: !opts.dryRun,
      preApproved: false,
      steps,
    }),
    halt: () => {},
    observe: async ({ includeImage, region }) => ({
      activeApp: "LCEDA",
      ...(region ? { region } : {}),
      ...(includeImage
        ? {
            imageDataUrl: region
              ? "data:image/png;base64,iVBORw=="
              : "data:image/jpeg;base64,/9j/4AAQ",
          }
        : {}),
    }),
  });
  await bridge.start();

  const server = createMcpServer({
    env: { OPENCODE_API_KEY: "oc_sk_only" },
    platform: "win32",
    bridgeFile,
  });

  const statusRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "opensky_status", arguments: {} },
  });
  assert.equal(
    JSON.parse(statusRes.result.content[0].text).guiState.elevated,
    true,
  );

  const dryAct = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "opensky_act",
      arguments: {
        dryRun: true,
        includeImage: true,
        steps: [{ action: "click", x: 100, y: 200, effect: "none" }],
      },
    },
  });
  const dryBody = JSON.parse(dryAct.result.content[0].text);
  assert.equal(dryBody.dryRun, true);
  assert.equal(dryBody.executed, false);
  assert.equal(dryAct.result.content.length, 1);

  const obsMeta = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "opensky_observe",
      arguments: { includeImage: false },
    },
  });
  assert.equal(obsMeta.result.content.length, 1);
  assert.equal(JSON.parse(obsMeta.result.content[0].text).activeApp, "LCEDA");

  const obsRegion = await server.handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "opensky_observe",
      arguments: { region: { x: 100, y: 200, w: 50, h: 60 } },
    },
  });
  assert.equal(obsRegion.result.content[1].mimeType, "image/png");

  const obsBad = await server.handleMessage({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: {
      name: "opensky_observe",
      arguments: {
        includeImage: false,
        region: { x: 10, y: 10, w: 20, h: 20 },
      },
    },
  });
  assert.equal(obsBad.result.isError, true);

  const bothCli = await server.handleMessage({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: {
      name: "opensky_cli_run",
      arguments: { text: "scroll down", requests: ["open downloads"] },
    },
  });
  assert.equal(bothCli.result.isError, true);

  const filtered = buildCliEnv(
    {
      Path: "C:\\Windows",
      OPENCODE_API_KEY: "oc_sk_kept",
      OPENROUTER_API_KEY: "sk_or_dropped",
      SECRET_TOKEN: "dropped",
    },
    "opencode",
  );
  assert.equal(filtered.Path, "C:\\Windows");
  assert.equal(filtered.OPENCODE_API_KEY, "oc_sk_kept");
  assert.equal(filtered.OPENROUTER_API_KEY, undefined);
  assert.equal(filtered.SECRET_TOKEN, undefined);

  const cliEcho = path.join(dir, "echo-cli.js");
  fs.writeFileSync(
    cliEcho,
    [
      "const fs = require('node:fs');",
      "const raw = fs.readFileSync(0, 'utf8');",
      "const lines = raw.split(/\\r?\\n/).filter(Boolean).map((l) => JSON.parse(l));",
      "console.log(JSON.stringify({ type: 'done', argv: process.argv.slice(2), lines, leaked: Boolean(process.env.SECRET_TOKEN), hasKey: Boolean(process.env.OPENCODE_API_KEY) }));",
    ].join("\n"),
  );
  const cliResult = await runCliProcess(
    {
      requests: ["--help", "中文\n换行"],
      provider: "opencode",
      cliPath: cliEcho,
    },
    {
      ...process.env,
      OPENCODE_API_KEY: "oc_sk_kept",
      SECRET_TOKEN: "should_not_leak",
    },
  );
  assert.equal(cliResult.ok, true);
  assert.equal(cliResult.results[0].leaked, false);
  assert.equal(cliResult.results[0].hasKey, true);
  assert.ok(cliResult.results[0].argv.includes("--stdin-json"));
  assert.ok(cliResult.results[0].argv.includes("--external"));
  assert.ok(!cliResult.results[0].argv.includes("--help"));
  assert.deepEqual(cliResult.results[0].lines, ["--help", "中文\n换行"]);
});

test("MCP bridge and server validate and forward sourceFrameId and observe frame metadata", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-mcp-frame-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bridgeFile = path.join(dir, "mcp-bridge.json");
  const seenAct = [];
  const bridge = createMcpBridge({
    userDataDir: dir,
    state: () => ({
      busy: false,
      configured: true,
      provider: "opencode",
      model: "hy4-flash",
      version: "0.9.0",
      pid: process.pid,
      elevated: false,
    }),
    submit: async () => {},
    act: async (steps, opts) => {
      seenAct.push({ steps, opts });
      return {
        ok: true,
        kind: "done",
        text: "Executed",
        frameId: 12,
        capturedAt: 1797588000123,
        scaleFactor: 1.5,
        displayId: 1,
        imageDataUrl: "data:image/jpeg;base64,/9j/4AAQ",
      };
    },
    halt: () => {},
    observe: async ({ includeImage }) =>
      includeImage
        ? {
            activeApp: "LCEDA",
            frameId: 11,
            capturedAt: 1797588000000,
            scaleFactor: 1.5,
            displayId: 1,
            imageDataUrl: "data:image/jpeg;base64,/9j/4AAQ",
          }
        : {
            activeApp: "LCEDA",
            capturedAt: 1797588000050,
            scaleFactor: 1.5,
            displayId: 1,
            latestFrameId: 11,
          },
  });
  await bridge.start();
  t.after(() => bridge.close());

  const server = createMcpServer({ bridgeFile });

  const obs = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "opensky_observe", arguments: {} },
  });
  assert.equal(JSON.parse(obs.result.content[0].text).frameId, 11);

  const metaObs = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "opensky_observe", arguments: { includeImage: false } },
  });
  assert.equal(JSON.parse(metaObs.result.content[0].text).latestFrameId, 11);

  const actWithFrame = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "opensky_act",
      arguments: {
        sourceFrameId: 11,
        includeImage: true,
        steps: [{ action: "click", x: 100, y: 200, effect: "none" }],
      },
    },
  });
  assert.equal(seenAct[0].opts.sourceFrameId, 11);
  const actBody = JSON.parse(actWithFrame.result.content[0].text);
  assert.equal(actBody.frameId, 12);
  assert.equal(actBody.scaleFactor, 1.5);

  const badSource = await server.handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "opensky_act",
      arguments: {
        sourceFrameId: 0,
        steps: [{ action: "click", x: 100, y: 200, effect: "none" }],
      },
    },
  });
  assert.equal(badSource.result.isError, true);

  const info = JSON.parse(fs.readFileSync(bridgeFile, "utf8"));
  const badBridgeFrame = await fetch(`http://127.0.0.1:${info.port}/act`, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + info.token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      sourceFrameId: -1,
      steps: [{ action: "click", x: 100, y: 200, effect: "none" }],
    }),
  });
  assert.equal(badBridgeFrame.status, 400);
});

test("MCP bridge and server support includeControls on observe and controlId on click steps", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-mcp-ctrl-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bridgeFile = path.join(dir, "mcp-bridge.json");
  const observeCalls = [];
  const actCalls = [];

  const bridge = createMcpBridge({
    userDataDir: dir,
    state: () => ({
      busy: false,
      configured: true,
      provider: "opencode",
      model: "hy4-flash",
      version: "0.9.0",
      pid: process.pid,
    }),
    submit: async () => {},
    act: async (steps, opts) => {
      actCalls.push({ steps, opts });
      return {
        ok: true,
        kind: opts.dryRun ? "dry_run" : "done",
        dryRun: Boolean(opts.dryRun),
        text: "ok",
        steps: steps.map((step, index) => ({
          index,
          step,
          ...(step.controlId
            ? {
                control: {
                  controlId: step.controlId,
                  role: "button",
                  name: "Send",
                },
              }
            : {}),
        })),
      };
    },
    halt: () => {},
    observe: async (opts) => {
      observeCalls.push(opts);
      return {
        activeApp: "QQ",
        latestFrameId: 21,
        ...(opts.includeControls
          ? {
              controlsLeaseId: 5,
              controlsTruncated: false,
              controls: [
                {
                  controlId: "c1",
                  role: "button",
                  name: "Send",
                  x: 820,
                  y: 740,
                  left: 790,
                  top: 725,
                  w: 60,
                  h: 30,
                },
              ],
            }
          : {}),
      };
    },
  });
  await bridge.start();
  t.after(() => bridge.close());

  const server = createMcpServer({ bridgeFile });

  const obsCtrl = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "opensky_observe",
      arguments: { includeImage: false, includeControls: true },
    },
  });
  assert.equal(obsCtrl.result.isError, false);
  assert.equal(obsCtrl.result.content.length, 1);
  const obsPayload = JSON.parse(obsCtrl.result.content[0].text);
  assert.equal(obsPayload.controlsLeaseId, 5);
  assert.equal(obsPayload.controls[0].controlId, "c1");
  assert.deepEqual(observeCalls[0], {
    includeImage: false,
    region: null,
    includeControls: true,
  });

  const info = JSON.parse(fs.readFileSync(bridgeFile, "utf8"));
  const badId = await fetch(`http://127.0.0.1:${info.port}/act`, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + info.token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      steps: [{ action: "click", controlId: "x1", effect: "none" }],
    }),
  });
  assert.equal(badId.status, 400);

  const nonClickId = await fetch(`http://127.0.0.1:${info.port}/act`, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + info.token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      steps: [{ action: "scroll", dy: 120, controlId: "c1", effect: "none" }],
    }),
  });
  assert.equal(nonClickId.status, 400);

  const dryByControl = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "opensky_act",
      arguments: {
        dryRun: true,
        sourceFrameId: 21,
        steps: [{ action: "click", controlId: "c1", effect: "none" }],
      },
    },
  });
  assert.equal(dryByControl.result.isError, false);
  assert.equal(actCalls[0].opts.dryRun, true);
  assert.equal(actCalls[0].opts.sourceFrameId, 21);
  const dryPayload = JSON.parse(dryByControl.result.content[0].text);
  assert.equal(dryPayload.steps[0].control.controlId, "c1");
});

test("MCP v0.9.9+ extensions: diagnostics, skeleton/subtree observe, headless act, and CLI --doctor", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-mcp-ext-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bridgeFile = path.join(dir, "mcp-bridge.json");
  const observeCalls = [];
  const actCalls = [];

  const bridge = createMcpBridge({
    userDataDir: dir,
    state: () => ({ busy: false, version: "0.9.0", elevated: true }),
    submit: () => {},
    diagnostics: () => ({
      platform: "win32",
      elevated: true,
      displays: [{ id: 1, scaleFactor: 1.5 }],
      uia: { ready: true, lastLatencyMs: 22.1 },
    }),
    workflows: () => [
      { name: "find-text", steps: ["find on page"], fields: [] },
    ],
    act: async (steps, opts) => {
      actCalls.push({ steps, opts });
      return {
        ok: true,
        kind: "done",
        outcome: "confirmed",
        verification: { visibleChange: true, controlStateChanged: true },
        text: "Activated",
      };
    },
    halt: () => {},
    observe: async (opts) => {
      observeCalls.push(opts);
      return {
        activeApp: "LCEDA-Pro",
        controls: [
          {
            controlId: "c1",
            role: "panel",
            name: "Properties",
            container: true,
            childCount: 8,
            x: 850,
            y: 400,
            left: 700,
            top: 100,
            w: 300,
            h: 600,
          },
        ],
      };
    },
  });
  await bridge.start();
  t.after(() => bridge.close());

  const server = createMcpServer({ bridgeFile });
  assert.equal(server.TOOLS.length, 10);

  const st = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "opensky_status", arguments: { diagnostics: true } },
  });
  const stPayload = JSON.parse(st.result.content[0].text);
  assert.equal(stPayload.diagnostics.elevated, true);
  assert.equal(stPayload.diagnostics.uia.lastLatencyMs, 22.1);

  const skel = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "opensky_observe",
      arguments: {
        includeImage: false,
        includeControls: true,
        controlsMode: "skeleton",
        controlRootId: "c1",
      },
    },
  });
  assert.equal(skel.result.isError, false);
  assert.deepEqual(observeCalls[0], {
    includeImage: false,
    region: null,
    includeControls: true,
    controlsMode: "skeleton",
    controlRootId: "c1",
  });

  const filtered = await server.handleMessage({
    jsonrpc: "2.0",
    id: 21,
    method: "tools/call",
    params: {
      name: "opensky_observe",
      arguments: {
        includeImage: false,
        includeControls: true,
        controlQuery: "role:btn save",
      },
    },
  });
  assert.equal(filtered.result.isError, false);
  assert.equal(observeCalls[1].controlQuery, "role:btn save");

  const actRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "opensky_act",
      arguments: {
        steps: [
          {
            action: "click",
            controlId: "c1",
            headless: true,
            effect: "none",
          },
        ],
        includeControls: true,
        compactControls: true,
        diffControls: true,
        controlQuery: "role:btn save",
      },
    },
  });
  const actPayload = JSON.parse(actRes.result.content[0].text);
  assert.equal(actCalls[0].steps[0].headless, true);
  assert.equal(actCalls[0].opts.includeControls, true);
  assert.equal(actCalls[0].opts.compactControls, true);
  assert.equal(actCalls[0].opts.diffControls, true);
  assert.equal(actCalls[0].opts.controlQuery, "role:btn save");
  assert.equal(actPayload.outcome, "confirmed");
  assert.equal(actPayload.verification.controlStateChanged, true);

  // Validate /workflows endpoint
  const info = JSON.parse(fs.readFileSync(bridgeFile, "utf8"));
  const wfRes = await fetch(`http://127.0.0.1:${info.port}/workflows`, {
    headers: { Authorization: "Bearer " + info.token },
  });
  assert.equal(wfRes.status, 200);
  const wfData = await wfRes.json();
  assert.equal(wfData.workflows[0].name, "find-text");

  // CLI --doctor --json runs without API keys and reports privacy-safe capabilities
  const { main: cliMain } = require("../app/headless/cli");
  const doctorDir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-doctor-"));
  t.after(() => fs.rmSync(doctorDir, { recursive: true, force: true }));
  let out = "";
  const code = await cliMain({
    argv: ["--doctor", "--json"],
    env: { APPDATA: doctorDir, XDG_CONFIG_HOME: doctorDir },
    stdout: { write: (s) => (out += s) },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  const doctor = JSON.parse(out);
  assert.equal(doctor.platform, process.platform);
  assert.equal(typeof doctor.nativeC2.binaryAvailable, "boolean");
  assert.equal(typeof doctor.nativeC2.daemonRunning, "boolean");
  assert.ok(doctor.capabilities.shortcutFamilies >= 5);
  assert.equal(doctor.capabilities.playbooksTotal, 0);
  assert.equal(out.includes(doctorDir), false);
  assert.equal(out.includes("token"), false);
});

test("trouble.unsure tailors scroll/type/click messages and main.js passes controlRootId properly", () => {
  const { unsure } = require("../app/trouble");
  const id = (s) => s;
  const scrollMsg = unsure(id, "scroll").text;
  const typeMsg = unsure(id, "type").text;
  const clickMsg = unsure(id).text;
  assert.match(scrollMsg, /scrolled/);
  assert.match(typeMsg, /typed/);
  assert.match(clickMsg, /clicked/);
  assert.equal(new Set([scrollMsg, typeMsg, clickMsg]).size, 3);

  const mcpCtrlSrc = fs.readFileSync(
    path.join(__dirname, "../app/runtime/mcp-controller.js"),
    "utf8",
  );
  assert.equal(/\brootControlId\s*,/.test(mcpCtrlSrc), false);
  assert.equal(
    (mcpCtrlSrc.match(/rootControlId:\s*controlRootId,/g) || []).length,
    3,
  );

  const { createControlLeaseStore } = require("../app/frame-ring");
  const leases = createControlLeaseStore({ capacity: 8, ttlMs: 15000 });
  const saved = leases.save({
    frameId: 1,
    items: [],
    truncated: false,
    windowId: "w1",
    activeApp: "Calculator",
    capturedAt: Date.now(),
    mode: "skeleton",
    rootControlId: null,
    includeContainers: true,
  });
  assert.equal(saved.leaseId >= 1, true);
});

test("MCP bridge isolates sessionId headers and allows region OCR with image=false", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-mcp-sess-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const observeCalls = [];
  const actCalls = [];
  const bridge = createMcpBridge({
    userDataDir: dir,
    state: () => ({ busy: false, version: "0.9.0" }),
    submit: async () => {},
    act: async (steps, opts) => {
      actCalls.push({ steps, opts });
      return {
        ok: true,
        kind: "done",
        outcome: "confirmed",
        text: "ok",
        sessionId: opts.sessionId,
      };
    },
    halt: async () => {},
    observe: async (opts) => {
      observeCalls.push(opts);
      return {
        activeApp: "Calc",
        region: opts.region || undefined,
        sessionId: opts.sessionId,
      };
    },
    notes: null,
  });
  t.after(() => bridge.close());
  const addr = await bridge.start();
  const info = JSON.parse(fs.readFileSync(bridge.filePath, "utf8"));
  const auth = { Authorization: "Bearer " + info.token };

  // region with image=false & ocr=true is allowed
  const ocrRoi = await fetch(
    `http://127.0.0.1:${addr.port}/observe?image=false&ocr=true&x=10&y=20&w=200&h=100`,
    { headers: { ...auth, "X-Opensky-Session": "client-a" } },
  );
  assert.equal(ocrRoi.status, 200);
  const ocrJson = await ocrRoi.json();
  assert.equal(ocrJson.sessionId, "client-a");
  assert.deepEqual(observeCalls[0], {
    includeImage: false,
    region: { x: 10, y: 20, w: 200, h: 100 },
    includeOcrText: true,
    sessionId: "client-a",
  });

  // region with image=false & no ocr is still rejected with 400
  const rejected = await fetch(
    `http://127.0.0.1:${addr.port}/observe?image=false&x=10&y=20&w=200&h=100`,
    { headers: { ...auth, "X-Opensky-Session": "client-b" } },
  );
  assert.equal(rejected.status, 400);

  // invalid sessionId is rejected with 400
  const badSession = await fetch(
    `http://127.0.0.1:${addr.port}/observe?image=false`,
    { headers: { ...auth, "X-Opensky-Session": "bad session!" } },
  );
  assert.equal(badSession.status, 400);

  // POST /act passes X-Opensky-Session cleanly
  const actRes = await fetch(`http://127.0.0.1:${addr.port}/act`, {
    method: "POST",
    headers: {
      ...auth,
      "Content-Type": "application/json",
      "X-Opensky-Session": "client-b",
    },
    body: JSON.stringify({
      steps: [{ action: "click", x: 100, y: 100, effect: "none" }],
    }),
  });
  assert.equal(actRes.status, 200);
  const actJson = await actRes.json();
  assert.equal(actJson.sessionId, "client-b");
  assert.equal(actCalls[0].opts.sessionId, "client-b");

  // MCP server handlers forward sessionId option and allow ROI OCR with includeImage=false
  const srv = createMcpServer({
    bridgeFile: bridge.filePath,
    sessionId: "mcp-default",
  });
  const obsRes = await srv.handlers.opensky_observe({
    includeImage: false,
    includeOcrText: true,
    region: { x: 0, y: 0, w: 300, h: 200 },
  });
  assert.equal(obsRes.ok, true);
  assert.equal(obsRes.sessionId, "mcp-default");
});

test("MCP bridge preserves task meta without imageDataUrl, redacts /run summary, scopes tasks by session, and forwards controlsLeaseId", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-mcp-p0p1-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const observeCalls = [];
  const actCalls = [];

  const bridge = createMcpBridge({
    userDataDir: dir,
    state: () => ({ busy: false, configured: true, version: "0.9.0" }),
    submit: async () => {
      setTimeout(() => {
        bridge.notifyEnd("done", "Finished secret task");
      }, 15);
    },
    act: async (steps, opts) => {
      actCalls.push({ steps, opts });
      return {
        ok: false,
        kind: "notice",
        outcome: "unverified",
        verification: { matched: false, reason: "no_change" },
        timings: { totalMs: 42 },
        frameId: 7,
        imageDataUrl: "data:image/jpeg;base64,HUGE",
        text: "Could not verify click",
        sessionId: opts.sessionId,
      };
    },
    observe: async (opts) => {
      observeCalls.push(opts);
      return {
        activeApp: "Calc",
        frameId: 7,
        controlsLeaseId: opts.controlsLeaseId ?? 3,
        sessionId: opts.sessionId,
      };
    },
    halt: async () => {},
  });
  t.after(() => bridge.close());

  const addr = await bridge.start();
  const info = JSON.parse(fs.readFileSync(bridge.filePath, "utf8"));
  const auth = { Authorization: "Bearer " + info.token };

  // P1-2: /run summary redacted & session scoped
  const secretPrompt = "my-very-secret-prompt-12345";
  const runRes = await fetch(`http://127.0.0.1:${addr.port}/run`, {
    method: "POST",
    headers: {
      ...auth,
      "Content-Type": "application/json",
      "X-Opensky-Session": "sess-a",
    },
    body: JSON.stringify({ text: secretPrompt, waitMs: 5000 }),
  });
  assert.equal(runRes.status, 200);
  const runData = await runRes.json();

  const tasksA = await fetch(`http://127.0.0.1:${addr.port}/tasks`, {
    headers: { ...auth, "X-Opensky-Session": "sess-a" },
  });
  const tasksAJson = await tasksA.json();
  assert.equal(tasksAJson.tasks.length, 1);
  assert.equal(
    tasksAJson.tasks[0].summary,
    `run (${secretPrompt.length} chars)`,
  );
  assert.equal(tasksAJson.tasks[0].summary.includes(secretPrompt), false);

  const tasksB = await fetch(`http://127.0.0.1:${addr.port}/tasks`, {
    headers: { ...auth, "X-Opensky-Session": "sess-b" },
  });
  const tasksBJson = await tasksB.json();
  assert.equal(tasksBJson.tasks.length, 0);

  const crossSessionTask = await fetch(
    `http://127.0.0.1:${addr.port}/tasks/${runData.taskId}`,
    { headers: { ...auth, "X-Opensky-Session": "sess-b" } },
  );
  assert.equal(crossSessionTask.status, 404);

  // P1-1 / P1-3: controlsLeaseId forwarded on GET /observe & POST /act; invalid -> 400
  const obsRes = await fetch(
    `http://127.0.0.1:${addr.port}/observe?image=false&controls=true&controlsLeaseId=9`,
    { headers: { ...auth, "X-Opensky-Session": "sess-a" } },
  );
  assert.equal(obsRes.status, 200);
  assert.equal(observeCalls[0].controlsLeaseId, 9);

  const badObsLease = await fetch(
    `http://127.0.0.1:${addr.port}/observe?image=false&controlsLeaseId=0`,
    { headers: { ...auth, "X-Opensky-Session": "sess-a" } },
  );
  assert.equal(badObsLease.status, 400);

  const badActLease = await fetch(`http://127.0.0.1:${addr.port}/act`, {
    method: "POST",
    headers: {
      ...auth,
      "Content-Type": "application/json",
      "X-Opensky-Session": "sess-a",
    },
    body: JSON.stringify({
      controlsLeaseId: -1,
      steps: [{ action: "click", x: 10, y: 10, effect: "none" }],
    }),
  });
  assert.equal(badActLease.status, 400);

  // P0-2: unverifiedClick returns ok:false, kind:notice, outcome:unverified and retains meta without imageDataUrl
  const actRes = await fetch(`http://127.0.0.1:${addr.port}/act`, {
    method: "POST",
    headers: {
      ...auth,
      "Content-Type": "application/json",
      "X-Opensky-Session": "sess-a",
    },
    body: JSON.stringify({
      controlsLeaseId: 9,
      steps: [{ action: "click", x: 50, y: 50, effect: "none" }],
    }),
  });
  assert.equal(actRes.status, 200);
  const actJson = await actRes.json();
  assert.equal(actCalls[0].opts.controlsLeaseId, 9);
  assert.equal(actJson.ok, false);
  assert.equal(actJson.kind, "notice");
  assert.equal(actJson.outcome, "unverified");

  const actTaskRes = await fetch(
    `http://127.0.0.1:${addr.port}/tasks/${actJson.taskId}`,
    { headers: { ...auth, "X-Opensky-Session": "sess-a" } },
  );
  assert.equal(actTaskRes.status, 200);
  const actTaskJson = await actTaskRes.json();
  assert.equal(actTaskJson.task.outcome, "unverified");
  assert.deepEqual(actTaskJson.task.verification, {
    matched: false,
    reason: "no_change",
  });
  assert.deepEqual(actTaskJson.task.timings, { totalMs: 42 });
  assert.equal(actTaskJson.task.frameId, 7);
  assert.equal("imageDataUrl" in actTaskJson.task, false);
});

test("opensky_gui_launch attaches error handler when spawn hits ENOENT", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-mcp-enoent-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mcp = createMcpServer({
    guiPath: "nonexistent-opensky-binary-xyz-99999",
    bridgeFile: path.join(dir, "mcp-bridge.json"),
    env: {},
  });
  await assert.rejects(
    () => mcp.handlers.opensky_gui_launch({ waitMs: 1000 }),
    /did not expose its local bridge/,
  );
});

test("POST /stop scopes by sessionId and protects another active session", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-mcp-stop-scope-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const halted = [];
  const cleared = [];
  let releaseRun;
  const bridge = createMcpBridge({
    userDataDir: dir,
    state: () => ({
      busy: false,
      configured: true,
      provider: "opencode",
      model: "hy4-flash",
      version: "0.9.0",
      pid: process.pid,
    }),
    submit: () => new Promise((r) => (releaseRun = r)),
    halt: (opts) => halted.push(opts),
    clearSession: (sid) => cleared.push(sid),
  });
  t.after(() => bridge.close());
  const addr = await bridge.start();
  const info = JSON.parse(
    fs.readFileSync(path.join(dir, "mcp-bridge.json"), "utf8"),
  );
  const auth = {
    Authorization: "Bearer " + info.token,
    "Content-Type": "application/json",
  };
  const runRes = await fetch(`http://127.0.0.1:${addr.port}/run`, {
    method: "POST",
    headers: { ...auth, "X-Opensky-Session": "sess-owner" },
    body: JSON.stringify({ text: "long task", waitMs: 0 }),
  });
  assert.equal(runRes.status, 202);

  // Different session calling /stop does NOT abort sess-owner
  const otherStop = await fetch(`http://127.0.0.1:${addr.port}/stop`, {
    method: "POST",
    headers: { ...auth, "X-Opensky-Session": "sess-other" },
    body: JSON.stringify({}),
  });
  assert.equal(otherStop.status, 200);
  const otherJson = await otherStop.json();
  assert.equal(otherJson.stopped, false);
  assert.equal(otherJson.reason, "other_session_active");
  assert.deepEqual(cleared, ["sess-other"]);
  assert.equal(halted.length, 0);

  // Explicit scope: "all" stops globally
  const allStop = await fetch(`http://127.0.0.1:${addr.port}/stop`, {
    method: "POST",
    headers: { ...auth, "X-Opensky-Session": "sess-other" },
    body: JSON.stringify({ scope: "all" }),
  });
  assert.equal(allStop.status, 200);
  const allJson = await allStop.json();
  assert.equal(allJson.stopped, true);
  assert.equal(allJson.scope, "all");
  assert.equal(halted.length, 1);
  releaseRun?.();
});

test("package.json metadata points exclusively to HJP-520/opendive", () => {
  const pkg = require("../package.json");
  assert.match(String(pkg.repository?.url || ""), /HJP-520\/opendive/);
  assert.match(String(pkg.homepage || ""), /HJP-520\/opendive/);
  assert.match(String(pkg.bugs?.url || ""), /HJP-520\/opendive/);
  assert.doesNotMatch(String(pkg.repository?.url || ""), /saadkamal\/opensky/);
  assert.doesNotMatch(String(pkg.homepage || ""), /saadkamal\/opensky/);
  assert.doesNotMatch(String(pkg.bugs?.url || ""), /saadkamal\/opensky/);
});
