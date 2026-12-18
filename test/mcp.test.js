const Module = require("node:module");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const loaded = [];
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === "electron") loaded.push(request);
  return load.call(this, request, ...rest);
};

const { createMcpBridge } = require("../app/mcp-bridge");
const { createMcpServer, TOOLS } = require("../app/headless/mcp");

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
