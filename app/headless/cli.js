const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { parseArgs } = require("node:util");
const { createInterface } = require("node:readline");
const { defaults, takeProviderEnvironment } = require("../providers");
const { LocalCommands, isCancelCommand } = require("../commands");
const { isWorkflow } = require("../workflows");
const { numberCommand } = require("../controls/numbers");
const { languageCode, languageInstructions } = require("../languages");
const { watchMovement } = require("../input-guard");
const { needsReview, mutates } = require("../controls/guard");
const { acquireActingLock } = require("../acting-lock");
const { machineDiagnostics } = require("../diagnostics");
const { supportedApps } = require("../runtime/app-shortcuts");
const { createPlaybookLibrary } = require("../runtime/playbook-library");
const { defaultNativePath } = require("./mcp");
const { version } = require("../../package.json");
const { supported } = require("./runner");
const { bindTarget, keyboard } = require("./target");
const { terminalApprover, printable } = require("./approve");

// Detected in this order. `env` both selects a provider and must be set to use
// it. Providers without `env` run only when chosen with --provider.
const providers = {
  openrouter: {
    env: "OPENROUTER_API_KEY",
    Client: () => require("../openrouter").OpenRouter,
  },
  vercel: {
    env: "AI_GATEWAY_API_KEY",
    Client: () => require("../vercel").Vercel,
  },
  custom: {
    env: "OPENSKY_CUSTOM_BASE_URL",
    key: "OPENSKY_CUSTOM_API_KEY",
    Client: () => require("../vercel").CustomGateway,
    options: (env) => ({ baseUrl: env.OPENSKY_CUSTOM_BASE_URL }),
  },
  opencode: {
    env: "OPENCODE_API_KEY",
    Client: () => require("../opencode").OpenCodeGo,
  },
  ollama: { Client: () => require("../local-vision") },
  chatgpt: { Client: () => require("../codex").Subscription },
};

const usageError = (message) => Object.assign(Error(message), { exit: 2 });

function probeDoctorExtras(env = process.env) {
  const nativePath = defaultNativePath(process.platform, env);
  const binaryAvailable =
    nativePath !== "opensky-native" && fs.existsSync(nativePath);
  const userDataDir =
    process.platform === "win32"
      ? path.join(
          env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"),
          "Opensky",
        )
      : process.platform === "darwin"
        ? path.join(os.homedir(), "Library", "Application Support", "Opensky")
        : path.join(
            env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
            "Opensky",
          );
  let daemonRunning = false;
  let daemonVersion = null;
  try {
    const info = JSON.parse(
      fs.readFileSync(path.join(userDataDir, "native-daemon.json"), "utf8"),
    );
    if (Number.isInteger(info?.pid) && info.pid > 0) {
      try {
        process.kill(info.pid, 0);
        daemonRunning = true;
        daemonVersion = typeof info.version === "string" ? info.version : null;
      } catch {}
    }
  } catch {}
  let pbStats = { total: 0, verifiedCount: 0 };
  try {
    pbStats = createPlaybookLibrary(userDataDir).stats();
  } catch {}
  return {
    nativeC2: { binaryAvailable, daemonRunning, daemonVersion },
    capabilities: {
      shortcutFamilies: supportedApps().length,
      playbooksTotal: pbStats.total,
      playbooksVerified: pbStats.verifiedCount,
    },
  };
}

function usage(table = providers) {
  return `Usage: opensky-cli [--provider <id>] [--model <id>] [--json] [--slow] [request…]

Runs one request, or reads one request per line from stdin.
Progress goes to stderr and answers to stdout.

  --provider <id>  ${Object.keys(table).join(", ")}
  --model <id>     Model ID. Defaults depend on the provider.
  --json           Print NDJSON events on stdout.
  --slow           Move the pointer slowly.
  --doctor         Print structured local diagnostics and exit.
  -h, --help       Show this help.

Ctrl+C cancels the current request. Press it again to exit.
`;
}

function parse(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        provider: { type: "string" },
        model: { type: "string" },
        json: { type: "boolean", default: false },
        slow: { type: "boolean", default: false },
        doctor: { type: "boolean" },
        "stdin-json": { type: "boolean" },
        external: { type: "boolean" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (e) {
    throw usageError(e.message);
  }
  const {
    "stdin-json": stdinJson,
    external,
    doctor,
    ...values
  } = parsed.values;
  const request = parsed.positionals.join(" ").trim();
  if (stdinJson && request)
    throw usageError(
      "--stdin-json cannot be combined with a positional request.",
    );
  return {
    ...values,
    ...(doctor ? { doctor: true } : {}),
    ...(stdinJson ? { stdinJson: true } : {}),
    ...(external ? { external: true } : {}),
    request,
  };
}

function selectProvider(options, env = process.env, table = providers) {
  const id =
    options.provider ??
    Object.keys(table).find((name) => table[name].env && env[table[name].env]);
  if (!id) {
    const variables = Object.values(table)
      .filter((p) => p.env)
      .map((p) => (p.key ? `${p.env} (+ ${p.key})` : p.env));
    const local = Object.keys(table).filter((name) => !table[name].env);
    const error = usageError(
      "No provider configured. Set " +
        variables.join(", ") +
        ", or pass --provider " +
        local.join("|") +
        ".",
    );
    throw Object.assign(error, { unconfigured: true });
  }
  const entry = Object.hasOwn(table, id) ? table[id] : null;
  if (!entry)
    throw usageError(
      "Unknown provider " +
        id +
        ". Choose " +
        Object.keys(table).join(", ") +
        ".",
    );
  if (entry.env && !env[entry.env])
    throw usageError("Set " + entry.env + " to use " + id + ".");
  const model = options.model ?? entry.model ?? defaults[id] ?? "";
  if (id === "custom" && !model)
    throw usageError("Pass --model with the model ID your gateway uses.");
  return {
    id,
    model,
    key: env[entry.key ?? entry.env] || "",
    Client: entry.Client(),
    options: entry.options?.(env) ?? {},
  };
}

function defaultDriver(platform = process.platform) {
  return platform === "linux"
    ? require("../linux").linux()
    : require("../native");
}

function describe(event) {
  if (event.type === "action")
    return "Acting: " + event.steps.map((s) => s.action).join(", ");
  if (event.type === "mark")
    return (
      "Mark: " +
      event.action +
      (event.text ? " “" + event.text + "”" : "") +
      " at " +
      event.x +
      ", " +
      event.y
    );
  return event.text;
}

// Answers go to stdout, everything else to stderr. Streamed replies arrive as
// growing status text, so only the first fragment of a stream is printed.
function reporter({ json, stdout, stderr }) {
  let previous = "";
  // Status, marks and replies carry model text, so escape what a terminal
  // would interpret.
  const print = (stream, text) => stream.write(printable(text) + "\n");
  return (event) => {
    if (json) return print(stdout, JSON.stringify(event));
    if (event.type === "done") {
      previous = "";
      return print(stdout, event.text);
    }
    if (event.type === "error") {
      previous = "";
      return print(stderr, event.message);
    }
    const text = describe(event);
    const skip =
      event.type === "status" && previous && text.startsWith(previous);
    previous = event.type === "status" ? text : "";
    if (!skip) print(stderr, text);
  };
}

function createSession({
  provider,
  emit,
  slow = false,
  external = false,
  driver = defaultDriver(),
  createScreen = require("./capture").createScreen,
  createRunner = require("./runner").createRunner,
  approve = terminalApprover(),
  acquireLock = () => ({ release() {} }),
  interval = 100,
  patience = 15000,
}) {
  // Captures can leave temporary files until their helper ends, so close()
  // waits for the ones still running.
  const pending = new Set();
  const track = (promise) => {
    pending.add(promise);
    const done = () => pending.delete(promise);
    promise.then(done, done);
    return promise;
  };
  const captured = createScreen();
  const screen = {
    ...captured,
    frame: (...args) => track(captured.frame(...args)),
    crop: (...args) => track(captured.crop(...args)),
  };
  const runner = createRunner({
    driver,
    screen,
    slow,
    onMark: (mark) => emit({ type: "mark", ...mark }),
  });
  const shortcuts = new LocalCommands();
  const language = languageCode();
  let client, current, monitor;
  // The batch of a cancelled request still unwinds. The next one waits for it.
  let acting;

  function disarm() {
    clearInterval(monitor);
    monitor = null;
  }
  function settle(request, result) {
    if (!request || request !== current) return;
    current = null;
    disarm();
    request.controller.abort();
    emit(
      result.ok
        ? { type: "done", text: result.text }
        : { type: "error", message: result.message },
    );
    request.resolve(result);
  }
  function halt(message, cancelled = false) {
    const request = current;
    if (!request) return;
    client?.interrupt();
    settle(request, { ok: false, message, cancelled });
  }
  // Only watch physical input while the model decides. The runner checks it
  // during actions.
  function arm() {
    disarm();
    if (!current) return;
    const moved = watchMovement();
    let reading = false;
    const id = (monitor = setInterval(async () => {
      if (reading) return;
      reading = true;
      try {
        const point = await screen.cursor();
        if (id === monitor && (moved(point) || driver.typing()))
          halt("Paused · You took control");
      } catch (e) {
        if (id === monitor) halt(e.message);
      } finally {
        reading = false;
      }
    }, interval));
  }
  const callbacks = {
    provider: provider.id,
    model: provider.model,
    ...provider.options,
    language,
    preferences: languageInstructions(),
    shortcuts,
    arm,
    cancel() {
      disarm();
      current?.controller.abort();
    },
    status(text) {
      if (current && text) emit({ type: "status", text });
    },
    selected: (model) => callbacks.status("Model: " + model),
    async frame() {
      const request = current;
      if (!request) return "";
      const { signal } = request.controller;
      try {
        const image = await screen.frame(signal);
        return request === current ? image : "";
      } catch (e) {
        // A cancelled request gets nothing, as when its image comes too late.
        if (signal.aborted || request !== current) return "";
        throw e;
      }
    },
    act(steps, localOnly) {
      const work = perform(steps, Boolean(localOnly) && !external);
      acting = work.catch(() => {});
      return work;
    },
    done: (text) => settle(current, { ok: true, text }),
    error(message) {
      client = null;
      if (provider.id === "chatgpt" && /Sign in with ChatGPT/.test(message))
        message += " Run codex login first.";
      settle(current, { ok: false, message });
    },
  };
  async function perform(steps, localOnly) {
    const request = current;
    if (!request) throw Error("Cancelled");
    disarm();
    if (!localOnly) shortcuts.reset();
    emit({ type: "action", steps });
    const { signal } = request.controller;
    if (!localOnly) supported(steps);
    const lock =
      Array.isArray(steps) &&
      steps.some((s) => s && typeof s.action === "string" && mutates(s))
        ? acquireLock()
        : null;
    try {
      // Same review rule as the desktop, applied to the whole batch before any
      // step runs. Built-in commands skip it there too.
      if (localOnly) return await runner.act(steps, { signal });
      const review = steps.some((s) => needsReview(s));
      // Model keys that need no prompt still must reach the window they were
      // meant for. If focus moves before one, stop there instead of asking.
      if (!review) {
        if (!steps.some((s) => keyboard(s.action)))
          return await runner.act(steps, { signal });
        const target = await bindTarget(steps, screen, { signal, review });
        return await runner.act(target.steps, {
          signal,
          verify: target.verify,
          bounds: target.bounds,
        });
      }
      // A click or open can change where later steps land. Then the rest of
      // the batch is bound to the new screen and asked about again.
      for (let rest = steps; ;) {
        const target = await bindTarget(rest, screen, { signal });
        await approve(target.steps, signal);
        await target.ready({
          patience,
          interval,
          onWait: () =>
            callbacks.status(
              "Allowed. Waiting until the target is visible and focused again…",
            ),
        });
        try {
          return await runner.act(target.steps, {
            signal,
            verify: target.verify,
            bounds: target.bounds,
          });
        } catch (e) {
          if (!e.retarget || signal.aborted) throw e;
          rest = target.steps.slice(target.steps.indexOf(e.retarget));
          callbacks.status(
            "The target changed after a click. Asking about the rest…",
          );
        }
      }
    } finally {
      lock?.release();
    }
  }
  async function start(request, text) {
    if (isCancelCommand(text, language)) {
      shortcuts.reset();
      return settle(request, { ok: true, text: "Cancelled" });
    }
    // Reserved for the app even when malformed. Workflow inputs can hold
    // private text, so none of this may reach the model.
    if (isWorkflow(text) || numberCommand(text) !== undefined) {
      shortcuts.reset();
      return settle(request, {
        ok: false,
        message: "Workflows and numbered controls need the desktop app.",
      });
    }
    const step = shortcuts.match(text, language);
    if (step) {
      const result = await callbacks.act([step], true);
      if (request !== current) return;
      shortcuts.completed(step);
      return settle(request, { ok: true, text: result || "Done" });
    }
    if (provider.missing) throw provider.missing;
    client ??= new provider.Client(provider.key, callbacks);
    const active = client;
    await active.ask(text).catch((e) => {
      // A cancelled request's late failure must not end the one after it.
      if (request === current && active === client) active.fail(e.message);
    });
  }
  return {
    get busy() {
      return !!current;
    },
    run(text) {
      return new Promise((resolve) => {
        const request = (current = {
          controller: new AbortController(),
          resolve,
        });
        Promise.resolve(acting)
          .then(() => request === current && start(request, text))
          .catch((e) =>
            settle(request, { ok: false, message: e.message, exit: e.exit }),
          );
      });
    },
    cancel: () => halt("Cancelled", true),
    close() {
      halt("Cancelled", true);
      client?.close();
      client = null;
      return Promise.allSettled(pending);
    },
  };
}

async function main({
  argv = process.argv.slice(2),
  env = process.env,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  signals = process,
  providers: table = providers,
  ...deps
} = {}) {
  // Read provider settings once, as the app does. Input helpers and launched
  // apps inherit what is left, and none of them needs a key.
  const settings = takeProviderEnvironment(env);
  let options, provider;
  try {
    options = parse(argv);
  } catch (e) {
    stderr.write(e.message + "\nRun opensky-cli --help for usage.\n");
    return 2;
  }
  if (options.help) {
    stdout.write(usage(table));
    return 0;
  }
  if (options.doctor) {
    const extras = probeDoctorExtras(env);
    const diag = machineDiagnostics({
      platform: process.platform,
      version,
      elevated:
        typeof process.geteuid === "function" ? process.geteuid() === 0 : null,
      uia: { available: process.platform === "win32" },
      ...extras,
    });
    if (options.json) {
      stdout.write(JSON.stringify(diag) + "\n");
    } else {
      stdout.write(
        `Opensky ${diag.version} (${diag.platform}) · elevated=${diag.elevated} · nativeC2=${diag.nativeC2.binaryAvailable ? "ready" : "missing"} · daemon=${diag.nativeC2.daemonRunning ? "up" : "down"} · playbooks=${diag.capabilities.playbooksTotal} · shortcuts=${diag.capabilities.shortcutFamilies}\n`,
      );
    }
    return 0;
  }
  try {
    provider = selectProvider(options, settings, table);
  } catch (e) {
    // Built-in commands need no model, so only a request that does fails.
    if (!e.unconfigured) {
      stderr.write(e.message + "\n");
      return e.exit ?? 1;
    }
    provider = { missing: e };
  }
  const emit = reporter({ json: options.json, stdout, stderr });
  const { approve = terminalApprover() } = deps;
  let session, input;
  try {
    session = createSession({
      provider,
      emit,
      slow: options.slow,
      external: Boolean(options.external),
      acquireLock: acquireActingLock,
      ...deps,
      // When stdin is the terminal too, don't let it read the answer.
      async approve(...args) {
        const reading = input && !input.closed;
        if (reading) input.pause();
        try {
          return await approve(...args);
        } finally {
          if (reading && !input.closed) input.resume();
        }
      },
    });
  } catch (e) {
    stderr.write(e.message + "\n");
    return 1;
  }
  const oneShot = !options.stdinJson && !!options.request;
  input = oneShot
    ? null
    : createInterface({ input: stdin, terminal: false, crlfDelay: Infinity });
  let code = 0,
    exiting = false,
    cancelledAt = -Infinity;
  // A second press exits, even when the next queued request has started.
  const interrupt = () => {
    if (session.busy && Date.now() - cancelledAt > 2000) {
      cancelledAt = Date.now();
      session.cancel();
      return;
    }
    exiting = true;
    session.cancel();
    input?.close();
  };
  signals.on("SIGINT", interrupt);
  try {
    for await (const line of input ?? [options.request]) {
      if (exiting) break;
      const raw = line.trim();
      if (!raw) continue;
      let text;
      if (options.stdinJson) {
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          stderr.write("Invalid JSON line on stdin.\n");
          code = 2;
          continue;
        }
        if (typeof parsed !== "string" || !parsed.trim()) {
          stderr.write("Expected a non-empty JSON string on stdin.\n");
          code = 2;
          continue;
        }
        text = parsed.trim();
      } else {
        text = raw;
      }
      const result = await session.run(text);
      if (!result.ok)
        code = result.exit ?? (result.cancelled && oneShot ? 130 : 1);
    }
  } finally {
    // A second Ctrl+C during cleanup must not kill the process before it.
    await session.close();
    signals.off("SIGINT", interrupt);
  }
  return exiting ? 130 : code;
}

module.exports = { main, parse, selectProvider, createSession, providers };
