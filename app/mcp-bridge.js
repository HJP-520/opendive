const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { validate } = require("./commands");
const { normalizeApp } = require("./app-notes");
const { normalizeSessionId } = require("./runtime/session-manager");
const {
  resolveAppShortcut,
  listAppShortcuts,
} = require("./runtime/app-shortcuts");

const MAX_BODY_BYTES = 32 * 1024;
const MAX_TEXT_LENGTH = 2000;
const MAX_TASKS = 50;
const DEFAULT_WAIT_MS = 60000;
const DEFAULT_ACT_WAIT_MS = 30000;
const MAX_WAIT_MS = 300000;

function validBearer(header, expected) {
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const actual = Buffer.from(header.slice(7).trim(), "utf8");
  const target = Buffer.from(expected, "utf8");
  return (
    actual.length === target.length && crypto.timingSafeEqual(actual, target)
  );
}

function validHost(header, port) {
  if (typeof header !== "string") return false;
  const normalized = header.trim().toLowerCase();
  return (
    normalized === `127.0.0.1:${port}` ||
    normalized === `localhost:${port}` ||
    normalized === `[::1]:${port}`
  );
}

function parseObserveRegion(searchParams) {
  const keys = ["x", "y", "w", "h"];
  const present = keys.filter((k) => searchParams.has(k));
  if (!present.length) return null;
  if (present.length !== keys.length) {
    throw Object.assign(Error("Invalid region."), { status: 400 });
  }
  const region = {};
  for (const key of keys) {
    const val = Number(searchParams.get(key));
    if (!Number.isFinite(val)) {
      throw Object.assign(Error("Invalid region."), { status: 400 });
    }
    region[key] = val;
  }
  if (
    region.x < 0 ||
    region.y < 0 ||
    region.w <= 0 ||
    region.h <= 0 ||
    region.x + region.w > 1000 ||
    region.y + region.h > 1000
  ) {
    throw Object.assign(Error("Invalid region."), { status: 400 });
  }
  return region;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(
          Object.assign(Error("Request body too large."), { status: 413 }),
        );
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(Error("Invalid JSON body."), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function clampWait(rawWait, fallback) {
  return typeof rawWait === "number" && Number.isFinite(rawWait)
    ? Math.max(0, Math.min(MAX_WAIT_MS, rawWait))
    : fallback;
}

function statusFromKind(ok, kind) {
  if (ok) return "completed";
  if (kind === "paused") return "paused";
  if (kind === "stopped") return "stopped";
  if (kind === "notice") return "notice";
  return "error";
}

function createMcpBridge({
  userDataDir,
  state,
  submit,
  act,
  halt,
  observe,
  waitFor = null,
  clearSession = null,
  notes,
  playbooks = null,
  diagnostics = null,
  workflows = null,
}) {
  const token = crypto.randomBytes(32).toString("hex");
  const filePath = userDataDir ? path.join(userDataDir, "mcp-bridge.json") : "";
  let server = null;
  let listenPort = 0;
  let nextTaskId = 1;
  const tasks = new Map();
  let activeTask = null;

  function pruneTasks() {
    while (tasks.size > MAX_TASKS) {
      let oldest = null;
      for (const [id] of tasks) {
        if (activeTask?.id !== id) {
          oldest = id;
          break;
        }
      }
      if (oldest == null) break;
      tasks.delete(oldest);
    }
  }

  function snapshotTask(task) {
    return {
      id: task.id,
      type: task.type,
      summary: task.summary,
      status: task.status,
      ok: task.ok,
      kind: task.kind,
      text: task.text,
      createdAt: task.createdAt,
      finishedAt: task.finishedAt,
      ...(task.sessionId ? { sessionId: task.sessionId } : {}),
      ...(task.notice ? { notice: task.notice } : {}),
      ...(task.meta || {}),
    };
  }

  function createTask(type, summary, sessionId = null) {
    const task = {
      id: nextTaskId++,
      type,
      summary,
      sessionId: sessionId || null,
      status: "running",
      ok: null,
      kind: "running",
      text: "",
      createdAt: Date.now(),
      finishedAt: null,
      notice: undefined,
      meta: null,
      waiters: [],
    };
    tasks.set(task.id, task);
    pruneTasks();
    activeTask = task;
    return task;
  }

  function settleTask(task, payload, extraResponse = null) {
    if (!task || task.status !== "running") return;
    if (activeTask === task) activeTask = null;
    task.ok = Boolean(payload.ok);
    task.kind = payload.kind || (task.ok ? "done" : "error");
    task.text = typeof payload.text === "string" ? payload.text : "";
    task.status = statusFromKind(task.ok, task.kind);
    task.finishedAt = Date.now();
    if (payload.notice) task.notice = payload.notice;
    if (extraResponse && typeof extraResponse === "object") {
      const { imageDataUrl: _omit, ...meta } = extraResponse;
      task.meta = Object.keys(meta).length ? meta : null;
    }
    const response = {
      ok: task.ok,
      taskId: task.id,
      kind: task.kind,
      text: task.text,
      ...(task.notice ? { notice: task.notice } : {}),
      ...(extraResponse || {}),
    };
    const waiters = task.waiters.splice(0);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(response);
    }
  }

  function waitTask(task, waitMs) {
    if (task.status !== "running") {
      return Promise.resolve({
        ok: task.ok,
        taskId: task.id,
        kind: task.kind,
        text: task.text,
        ...(task.notice ? { notice: task.notice } : {}),
        ...(task.meta || {}),
      });
    }
    return new Promise((resolve) => {
      const entry = { resolve, timer: null };
      entry.timer = setTimeout(() => {
        const idx = task.waiters.indexOf(entry);
        if (idx >= 0) task.waiters.splice(idx, 1);
        resolve({
          ok: true,
          pending: true,
          taskId: task.id,
          kind: "running",
          text: "Request submitted to Opensky GUI and still running.",
        });
      }, waitMs);
      entry.timer.unref?.();
      task.waiters.push(entry);
    });
  }

  function notifyEnd(kind, data) {
    if (!activeTask) return;
    if (activeTask.type !== "run" && kind !== "stopped") return;
    const ok = kind === "done" || kind === "reply";
    const text =
      kind === "notice" && data && typeof data === "object"
        ? [data.title, data.text].filter(Boolean).join(": ")
        : typeof data === "string"
          ? data
          : "";
    settleTask(activeTask, {
      ok,
      kind,
      text,
      ...(kind === "notice" && data && typeof data === "object"
        ? { notice: data }
        : {}),
    });
  }

  async function handleRequest(req, res) {
    if (req.headers.origin !== undefined) {
      return sendJson(res, 403, { ok: false, error: "Forbidden origin." });
    }
    if (listenPort > 0 && !validHost(req.headers.host, listenPort)) {
      return sendJson(res, 403, { ok: false, error: "Forbidden host." });
    }
    if (!validBearer(req.headers.authorization, token)) {
      return sendJson(res, 401, { ok: false, error: "Unauthorized" });
    }
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (req.method === "GET" && pathname === "/status") {
      const includeDiagnostics = url.searchParams.get("diagnostics") === "true";
      let diagPayload;
      if (includeDiagnostics && diagnostics) {
        try {
          diagPayload = await diagnostics();
        } catch (error) {
          diagPayload = { error: error?.message || "Diagnostics unavailable." };
        }
      }
      return sendJson(res, 200, {
        ok: true,
        ...state(),
        activeTaskId: activeTask?.id ?? null,
        ...(diagPayload !== undefined ? { diagnostics: diagPayload } : {}),
      });
    }
    if (req.method === "GET" && pathname === "/diagnostics") {
      if (!diagnostics) {
        return sendJson(res, 501, {
          ok: false,
          error: "Diagnostics are unavailable.",
        });
      }
      try {
        return sendJson(res, 200, {
          ok: true,
          diagnostics: await diagnostics(),
        });
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: error.message });
      }
    }
    if (req.method === "GET" && pathname === "/workflows") {
      if (!workflows) {
        return sendJson(res, 501, {
          ok: false,
          error: "Workflow listing is unavailable.",
        });
      }
      try {
        return sendJson(res, 200, {
          ok: true,
          workflows: await workflows(),
        });
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: error.message });
      }
    }
    if (req.method === "GET" && pathname === "/tasks") {
      let sessionId = null;
      try {
        sessionId = normalizeSessionId(
          req.headers["x-opensky-session"] ?? url.searchParams.get("sessionId"),
        );
      } catch (error) {
        return sendJson(res, error.status || 400, {
          ok: false,
          error: error.message,
        });
      }
      const rawLimit = url.searchParams.get("limit");
      const parsed = rawLimit === null ? 20 : Number(rawLimit);
      const limit = Number.isInteger(parsed)
        ? Math.max(1, Math.min(MAX_TASKS, parsed))
        : 20;
      const list = [...tasks.values()]
        .filter((t) => !sessionId || t.sessionId === sessionId)
        .reverse()
        .slice(0, limit)
        .map(snapshotTask);
      return sendJson(res, 200, { ok: true, tasks: list });
    }
    if (req.method === "GET") {
      const match = /^\/tasks\/(\d+)$/.exec(pathname);
      if (match) {
        let sessionId = null;
        try {
          sessionId = normalizeSessionId(
            req.headers["x-opensky-session"] ??
              url.searchParams.get("sessionId"),
          );
        } catch (error) {
          return sendJson(res, error.status || 400, {
            ok: false,
            error: error.message,
          });
        }
        const task = tasks.get(Number(match[1]));
        if (!task || (sessionId && task.sessionId !== sessionId))
          return sendJson(res, 404, { ok: false, error: "Task not found." });
        return sendJson(res, 200, { ok: true, task: snapshotTask(task) });
      }
    }
    if (req.method === "GET" && pathname === "/observe") {
      if (!observe) {
        return sendJson(res, 501, {
          ok: false,
          error: "Screen observation is unavailable.",
        });
      }
      const includeImage = url.searchParams.get("image") !== "false";
      const includeControls = url.searchParams.get("controls") === "true";
      const compactControls =
        url.searchParams.get("compactControls") === "true";
      const diffControls = url.searchParams.get("diffControls") === "true";
      const annotate = url.searchParams.get("annotate") === "true";
      const includeOcrText = url.searchParams.get("ocr") === "true";
      const includeWindows = url.searchParams.get("windows") === "true";
      const rawControlsMode = url.searchParams.get("controlsMode");
      const controlsMode =
        rawControlsMode == null || rawControlsMode === ""
          ? "interactive"
          : rawControlsMode;
      if (!["interactive", "skeleton"].includes(controlsMode)) {
        return sendJson(res, 400, {
          ok: false,
          error: "Invalid controlsMode.",
        });
      }
      const rawControlRootId = url.searchParams.get("controlRootId");
      const controlRootId =
        rawControlRootId == null || rawControlRootId === ""
          ? null
          : rawControlRootId;
      if (controlRootId !== null) {
        if (!includeControls) {
          return sendJson(res, 400, {
            ok: false,
            error: "controlRootId requires controls=true.",
          });
        }
        if (!/^c[1-9]\d{0,3}$/.test(controlRootId)) {
          return sendJson(res, 400, {
            ok: false,
            error: "Invalid controlRootId.",
          });
        }
      }
      const rawControlQuery = url.searchParams.get("controlQuery");
      const controlQuery =
        rawControlQuery == null || rawControlQuery.trim() === ""
          ? null
          : rawControlQuery.trim();
      if (controlQuery !== null && controlQuery.length > 160) {
        return sendJson(res, 400, {
          ok: false,
          error: "controlQuery must be at most 160 characters.",
        });
      }
      let region = null;
      try {
        region = parseObserveRegion(url.searchParams);
      } catch (error) {
        return sendJson(res, error.status || 400, {
          ok: false,
          error: error.message,
        });
      }
      let sessionId = null;
      try {
        sessionId = normalizeSessionId(
          req.headers["x-opensky-session"] ?? url.searchParams.get("sessionId"),
        );
      } catch (error) {
        return sendJson(res, error.status || 400, {
          ok: false,
          error: error.message,
        });
      }
      const rawControlsLeaseId = url.searchParams.get("controlsLeaseId");
      const controlsLeaseId =
        rawControlsLeaseId == null || rawControlsLeaseId === ""
          ? null
          : Number(rawControlsLeaseId);
      if (
        controlsLeaseId !== null &&
        (!Number.isInteger(controlsLeaseId) || controlsLeaseId < 1)
      ) {
        return sendJson(res, 400, {
          ok: false,
          error: "Invalid controlsLeaseId.",
        });
      }
      if (region && !includeImage && !includeOcrText) {
        return sendJson(res, 400, {
          ok: false,
          error: "region requires image=true or ocr=true.",
        });
      }
      try {
        const snapshot = await observe({
          includeImage,
          region,
          ...(includeControls ? { includeControls: true } : {}),
          ...(includeOcrText ? { includeOcrText: true } : {}),
          ...(includeWindows ? { includeWindows: true } : {}),
          ...(controlsMode !== "interactive" ? { controlsMode } : {}),
          ...(controlRootId !== null ? { controlRootId } : {}),
          ...(controlQuery !== null ? { controlQuery } : {}),
          ...(controlsLeaseId !== null ? { controlsLeaseId } : {}),
          ...(compactControls ? { compactControls: true } : {}),
          ...(diffControls ? { diffControls: true } : {}),
          ...(annotate ? { annotate: true } : {}),
          ...(sessionId ? { sessionId } : {}),
        });
        return sendJson(res, 200, { ok: true, ...state(), ...snapshot });
      } catch (error) {
        const statusCode = error?.status || 500;
        return sendJson(res, statusCode, { ok: false, error: error.message });
      }
    }
    if (req.method === "POST" && pathname === "/wait_for") {
      if (!waitFor) {
        return sendJson(res, 501, {
          ok: false,
          error: "wait_for is unavailable.",
        });
      }
      let body;
      try {
        body = await readJson(req);
      } catch (error) {
        return sendJson(res, error.status || 400, {
          ok: false,
          error: error.message,
        });
      }
      const includeImage = body.includeImage !== false;
      const includeControls = Boolean(body.includeControls);
      const compactControls = Boolean(body.compactControls);
      const diffControls = Boolean(body.diffControls);
      const annotate = Boolean(body.annotate);
      const includeOcrText = Boolean(body.includeOcrText);
      const includeWindows = Boolean(body.includeWindows);
      const controlsMode =
        body.controlsMode == null || body.controlsMode === ""
          ? "interactive"
          : body.controlsMode;
      if (!["interactive", "skeleton"].includes(controlsMode)) {
        return sendJson(res, 400, {
          ok: false,
          error: "Invalid controlsMode.",
        });
      }
      const controlRootId =
        body.controlRootId == null || body.controlRootId === ""
          ? null
          : body.controlRootId;
      if (controlRootId !== null) {
        if (!includeControls) {
          return sendJson(res, 400, {
            ok: false,
            error: "controlRootId requires includeControls=true.",
          });
        }
        if (
          typeof controlRootId !== "string" ||
          !/^c[1-9]\d{0,3}$/.test(controlRootId)
        ) {
          return sendJson(res, 400, {
            ok: false,
            error: "Invalid controlRootId.",
          });
        }
      }
      const controlsLeaseId =
        body.controlsLeaseId == null ? null : Number(body.controlsLeaseId);
      if (
        controlsLeaseId !== null &&
        (!Number.isInteger(controlsLeaseId) || controlsLeaseId < 1)
      ) {
        return sendJson(res, 400, {
          ok: false,
          error: "Invalid controlsLeaseId.",
        });
      }
      let controlQuery = null;
      if (body.controlQuery != null && body.controlQuery !== "") {
        if (
          typeof body.controlQuery !== "string" ||
          body.controlQuery.trim().length > 160
        ) {
          return sendJson(res, 400, {
            ok: false,
            error: "Invalid controlQuery.",
          });
        }
        controlQuery = body.controlQuery.trim() || null;
      }
      let region = null;
      if (body.region != null) {
        if (
          typeof body.region !== "object" ||
          Array.isArray(body.region) ||
          ![body.region.x, body.region.y, body.region.w, body.region.h].every(
            (n) => Number.isFinite(n),
          ) ||
          body.region.x < 0 ||
          body.region.y < 0 ||
          body.region.w <= 0 ||
          body.region.h <= 0 ||
          body.region.x + body.region.w > 1000 ||
          body.region.y + body.region.h > 1000
        ) {
          return sendJson(res, 400, { ok: false, error: "Invalid region." });
        }
        region = {
          x: body.region.x,
          y: body.region.y,
          w: body.region.w,
          h: body.region.h,
        };
      }
      let sessionId = null;
      try {
        sessionId = normalizeSessionId(
          req.headers["x-opensky-session"] ?? body.sessionId,
        );
      } catch (error) {
        return sendJson(res, error.status || 400, {
          ok: false,
          error: error.message,
        });
      }
      try {
        const resPayload = await waitFor({
          waitFor: body.waitFor,
          includeImage,
          region,
          ...(includeControls ? { includeControls: true } : {}),
          ...(includeOcrText ? { includeOcrText: true } : {}),
          ...(includeWindows ? { includeWindows: true } : {}),
          ...(controlsMode !== "interactive" ? { controlsMode } : {}),
          ...(controlRootId !== null ? { controlRootId } : {}),
          ...(controlQuery !== null ? { controlQuery } : {}),
          ...(controlsLeaseId !== null ? { controlsLeaseId } : {}),
          ...(compactControls ? { compactControls: true } : {}),
          ...(diffControls ? { diffControls: true } : {}),
          ...(annotate ? { annotate: true } : {}),
          ...(sessionId ? { sessionId } : {}),
        });
        const ok = resPayload?.ok !== false;
        return sendJson(res, 200, { ok, ...state(), ...resPayload });
      } catch (error) {
        const statusCode = error?.status || 500;
        return sendJson(res, statusCode, { ok: false, error: error.message });
      }
    }
    if (req.method === "GET" && pathname === "/shortcuts") {
      const app = url.searchParams.get("app") || "";
      const q = url.searchParams.get("query") || "";
      return sendJson(res, 200, {
        ok: true,
        app,
        matched: q ? resolveAppShortcut(q, app) : null,
        shortcuts: listAppShortcuts(app),
      });
    }
    if (req.method === "GET" && pathname === "/playbooks") {
      if (!playbooks) {
        return sendJson(res, 501, {
          ok: false,
          error: "Playbooks are unavailable.",
        });
      }
      try {
        const app = url.searchParams.get("app") || undefined;
        const q = url.searchParams.get("query") || "";
        const list = q ? playbooks.match(app, q) : playbooks.list(app);
        return sendJson(res, 200, {
          ok: true,
          playbooks: list,
          stats: playbooks.stats(),
        });
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: error.message });
      }
    }
    if (req.method === "POST" && pathname === "/playbooks") {
      if (!playbooks) {
        return sendJson(res, 501, {
          ok: false,
          error: "Playbooks are unavailable.",
        });
      }
      let body;
      try {
        body = await readJson(req);
      } catch (error) {
        return sendJson(res, error.status || 400, {
          ok: false,
          error: error.message,
        });
      }
      try {
        const action = body.action;
        if (action === "save") {
          const playbook = playbooks.save(body);
          return sendJson(res, 200, { ok: true, playbook });
        }
        if (action === "remove") {
          return sendJson(res, 200, {
            ok: true,
            removed: playbooks.remove(body.id),
          });
        }
        if (action === "recordOutcome") {
          const playbook = playbooks.recordOutcome(body.id, {
            ok: Boolean(body.ok),
          });
          if (!playbook) {
            return sendJson(res, 404, {
              ok: false,
              error: "Playbook not found.",
            });
          }
          return sendJson(res, 200, { ok: true, playbook });
        }
        if (action === "bind") {
          const bound = playbooks.bind(body.id, body.params || {});
          return sendJson(res, 200, { ok: true, bound });
        }
        return sendJson(res, 400, {
          ok: false,
          error: "Unsupported playbook action.",
        });
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: error.message });
      }
    }
    if (req.method === "GET" && pathname === "/notes") {
      if (!notes) {
        return sendJson(res, 501, {
          ok: false,
          error: "App notes are unavailable.",
        });
      }
      try {
        const app = url.searchParams.get("app");
        return sendJson(res, 200, {
          ok: true,
          notes: notes.list(app || undefined),
        });
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: error.message });
      }
    }
    if (req.method === "POST" && pathname === "/notes") {
      if (!notes) {
        return sendJson(res, 501, {
          ok: false,
          error: "App notes are unavailable.",
        });
      }
      let body;
      try {
        body = await readJson(req);
      } catch (error) {
        return sendJson(res, error.status || 400, {
          ok: false,
          error: error.message,
        });
      }
      try {
        const action = body.action;
        const app = body.app;
        if (action === "add") {
          return sendJson(res, 200, {
            ok: true,
            app: normalizeApp(app),
            notes: notes.add(app, body.note),
          });
        }
        if (action === "remove") {
          return sendJson(res, 200, {
            ok: true,
            app: normalizeApp(app),
            notes: notes.remove(app, body.index),
          });
        }
        if (action === "clear") {
          return sendJson(res, 200, {
            ok: true,
            app: normalizeApp(app),
            notes: notes.clear(app),
          });
        }
        return sendJson(res, 400, {
          ok: false,
          error: "Unsupported notes action.",
        });
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: error.message });
      }
    }
    if (req.method === "POST" && pathname === "/stop") {
      try {
        const body = await readJson(req).catch(() => ({}));
        const reqSession = normalizeSessionId(
          req.headers["x-opensky-session"] || body.sessionId,
        );
        const scope =
          body.scope === "all" ? "all" : reqSession ? "session" : "all";
        if (
          scope === "session" &&
          activeTask &&
          activeTask.sessionId &&
          activeTask.sessionId !== reqSession
        ) {
          clearSession?.(reqSession);
          return sendJson(res, 200, {
            ok: true,
            stopped: false,
            scope: "session",
            sessionId: reqSession,
            reason: "other_session_active",
          });
        }
        await halt({ sessionId: reqSession, scope });
        if (
          activeTask &&
          (scope === "all" ||
            !activeTask.sessionId ||
            activeTask.sessionId === reqSession)
        ) {
          settleTask(activeTask, {
            ok: false,
            kind: "stopped",
            text: "Stopped",
          });
        }
        return sendJson(res, 200, {
          ok: true,
          stopped: true,
          scope,
          ...(reqSession ? { sessionId: reqSession } : {}),
        });
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: error.message });
      }
    }
    if (req.method === "POST" && pathname === "/run") {
      let body;
      try {
        body = await readJson(req);
      } catch (error) {
        return sendJson(res, error.status || 400, {
          ok: false,
          error: error.message,
        });
      }
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text || text.length > MAX_TEXT_LENGTH) {
        return sendJson(res, 400, {
          ok: false,
          error: "Provide a non-empty text request up to 2000 characters.",
        });
      }
      const current = state();
      if (current.busy || activeTask) {
        return sendJson(res, 409, {
          ok: false,
          error: "Opensky GUI is currently busy with another request.",
        });
      }
      let sessionId = null;
      try {
        sessionId = normalizeSessionId(
          req.headers["x-opensky-session"] ?? body.sessionId,
        );
      } catch (error) {
        return sendJson(res, error.status || 400, {
          ok: false,
          error: error.message,
        });
      }
      const waitMs = clampWait(body.waitMs, DEFAULT_WAIT_MS);
      const task = createTask("run", `run (${text.length} chars)`, sessionId);
      const pendingPromise = waitMs > 0 ? waitTask(task, waitMs) : null;

      Promise.resolve(submit(text))
        .then(() => {
          // Setup/not-configured returns immediately without calling end().
          if (task.status === "running" && !state().busy) {
            settleTask(task, {
              ok: false,
              kind: "setup",
              text: "Opensky has no AI configured yet for this request. Finish setup or configure an API key.",
            });
          }
        })
        .catch((error) => {
          settleTask(task, {
            ok: false,
            kind: "error",
            text: error?.message || "Request failed.",
          });
        });

      if (waitMs === 0) {
        return sendJson(res, 202, {
          ok: true,
          pending: true,
          taskId: task.id,
          kind: "accepted",
          text: "Request submitted to Opensky GUI.",
        });
      }
      return sendJson(res, 200, await pendingPromise);
    }
    if (req.method === "POST" && pathname === "/act") {
      if (!act) {
        return sendJson(res, 501, {
          ok: false,
          error: "Direct step execution is unavailable.",
        });
      }
      let body;
      try {
        body = await readJson(req);
      } catch (error) {
        return sendJson(res, error.status || 400, {
          ok: false,
          error: error.message,
        });
      }
      if (!Array.isArray(body.steps) || !body.steps.length) {
        return sendJson(res, 400, {
          ok: false,
          error: "Provide a non-empty steps array.",
        });
      }
      try {
        validate(body.steps, { requireEffect: true });
      } catch (error) {
        return sendJson(res, 400, {
          ok: false,
          error: error?.message || "Invalid steps.",
        });
      }
      let sessionId = null;
      try {
        sessionId = normalizeSessionId(
          req.headers["x-opensky-session"] ?? body.sessionId,
        );
      } catch (error) {
        return sendJson(res, error.status || 400, {
          ok: false,
          error: error.message,
        });
      }
      const sourceFrameId =
        body.sourceFrameId == null ? null : body.sourceFrameId;
      if (
        sourceFrameId !== null &&
        (!Number.isInteger(sourceFrameId) || sourceFrameId < 1)
      ) {
        return sendJson(res, 400, {
          ok: false,
          error: "Invalid sourceFrameId.",
        });
      }
      const controlsLeaseId =
        body.controlsLeaseId == null ? null : body.controlsLeaseId;
      if (
        controlsLeaseId !== null &&
        (!Number.isInteger(controlsLeaseId) || controlsLeaseId < 1)
      ) {
        return sendJson(res, 400, {
          ok: false,
          error: "Invalid controlsLeaseId.",
        });
      }
      let actControlQuery = null;
      if (body.controlQuery != null && body.controlQuery !== "") {
        if (
          typeof body.controlQuery !== "string" ||
          body.controlQuery.trim().length > 160
        ) {
          return sendJson(res, 400, {
            ok: false,
            error: "Invalid controlQuery.",
          });
        }
        actControlQuery = body.controlQuery.trim() || null;
      }
      if (Boolean(body.dryRun)) {
        try {
          const preview = await act(body.steps, {
            includeImage: false,
            dryRun: true,
            ...(sourceFrameId !== null ? { sourceFrameId } : {}),
            ...(controlsLeaseId !== null ? { controlsLeaseId } : {}),
            ...(sessionId ? { sessionId } : {}),
          });
          return sendJson(res, 200, {
            ok: true,
            ...preview,
            dryRun: true,
            executed: false,
            preApproved: false,
          });
        } catch (error) {
          return sendJson(res, 400, {
            ok: false,
            dryRun: true,
            executed: false,
            preApproved: false,
            error: error?.message || "Dry run failed.",
          });
        }
      }
      const current = state();
      if (current.busy || activeTask) {
        return sendJson(res, 409, {
          ok: false,
          error: "Opensky GUI is currently busy with another request.",
        });
      }
      const waitMs = clampWait(body.waitMs, DEFAULT_ACT_WAIT_MS);
      const summary = body.steps.map((s) => s.action).join(", ");
      const task = createTask("act", summary, sessionId);
      const pendingPromise = waitMs > 0 ? waitTask(task, waitMs) : null;

      Promise.resolve(
        act(body.steps, {
          includeImage: Boolean(body.includeImage),
          ...(body.includeControls ? { includeControls: true } : {}),
          ...(body.compactControls ? { compactControls: true } : {}),
          ...(body.diffControls ? { diffControls: true } : {}),
          ...(actControlQuery ? { controlQuery: actControlQuery } : {}),
          dryRun: false,
          ...(sourceFrameId !== null ? { sourceFrameId } : {}),
          ...(controlsLeaseId !== null ? { controlsLeaseId } : {}),
          ...(sessionId ? { sessionId } : {}),
        }),
      )
        .then((resPayload) => {
          const {
            imageDataUrl,
            activeApp,
            bounds,
            cursor,
            frameId,
            capturedAt,
            scaleFactor,
            displayId,
            outcome,
            verification,
            blockingModal,
            imeComposing,
            timings,
            controls,
            controlsReturned,
            controlsTruncated,
            controlsLeaseId,
            controlsFrameId,
            controlQuery: resControlQuery,
            controlsCompact,
            controlsDiff,
            loopWarning,
            recovery,
            sessionId: resSessionId,
            ...rest
          } = resPayload || {};
          const extra = {
            ...(activeApp !== undefined ? { activeApp } : {}),
            ...(bounds !== undefined ? { bounds } : {}),
            ...(cursor !== undefined ? { cursor } : {}),
            ...(frameId !== undefined ? { frameId } : {}),
            ...(capturedAt !== undefined ? { capturedAt } : {}),
            ...(scaleFactor !== undefined ? { scaleFactor } : {}),
            ...(displayId !== undefined ? { displayId } : {}),
            ...(outcome !== undefined ? { outcome } : {}),
            ...(verification !== undefined ? { verification } : {}),
            ...(blockingModal !== undefined ? { blockingModal } : {}),
            ...(imeComposing !== undefined ? { imeComposing } : {}),
            ...(timings !== undefined ? { timings } : {}),
            ...(controls !== undefined ? { controls } : {}),
            ...(controlsReturned !== undefined ? { controlsReturned } : {}),
            ...(controlsTruncated !== undefined ? { controlsTruncated } : {}),
            ...(controlsLeaseId !== undefined ? { controlsLeaseId } : {}),
            ...(controlsFrameId !== undefined ? { controlsFrameId } : {}),
            ...(resControlQuery !== undefined
              ? { controlQuery: resControlQuery }
              : {}),
            ...(controlsCompact !== undefined ? { controlsCompact } : {}),
            ...(controlsDiff !== undefined ? { controlsDiff } : {}),
            ...(loopWarning !== undefined ? { loopWarning } : {}),
            ...(recovery !== undefined ? { recovery } : {}),
            ...(resSessionId !== undefined ? { sessionId: resSessionId } : {}),
            ...(imageDataUrl ? { imageDataUrl } : {}),
          };
          settleTask(
            task,
            {
              ok: Boolean(rest.ok),
              kind: rest.kind || (rest.ok ? "done" : "error"),
              text: rest.text || "",
              ...(rest.notice ? { notice: rest.notice } : {}),
            },
            extra,
          );
        })
        .catch((error) => {
          const msg = error?.message || "Direct step execution failed.";
          settleTask(
            task,
            {
              ok: false,
              kind: msg.startsWith("Paused")
                ? "paused"
                : msg === "Cancelled"
                  ? "stopped"
                  : "error",
              text: msg,
            },
            {
              outcome: "failed",
              ...(error?.blockingModal
                ? { blockingModal: error.blockingModal }
                : {}),
            },
          );
        });

      if (waitMs === 0) {
        return sendJson(res, 202, {
          ok: true,
          pending: true,
          taskId: task.id,
          kind: "accepted",
          text: "Direct actions submitted to Opensky GUI.",
        });
      }
      return sendJson(res, 200, await pendingPromise);
    }
    return sendJson(res, 404, { ok: false, error: "Not found" });
  }

  async function start() {
    if (server) return server.address();
    server = http.createServer((req, res) => {
      handleRequest(req, res).catch((error) => {
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: error.message });
        }
      });
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    listenPort = addr.port;
    if (filePath) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(
        filePath,
        JSON.stringify({
          port: addr.port,
          token,
          pid: process.pid,
          version: state().version || "",
        }),
        { encoding: "utf8", mode: 0o600 },
      );
    }
    return addr;
  }

  function close() {
    if (activeTask)
      settleTask(activeTask, {
        ok: false,
        kind: "stopped",
        text: "Opensky closed.",
      });
    if (filePath && fs.existsSync(filePath)) {
      try {
        const info = JSON.parse(fs.readFileSync(filePath, "utf8"));
        if (info?.pid === process.pid) fs.unlinkSync(filePath);
      } catch {}
    }
    if (server) {
      try {
        server.close();
      } catch {}
      server = null;
    }
    listenPort = 0;
  }

  return { start, close, notifyEnd, filePath };
}

module.exports = { createMcpBridge };
