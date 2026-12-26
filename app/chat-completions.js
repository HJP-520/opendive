const { conversation } = require("./conversation");
const { Speech, noTranscript } = require("./speech");
const { readMessage, IncompleteResponseError } = require("./chat-stream");
const { instructions } = require("./realtime");
const {
  tool,
  validate,
  validateModel,
  LocalCommands,
  repeats,
  maxRounds,
  longPause,
  InvalidCloseup,
} = require("./commands");
const mostRepeats = 5;
const mostInARow = 12;
const movesOn = ([step, key, ...more]) =>
  step?.action === "type" &&
  key?.action === "press" &&
  /^(?:tab|down|right)$/.test(key.text) &&
  !more.length;
const loopUnsure =
  "Opensky did the first part, but can’t tell if it’s finished. Check the screen, then ask for the next step.";
const leavesTraces = ({ action }) => /click|^type$/.test(action);

// This check only adds a hint to the displayed answer. Some gateways leave
// a closing tool tag and an extra brace after the JSON. Never dispatch it.
function desktopAsText(content) {
  const text = content.trim();
  if (!text.startsWith("{") && !text.startsWith("<tool_call>")) return false;
  try {
    const plan = JSON.parse(
      text.replace(/^<tool_call>/, "").replace(/}}?\s*<\/tool_call>$/, "}"),
    );
    if (Object.keys(plan).length !== 1) return false;
    validate(plan.steps);
    return true;
  } catch {
    return false;
  }
}

// A rejected request can quote the Authorization header, for example when the
// key contains a line break. Match only known causes. Never show the raw error.
function requestFailure(error) {
  if (error?.name === "TimeoutError") return "{provider} timed out. Try again.";
  if (error instanceof IncompleteResponseError)
    return "The response from {provider} ended early. Check your connection.";
  switch (error?.cause?.code) {
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "Could not resolve {provider}. Check your network and DNS.";
    case "ECONNREFUSED":
      return "The {provider} connection was refused. Check your network or proxy settings.";
    case "ENETUNREACH":
    case "EHOSTUNREACH":
    case "ENETDOWN":
    case "ETIMEDOUT":
    case "UND_ERR_CONNECT_TIMEOUT":
      return "Could not reach {provider}. Check your network or proxy settings.";
    case "CERT_NOT_YET_VALID":
    case "CERT_HAS_EXPIRED":
    case "CERT_REVOKED":
    case "CERT_UNTRUSTED":
    case "CERT_REJECTED":
    case "CERT_SIGNATURE_FAILURE":
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "UNABLE_TO_GET_ISSUER_CERT":
    case "UNABLE_TO_GET_ISSUER_CERT_LOCALLY":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "ERR_TLS_CERT_ALTNAME_INVALID":
      return "Could not verify the {provider} server certificate. Check your device clock or contact your network administrator.";
    default:
      return "{provider} request failed. Check your network and API key.";
  }
}

class ChatCompletions {
  constructor(key, callbacks, request = fetch) {
    Object.assign(this, callbacks);
    this.shortcuts ??= new LocalCommands();
    this.key = key;
    this.request = request;
    this.history = [];
    this.rate = this.constructor.rate;
    this.speech = new Speech(
      () => {
        this.interrupt();
        this.status("Listening…");
      },
      (audio, pending) => this.ask(null, audio, pending),
      this.prepare,
      this.rate,
    );
  }
  audio(data) {
    if (this.closed) return;
    this.speech.push(data);
  }
  async ask(text, audio, pending) {
    if (this.closed) return;
    this.turn?.abort();
    const { label } = this.constructor;
    const endpoint = this.constructor.endpoint ?? this.endpoint;
    const turn = pending?.controller ?? new AbortController();
    this.turn = turn;
    try {
      if (audio && this.speech.recognize) {
        this.arm();
        this.status("Transcribing locally…");
        text = await this.speech.transcript(audio, turn.signal, pending);
        if (turn.signal.aborted) return;
        if (!text) return noTranscript(this);
        this.partial?.(text);
        const workflow = this.workflow?.(text);
        if (workflow) {
          const result = await workflow;
          if (!turn.signal.aborted) this.done(result);
          return;
        }
        const step = this.shortcuts.match(
          text,
          this.language,
          this.activeApp?.(),
        );
        const numbered = this.numbers?.(text);
        if (numbered) {
          const result = await numbered;
          if (!turn.signal.aborted) this.done(result);
          return;
        }
        if (step) {
          const result = await this.act(validate([step]), true);
          if (turn.signal.aborted) return;
          this.shortcuts.completed(step);
          this.done(result || "Done · " + text);
          return;
        }
        if (this.point && (await this.point(text))) {
          if (!turn.signal.aborted) this.done("Marked");
          return;
        }
        if (turn.signal.aborted) return;
        audio = null;
      }
      const dialogue =
        !audio && conversation(text, this.history, this.preferences);
      const messages = dialogue || [
        { role: "system", content: instructions + "\n" + this.preferences },
        ...this.history,
      ];
      const prompt = audio
        ? {
            type: "input_audio",
            input_audio: { format: "wav", data: audio.split(",")[1] },
          }
        : { type: "text", text };
      const seen = new Set();
      const passive = new Set([
        "wait",
        "label",
        "box",
        "line",
        "copy_region",
        "inspect",
      ]);
      const stepsSignature = (list) =>
        JSON.stringify(
          list.map(
            ({ action, x, y, x2, y2, w, h, button, text, dx, dy, seconds }) => [
              action,
              x ?? null,
              y ?? null,
              x2 ?? null,
              y2 ?? null,
              w ?? null,
              h ?? null,
              button ?? null,
              text ?? null,
              dx ?? null,
              dy ?? null,
              seconds ?? null,
            ],
          ),
        );
      let curFrame = null,
        prevFrame = null,
        prevResult = "",
        prevSig = null,
        repeatStreak = 0;
      const past = [];
      let inspectCount = 0;
      let closeupCorrected = false;
      const backups = Array.isArray(this.fallbackModels)
        ? this.fallbackModels.filter(
            (m) => typeof m === "string" && m && m !== this.model,
          )
        : [];
      let activeModel = this.model;
      let backupIndex = 0;
      for (let i = 0; i < maxRounds; i++) {
        this.arm();
        let dispatch = null;
        if (!dialogue) {
          this.status("Looking…");
          const url = await this.frame();
          if (turn.signal.aborted) return;
          curFrame = url;
          const hint = this.observe && (await this.observe(url));
          if (turn.signal.aborted) return;
          dispatch = this.bind ? this.bind(url) : null;
          const state = this.context && (await this.context(i + 1, maxRounds));
          if (turn.signal.aborted) return;
          const zooms = (i > 0 && this.inspects ? this.inspects() : []) || [];
          const content = [
            i
              ? { type: "text", text: "Updated screen after your actions." }
              : prompt,
            ...(state ? [{ type: "text", text: state }] : []),
            ...(hint ? [{ type: "text", text: hint }] : []),
            { type: "image_url", image_url: { url } },
            ...zooms.flatMap((z) => [
              {
                type: "text",
                text: `Zoomed region [${z.x}, ${z.y}, ${z.w}, ${z.h}]`,
              },
              { type: "image_url", image_url: { url: z.url } },
            ]),
          ];
          messages.push({ role: "user", content });
        }
        this.status("Thinking…");
        let res;
        let activeRequestSignal;
        while (true) {
          activeRequestSignal = AbortSignal.any([
            turn.signal,
            AbortSignal.timeout(90000),
          ]);
          const body = this.payload(messages, dialogue);
          body.model = activeModel;
          let fetchError = null;
          res = await this.request(endpoint, {
            method: "POST",
            redirect: "error",
            signal: activeRequestSignal,
            headers: {
              ...(this.key ? { Authorization: "Bearer " + this.key } : {}),
              "Content-Type": "application/json",
              ...this.constructor.headers,
              ...this.extraHeaders?.(),
            },
            body: JSON.stringify(body),
          }).catch((e) => {
            fetchError = e;
            return null;
          });
          if (turn.signal.aborted) return;
          const retryableStatus =
            res && [404, 429, 500, 502, 503, 504].includes(res.status);
          const retryableError = fetchError?.name === "TimeoutError";
          if (
            i === 0 &&
            backupIndex < backups.length &&
            (retryableStatus || retryableError)
          ) {
            res?.body?.cancel?.().catch?.(() => {});
            activeModel = backups[backupIndex++];
            this.status("Trying backup model…");
            continue;
          }
          if (fetchError) throw Error(this.failure(fetchError));
          break;
        }
        const requestSignal = activeRequestSignal;
        if (!res.ok)
          throw Error(
            {
              401: "Check your " + label + " API key.",
              402: label + " needs more credits.",
              429: label + " rate limit reached. Try again shortly.",
            }[res.status] ||
              label +
                " returned " +
                res.status +
                (res.status >= 500 ? "." : ". Check model availability."),
          );
        const message = await this.read(
          res,
          requestSignal,
          (partial) => {
            if (!turn.signal.aborted) this.status(partial);
          },
          label,
        );
        if (turn.signal.aborted) return;
        if (!message) throw Error("No response from " + label + ".");
        // Thinking models expect earlier reasoning_content to be replayed while
        // tools are offered, including answers Opensky wrote itself.
        if (message.reasoning_content) this.thinks = true;
        if (!message.tool_calls?.length) {
          if (typeof message.content !== "string" || !message.content.trim())
            throw Error("No answer from this model.");
          this.remember(text, message.content, message.reasoning_content);
          let answer = message.content;
          if (!dialogue && desktopAsText(answer)) {
            const hint =
              "These steps came back as text and didn’t run. Choose a model that supports native tool calls.";
            answer += "\n\n" + (this.tr?.(hint) ?? hint);
          }
          this.done(answer);
          return;
        }
        if (
          dialogue ||
          message.tool_calls.length !== 1 ||
          !message.tool_calls[0]?.id ||
          message.tool_calls[0].function?.name !== tool.name
        )
          throw Error("Unsupported tool request.");
        const call = message.tool_calls[0];
        if (typeof call.id !== "string" || seen.has(call.id))
          throw Error("Paused · Duplicate tool request.");
        seen.add(call.id);
        let parsed;
        try {
          parsed = JSON.parse(call.function.arguments);
        } catch {
          throw Error("Invalid tool arguments from " + label + ".");
        }
        let steps;
        try {
          steps = validateModel(parsed?.steps);
        } catch (e) {
          if (e instanceof InvalidCloseup && !closeupCorrected) {
            closeupCorrected = true;
            messages.at(-1).content.splice(1);
            messages.push(message, {
              role: "tool",
              tool_call_id: call.id,
              content:
                "Opensky rejected that close-up before running it: " +
                e.message +
                ". " +
                e.hint +
                " Nothing changed on screen. Decide again from the full screen.",
            });
            continue;
          }
          throw e;
        }
        const inspectSteps = steps.filter((s) => s.action === "inspect").length;
        if (inspectSteps > 0 && inspectCount + inspectSteps > 3) {
          if (!closeupCorrected) {
            closeupCorrected = true;
            messages.at(-1).content.splice(1);
            messages.push(message, {
              role: "tool",
              tool_call_id: call.id,
              content:
                "Opensky rejected that close-up before running it: Invalid region. There are no close-ups left for this request. Nothing changed on screen. Decide again from the full screen.",
            });
            continue;
          }
          throw Error("Invalid region");
        }
        inspectCount += inspectSteps;
        const sameAs = (before) => repeats(before, steps);
        const known = past.filter(sameAs).length;
        const inARow =
          (movesOn(steps) ||
            (steps.length === 1 && steps[0].action === "click")) &&
          past.slice(-known).every(sameAs);
        if (known >= (inARow ? mostInARow : mostRepeats)) {
          this.remember(text, this.tr?.(loopUnsure) ?? loopUnsure);
          this.done(this.tr?.(loopUnsure) ?? loopUnsure);
          return;
        }
        const mutating = steps.some((s) => !passive.has(s.action));
        const sig = mutating ? stepsSignature(steps) : null;
        const unchanged =
          prevFrame !== null &&
          (curFrame === prevFrame || /No visible change/.test(prevResult));
        let repeatedOnce = false;
        if (mutating && sig === prevSig && unchanged) {
          if (repeatStreak >= 1)
            throw Error("Paused · Repeated actions made no progress.");
          repeatStreak = 1;
          repeatedOnce = true;
        } else {
          repeatStreak = 0;
        }
        prevSig = sig;
        const result = await (dispatch ? dispatch(steps) : this.act(steps));
        if (turn.signal.aborted) return;
        if (steps.some(leavesTraces)) past.push(steps);
        prevFrame = curFrame;
        prevResult = result || "";
        const toolContent =
          (result || "Executed") +
          (repeatedOnce
            ? "\nNote: you repeated the exact same actions as last turn without visible screen change. Try a different approach or explain what is blocking the task."
            : "");
        messages.at(-1).content.splice(1);
        messages.push(message, {
          role: "tool",
          tool_call_id: call.id,
          content: toolContent,
        });
      }
      throw Error(longPause);
    } catch (e) {
      if (turn.signal.aborted) return;
      this.fail(
        e?.name === "TimeoutError" || e instanceof IncompleteResponseError
          ? this.failure(e)
          : e.message,
      );
    }
  }
  // Services with another request format replace these two.
  payload(messages, dialogue) {
    const { name, description, parameters } = tool;
    return {
      model: this.model,
      ...(this.constructor.stream ? { stream: true } : {}),
      messages,
      tools: dialogue
        ? undefined
        : [{ type: "function", function: { name, description, parameters } }],
      ...this.options?.(),
    };
  }
  read(...args) {
    return readMessage(...args);
  }
  failure(error) {
    const text = requestFailure(error);
    const values = { provider: this.constructor.label };
    return (
      this.tr?.(text, values) ?? text.replace("{provider}", values.provider)
    );
  }
  remember(text, answer, reasoning) {
    this.history = [
      ...this.history,
      { role: "user", content: text || "Previous spoken request" },
      {
        role: "assistant",
        content: answer,
        ...(this.thinks && { reasoning_content: reasoning ?? "" }),
      },
    ].slice(-8);
  }
  interrupt() {
    this.turn?.abort();
    this.speech.reset();
    this.cancel();
  }
  close() {
    this.closed = true;
    this.turn?.abort();
    this.speech.reset();
    this.history = [];
  }
  fail(message) {
    if (this.closed) return;
    this.close();
    this.error(message);
  }
}
module.exports = ChatCompletions;
