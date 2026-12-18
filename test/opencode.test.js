const test = require("node:test");
const assert = require("node:assert/strict");
const { OpenCodeGo, openCodeGoModels } = require("../app/opencode");
const {
  availableKey,
  defaults,
  readKey,
  saveConfig,
} = require("../app/providers");
const { version } = require("../package.json");

const base = "https://opencode.ai/inference/go";
const model = defaults.opencode;
const entry = (
  id,
  input = ["text", "image/png"],
  output = ["text"],
  supported = true,
) => ({
  id,
  modalities: { input, output },
  capabilities: { tools: { supported } },
});

test("OpenCode Go catalog lists only multimodal tool-capable models without credentials", async () => {
  const list = await openCodeGoModels(async (url, options) => {
    assert.equal(url, base + "/v1/models");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers, undefined);
    return Response.json({
      data: [
        entry(model),
        entry(model),
        entry("claude-haiku-5-5", ["text", "image/jpeg"]),
        entry("deepseek-v4-pro", ["text"]),
        entry("text-embedding-3-small", ["text"], ["embedding"], false),
        entry("jev-1.14", ["text", "image/png"], ["decision"], false),
        entry("no-tools-vision", ["text", "image"], ["text"], false),
        entry("bad id"),
        null,
      ],
    });
  });
  assert.deepEqual(list, [{ id: "claude-haiku-5-5" }, { id: model }]);
  await assert.rejects(
    openCodeGoModels(async () => new Response(null, { status: 503 })),
    /OpenCode Go model list unavailable/,
  );
  await assert.rejects(
    openCodeGoModels(async () => Response.json({ data: {} })),
    /OpenCode Go model list unavailable/,
  );
});

test("OpenCode Go keeps its saved key separate and checks key prefixes", () => {
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(s),
    decryptString: (b) => b.toString(),
  };
  const before = {
    routerSecret: Buffer.from("sk-or-example").toString("base64"),
  };
  const prefs = { provider: "opencode", model, preferences: "" };
  assert.throws(
    () =>
      saveConfig(
        before,
        { ...prefs, provider: "api", key: "oc_sk_example" },
        storage,
        {},
      ),
    /Choose OpenCode Go for this key/,
  );
  assert.throws(
    () => saveConfig(before, { ...prefs, key: "sk-or-example" }, storage, {}),
    /Choose OpenRouter for this key/,
  );
  const saved = saveConfig(
    before,
    { ...prefs, key: "oc_sk_synthetic_test" },
    storage,
    {},
  );
  assert.equal(readKey("opencode", saved, storage, {}), "oc_sk_synthetic_test");
  assert.equal(readKey("openrouter", saved, storage, {}), "sk-or-example");
  const removed = saveConfig(saved, { ...prefs, remove: true }, storage, {});
  assert.equal(readKey("opencode", removed, storage, {}), "");
  assert.equal(readKey("openrouter", removed, storage, {}), "sk-or-example");
});

const openCodeEnv = { OPENCODE_API_KEY: "oc_sk_synthetic_env" };

test("an OpenCode Go key is discovered when it is the only configured key", () => {
  assert.equal(availableKey({}, openCodeEnv), "opencode");
});

for (const [provider, keyVar] of [
  ["vercel", "AI_GATEWAY_API_KEY"],
  ["deepseek", "DEEPSEEK_API_KEY"],
  ["trustedrouter", "TRUSTEDROUTER_API_KEY"],
]) {
  test(`an OpenCode Go key does not change the existing ${provider} fallback`, () => {
    assert.equal(
      availableKey({}, { ...openCodeEnv, [keyVar]: "synthetic-key" }),
      provider,
    );
  });
}

test("OpenCode Go sends a stable x-opencode-session header and streams responses", async () => {
  const replies = [];
  const sessions = [];
  const client = new OpenCodeGo(
    "oc_sk_synthetic_test",
    {
      model,
      preferences: "",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => "data:image/jpeg;base64,AA==",
      act: assert.fail,
      error: assert.fail,
      done: (reply) => replies.push(reply),
    },
    async (url, options) => {
      assert.equal(url, base + "/openai/v1/chat/completions");
      assert.equal(options.redirect, "error");
      assert.equal(
        options.headers.Authorization,
        "Bearer oc_sk_synthetic_test",
      );
      assert.equal(options.headers["User-Agent"], "opensky/" + version);
      assert.match(options.headers["x-opencode-session"], /^ses_[0-9a-f-]+$/);
      sessions.push(options.headers["x-opencode-session"]);
      const body = JSON.parse(options.body);
      assert.equal(body.model, model);
      assert.equal(body.stream, true);
      assert.equal(body.tools[0].function.name, "desktop");
      assert.equal(body.messages.at(-1).content[1].type, "image_url");
      return new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"Terminal window"},"finish_reason":"stop"}]}\n\n',
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  );
  await client.ask("What is on screen?");
  await client.ask("And now?");
  assert.deepEqual(replies, ["Terminal window", "Terminal window"]);
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0], sessions[1]);
});
