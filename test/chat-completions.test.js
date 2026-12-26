const test = require("node:test");
const assert = require("node:assert/strict");
const { CustomGateway } = require("../app/vercel");
const { translate } = require("../app/i18n");

function makeClient(request, errors) {
  return new CustomGateway(
    "sample",
    {
      baseUrl: "http://127.0.0.1:8081/v1",
      model: "vision/model",
      preferences: "",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => "data:image/jpeg;base64,AA==",
      act: assert.fail,
      done: assert.fail,
      error: (message) => errors.push(message),
    },
    request,
  );
}

test("null or non-JSON gateway responses report clean provider errors", async () => {
  const errors = [];
  await makeClient(
    async () => new Response("null", { status: 200 }),
    errors,
  ).ask("What is on screen?");
  await makeClient(
    async () => new Response("<html>proxy error</html>", { status: 200 }),
    errors,
  ).ask("What is on screen?");
  assert.equal(errors[0], "No response from Custom gateway.");
  assert.equal(errors[1], "Invalid response from Custom gateway.");
});

test("truncated JSON text never reaches the final answer or history", async () => {
  const errors = [],
    answers = [];
  const client = makeClient(
    async () =>
      Response.json({
        choices: [{ finish_reason: "length", message: { content: "Cut off" } }],
      }),
    errors,
  );
  client.done = (text) => answers.push(text);
  await client.ask("Summarize this page");
  assert.deepEqual(answers, []);
  assert.deepEqual(client.history, []);
  assert.deepEqual(errors, ["The model sent an invalid response."]);
});

function toolResponse(args, finish_reason) {
  return Response.json({
    choices: [
      {
        finish_reason,
        message: {
          role: "assistant",
          tool_calls: [
            {
              id: "call-1",
              type: "function",
              function: { name: "desktop", arguments: args },
            },
          ],
        },
      },
    ],
  });
}

test("malformed tool call arguments report clean errors instead of raw TypeError or SyntaxError", async () => {
  const errors = [];
  await makeClient(async () => toolResponse("{truncated"), errors).ask(
    "Scroll down",
  );
  await makeClient(async () => toolResponse("null"), errors).ask("Scroll down");
  assert.equal(errors[0], "Invalid tool arguments from Custom gateway.");
  assert.match(errors[1], /Expected 1–8 actions/);
});

test("a truncated JSON tool reply cannot dispatch actions or capture a follow-up frame", async () => {
  const errors = [],
    actions = [];
  let frames = 0;
  const args = JSON.stringify({ steps: [{ action: "scroll", dy: 90 }] });
  const client = makeClient(async () => toolResponse(args, "length"), errors);
  client.frame = async () => "screen-" + ++frames;
  client.act = async (steps) => actions.push(steps);
  await client.ask("Show more of this article");
  assert.deepEqual(actions, []);
  assert.equal(frames, 1);
  assert.deepEqual(errors, ["The model sent an invalid response."]);
});

test("closed ChatCompletions client ignores late ask() and duplicate fail()", async () => {
  let requests = 0;
  const errors = [];
  const client = makeClient(async () => {
    requests++;
    return Response.json({ choices: [{ message: { content: "ok" } }] });
  }, errors);
  client.close();
  client.fail("late error");
  await client.ask("Hello");
  assert.equal(requests, 0);
  assert.deepEqual(errors, []);
});

test("closed ChatCompletions client ignores late audio() frames", async () => {
  let cancels = 0,
    prepares = 0,
    requests = 0;
  const statuses = [];
  const client = makeClient(async () => {
    requests++;
    return Response.json({ text: "late" });
  }, []);
  client.cancel = () => cancels++;
  client.status = (text) => statuses.push(text);
  client.prepare = () => prepares++;
  client.close();
  const loud = Buffer.alloc(640);
  for (let i = 0; i < loud.length; i += 2) loud.writeInt16LE(12000, i);
  const quiet = Buffer.alloc(640);
  for (let i = 0; i < 4; i++) client.audio(loud);
  for (let i = 0; i < 6; i++) client.audio(quiet);
  assert.equal(cancels, 0);
  assert.deepEqual(statuses, []);
  assert.equal(prepares, 0);
  assert.equal(requests, 0);
});

const steps = '{"steps":[{"action":"click","x":125,"y":250}]}';

test("a desktop call written as text gets a local hint and never acts", async () => {
  for (const content of [
    steps,
    steps + "}\n</tool_call>",
    "<tool_call>" + steps + "</tool_call>",
  ]) {
    const errors = [],
      answers = [];
    let actions = 0,
      frames = 0;
    const client = makeClient(
      async () => Response.json({ choices: [{ message: { content } }] }),
      errors,
    );
    client.frame = async () => "image-" + ++frames;
    client.act = () => actions++;
    client.done = (answer) => answers.push(answer);
    await client.ask("Click the sample button");
    assert.equal(actions, 0);
    assert.equal(frames, 1);
    assert.deepEqual(errors, []);
    assert.equal(answers.length, 1);
    assert.ok(answers[0].startsWith(content + "\n\n"));
    assert.match(answers[0], /native tool calls/);
    assert.equal(client.history.at(-1).content, content);
  }
});

test("only a standalone desktop plan on a tool-enabled turn gets the hint", async () => {
  const errors = [],
    answers = [];
  let content;
  const client = makeClient(
    async () => Response.json({ choices: [{ message: { content } }] }),
    errors,
  );
  client.done = (answer) => answers.push(answer);
  client.tr = (text) => translate("zh-Hans", text);
  for (content of [
    "For example, " + steps,
    "```json\n" + steps + "\n```",
    '{"steps":[{"action":"mix"}]}',
    '{"steps":[{"action":"click"}],"description":"example"}',
    '{"steps":[',
  ]) {
    await client.ask("Explain this snippet");
    assert.equal(answers.at(-1), content);
  }
  content = steps;
  await client.ask("What did I just ask?");
  assert.equal(answers.at(-1), content);
  await client.ask("Click the sample button");
  assert.match(answers.at(-1), /工具调用/);
  assert.deepEqual(errors, []);
});

test("request failures use fixed messages without the key or upstream text", async () => {
  const { OpenRouter } = require("../app/openrouter");
  const { Vercel } = require("../app/vercel");
  const { DeepSeek } = require("../app/deepseek");
  const { OpenCodeGo } = require("../app/opencode");
  const options = (errors, tr) => ({
    model: "vision/model",
    preferences: "",
    tr,
    arm() {},
    cancel() {},
    status() {},
    frame: async () => "data:image/jpeg;base64,AA==",
    act: assert.fail,
    done: assert.fail,
    error: (message) => errors.push(message),
  });

  // The real fetch rejects this header before connecting and quotes it.
  const key = "sk-or-v1-sample\nsecret";
  const errors = [];
  await new OpenRouter(key, options(errors)).ask("What is on screen?");
  assert.deepEqual(errors, [
    "OpenRouter request failed. Check your network and API key.",
  ]);

  const failed = (code) =>
    Object.assign(TypeError("fetch failed"), {
      cause: Object.assign(Error("connect " + code + " " + key), { code }),
    });
  for (const [Client, label] of [
    [Vercel, "Vercel AI Gateway"],
    [DeepSeek, "DeepSeek"],
    [OpenCodeGo, "OpenCode Go"],
  ]) {
    for (const [error, message] of [
      [
        failed("ENOTFOUND"),
        "Could not resolve {provider}. Check your network and DNS.",
      ],
      [
        failed("ECONNREFUSED"),
        "The {provider} connection was refused. Check your network or proxy settings.",
      ],
      [
        failed("UND_ERR_CONNECT_TIMEOUT"),
        "Could not reach {provider}. Check your network or proxy settings.",
      ],
      [
        failed("CERT_HAS_EXPIRED"),
        "Could not verify the {provider} server certificate. Check your device clock or contact your network administrator.",
      ],
      [
        failed("UNKNOWN"),
        "{provider} request failed. Check your network and API key.",
      ],
      [
        new DOMException(
          "The operation was aborted due to timeout",
          "TimeoutError",
        ),
        "{provider} timed out. Try again.",
      ],
    ]) {
      for (const locale of ["en", "ko", "zh-Hans"]) {
        const tr = (text, values) => translate(locale, text, values);
        const errors = [];
        await new Client("sample", options(errors, tr), async () =>
          Promise.reject(error),
        ).ask("What is on screen?");
        const expected = translate(locale, message, { provider: label });
        assert.deepEqual(errors, [expected]);
        assert.ok(expected.includes(label));
        if (locale !== "en") assert.notEqual(expected, message);
      }
    }
  }
});

test("an interrupted gateway stream reports an incomplete reply and discards the draft", async () => {
  const message =
    "The response from {provider} ended early. Check your connection.";
  const values = { provider: "Custom gateway" };
  for (const abrupt of [true, false]) {
    for (const locale of ["en", "ko", "zh-Hans", "zh-Hant"]) {
      const errors = [];
      let stream, preview;
      const body = new ReadableStream({
        start(controller) {
          stream = controller;
        },
      });
      const response = new Response(body, {
        headers: { "content-type": "text/event-stream" },
      });
      const client = makeClient(async () => response, errors);
      client.tr = (text, data) => translate(locale, text, data);
      client.status = (text) => (preview = text);
      const turn = client.ask("Describe this page");
      stream.enqueue(
        Buffer.from('data: {"choices":[{"delta":{"content":"Draft"}}]}\n\n'),
      );
      await new Promise(setImmediate);
      assert.equal(preview, "Draft");
      if (abrupt) stream.error(new TypeError("terminated"));
      else stream.close();
      await turn;

      const expected = translate(locale, message, values);
      assert.deepEqual(errors, [expected]);
      assert.ok(expected.includes(values.provider));
      if (locale !== "en")
        assert.notEqual(expected, translate("en", message, values));
      assert.equal(response.body.locked, false);
      assert.deepEqual(client.history, []);
    }
  }
});

test("a stream that outlasts the request deadline reports a timeout", async () => {
  const errors = [];
  const client = makeClient(async () => {
    // The 90-second request signal aborts the body read with this reason.
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(": waiting\n\n"));
      },
      pull(controller) {
        controller.error(
          new DOMException(
            "The operation was aborted due to timeout",
            "TimeoutError",
          ),
        );
      },
    });
    return new Response(body, {
      headers: { "content-type": "text/event-stream" },
    });
  }, errors);
  client.tr = (text, values) => translate("zh-Hans", text, values);
  await client.ask("What is on screen?");
  assert.deepEqual(errors, ["Custom gateway 响应超时。请重试。"]);
});

test("per-turn live state context is injected cleanly and stripped after each action turn", async () => {
  const seenTurns = [],
    errors = [],
    answers = [];
  let callCount = 0;
  const client = makeClient(async (_url, init) => {
    const body = JSON.parse(init.body);
    seenTurns.push(structuredClone(body.messages));
    callCount++;
    if (callCount === 1) {
      return toolResponse(
        JSON.stringify({ steps: [{ action: "wait", effect: "none" }] }),
        "tool_calls",
      );
    }
    return Response.json({
      choices: [{ finish_reason: "stop", message: { content: "Done." } }],
    });
  }, errors);
  client.act = async () => "Waited";
  client.done = (text) => answers.push(text);
  client.context = (turn, max) =>
    `[State] Turn ${turn}/${max} | Active app: QQ | Cursor: (500, 320)`;

  await client.ask("Send hello");
  assert.deepEqual(errors, []);
  assert.deepEqual(answers, ["Done."]);
  assert.equal(seenTurns.length, 2);

  // Turn 1 includes user prompt, [State], and image_url.
  const turn1User = seenTurns[0][1];
  assert.equal(turn1User.role, "user");
  assert.equal(turn1User.content[0].text, "Send hello");
  assert.equal(
    turn1User.content[1].text,
    "[State] Turn 1/20 | Active app: QQ | Cursor: (500, 320)",
  );
  assert.equal(turn1User.content[2].type, "image_url");

  // Turn 2 strips Turn 1's [State] + screenshot while injecting Turn 2's fresh [State] + screenshot.
  const turn2PrevUser = seenTurns[1][1];
  assert.equal(turn2PrevUser.content.length, 1);
  assert.equal(turn2PrevUser.content[0].text, "Send hello");
  const turn2CurUser = seenTurns[1][4];
  assert.equal(
    turn2CurUser.content[1].text,
    "[State] Turn 2/20 | Active app: QQ | Cursor: (500, 320)",
  );
  assert.equal(turn2CurUser.content[2].type, "image_url");
});

test("repeated identical actions on an unchanged screen warn once and pause before a third duplicate run", async () => {
  const errors = [],
    toolMessages = [];
  let actCount = 0;
  let callIndex = 0;
  const client = makeClient(async (_url, init) => {
    const body = JSON.parse(init.body);
    const lastTool = [...body.messages]
      .reverse()
      .find((m) => m.role === "tool");
    if (lastTool) toolMessages.push(lastTool.content);
    callIndex++;
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              tool_calls: [
                {
                  id: "call-" + callIndex,
                  type: "function",
                  function: {
                    name: "desktop",
                    arguments: JSON.stringify({
                      steps: [
                        { action: "click", x: 500, y: 500, effect: "none" },
                      ],
                    }),
                  },
                },
              ],
            },
          },
        ],
      }),
    };
  }, errors);
  client.act = async () => {
    actCount++;
    return "Executed";
  };

  await client.ask("Click button");
  assert.equal(actCount, 2);
  assert.match(toolMessages[1], /repeated the exact same actions/);
  assert.deepEqual(errors, ["Paused · Repeated actions made no progress."]);
});

test("inspect zooms a requested region onto the next turn only and strips it afterward", async () => {
  const seenTurns = [],
    errors = [],
    answers = [];
  let zooms = [
    { x: 100, y: 200, w: 300, h: 150, url: "data:image/png;base64,ZOOM" },
  ];
  let callIndex = 0;
  const client = makeClient(async (_url, init) => {
    seenTurns.push(JSON.parse(init.body).messages);
    callIndex++;
    if (callIndex === 1) {
      return toolResponse(
        JSON.stringify({
          steps: [
            {
              action: "inspect",
              x: 100,
              y: 200,
              w: 300,
              h: 150,
              effect: "none",
            },
          ],
        }),
        "tool_calls",
      );
    }
    return Response.json({
      choices: [
        { finish_reason: "stop", message: { content: "Tiny label says OK." } },
      ],
    });
  }, errors);
  client.act = async () => "Zoomed [100, 200, 300, 150] for next turn.";
  client.inspects = () => zooms.splice(0);
  client.done = (text) => answers.push(text);

  await client.ask("Read the tiny button");
  assert.deepEqual(errors, []);
  assert.deepEqual(answers, ["Tiny label says OK."]);
  const turn2User = seenTurns[1][4];
  assert.equal(turn2User.content[2].text, "Zoomed region [100, 200, 300, 150]");
  assert.equal(
    turn2User.content[3].image_url.url,
    "data:image/png;base64,ZOOM",
  );
});

test("a gateway server error does not imply a missing model or retry the request", async () => {
  for (const status of [500, 502, 503, 504]) {
    const errors = [];
    let calls = 0;
    const client = makeClient(async () => {
      calls++;
      return Response.json(
        { error: { message: "private tool arguments" } },
        { status },
      );
    }, errors);
    await client.ask("What is on screen?");
    assert.equal(calls, 1);
    assert.deepEqual(errors, [`Custom gateway returned ${status}.`]);
    assert.deepEqual(client.history, []);
  }
});

test("thinking models preserve reasoning_content across history including Opensky-written replies", async () => {
  const seen = [];
  let turn = 0;
  const client = makeClient(async (_url, init) => {
    seen.push(JSON.parse(init.body).messages);
    turn++;
    return Response.json({
      choices: [
        {
          finish_reason: "stop",
          message: {
            role: "assistant",
            content: turn === 1 ? "First answer." : "Second answer.",
            ...(turn === 1 ? { reasoning_content: "thought-1" } : {}),
          },
        },
      ],
    });
  }, []);
  client.done = () => {};
  await client.ask("first");
  client.remember("stop", "Stopped.");
  await client.ask("second");
  assert.equal(seen[1][2].reasoning_content, "thought-1");
  assert.equal(seen[1][4].reasoning_content, "");
});

test("invalid inspect region gets one self-correction without aborting the turn", async () => {
  const errors = [],
    answers = [];
  let turn = 0;
  const client = makeClient(async () => {
    turn++;
    if (turn === 1) {
      return toolResponse(
        JSON.stringify({
          steps: [
            {
              action: "inspect",
              x: 900,
              y: 900,
              w: 300,
              h: 300,
              effect: "none",
            },
          ],
        }),
        "tool_calls",
      );
    }
    return Response.json({
      choices: [{ finish_reason: "stop", message: { content: "Recovered." } }],
    });
  }, errors);
  client.done = (text) => answers.push(text);
  await client.ask("Read the icon");
  assert.deepEqual(errors, []);
  assert.deepEqual(answers, ["Recovered."]);
  assert.equal(turn, 2);
});

test("same-provider fallbackModels retries on 429/503 during the first round only", async () => {
  const errors = [],
    answers = [],
    models = [];
  const client = makeClient(async (_url, init) => {
    const body = JSON.parse(init.body);
    models.push(body.model);
    if (models.length === 1) return new Response("busy", { status: 429 });
    return Response.json({
      choices: [{ finish_reason: "stop", message: { content: "Backup OK." } }],
    });
  }, errors);
  client.fallbackModels = ["backup/model"];
  client.done = (text) => answers.push(text);
  await client.ask("Hello");
  assert.deepEqual(models, ["vision/model", "backup/model"]);
  assert.deepEqual(errors, []);
  assert.deepEqual(answers, ["Backup OK."]);
});
