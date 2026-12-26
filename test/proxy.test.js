const test = require("node:test");
const assert = require("node:assert/strict");
const {
  systemProxy,
  proxyIn,
  proxyVariables,
  warmOrigin,
} = require("../app/proxy");

test("proxyIn parses PAC/system proxy answers safely", () => {
  for (const [answer, expected] of [
    ["DIRECT", null],
    ["", null],
    [undefined, null],
    ["PROXY 127.0.0.1:7890", "http://127.0.0.1:7890"],
    ["PROXY proxy.example:8080; DIRECT", "http://proxy.example:8080"],
    ["HTTPS proxy.example:8443", "https://proxy.example:8443"],
    ["DIRECT; PROXY proxy.example:8080", null],
    ["SOCKS5 127.0.0.1:1080; PROXY 127.0.0.1:7890", "http://127.0.0.1:7890"],
    ["SOCKS5 127.0.0.1:1080", null],
    ["PROXY", null],
  ]) {
    assert.equal(proxyIn(answer), expected, String(answer));
  }
});

test("systemProxy follows changes and bypasses loopback and unencrypted LAN URLs", async () => {
  const used = [];
  let answer = "DIRECT";
  const proxy = systemProxy({
    resolve: async () => answer,
    use: (settings) => {
      used.push(settings.https_proxy);
      return () => used.push("undo");
    },
  });
  for (const local of [
    "http://127.0.0.1:11434/api/tags",
    "http://localhost:8080/",
    "http://[::1]:8080/",
    "https://localhost:8443/",
    "http://192.168.1.20:1234/v1/models",
  ]) {
    await proxy.follow(local);
  }
  assert.deepEqual(used, []);
  answer = "PROXY 127.0.0.1:7890";
  await proxy.follow("https://opencode.ai/zen/go/v1/chat/completions");
  await proxy.follow("https://opencode.ai/zen/go/v1/chat/completions");
  answer = "DIRECT";
  await proxy.follow("https://opencode.ai/zen/go/v1/chat/completions");
  assert.deepEqual(used, ["http://127.0.0.1:7890", "undo"]);
});

test("proxyVariables preserves user overrides and sets HTTPS_PROXY + NO_PROXY", () => {
  const to = "http://127.0.0.1:7890";
  assert.deepEqual(proxyVariables({ PATH: "/bin" }, to), {
    HTTPS_PROXY: to,
    NO_PROXY: "localhost,127.0.0.1,[::1],::1",
  });
  assert.deepEqual(proxyVariables({ PATH: "/bin" }, null), {});
  assert.deepEqual(proxyVariables({ HTTPS_PROXY: "http://custom:80" }, to), {});
});

test("warmOrigin sends headerless HEAD, enforces cooldown, deduplicates, and ignores errors", async () => {
  const calls = [];
  let clock = 1000;
  const req = async (url, init) => {
    calls.push({ url, init });
    await new Promise((r) => setTimeout(r, 15));
    return { body: { cancel: async () => {} } };
  };
  const [a, b] = await Promise.all([
    warmOrigin("https://warm-test.example/v1/chat", {
      request: req,
      cooldownMs: 10000,
      now: () => clock,
    }),
    warmOrigin("https://warm-test.example/v1/models", {
      request: req,
      cooldownMs: 10000,
      now: () => clock,
    }),
  ]);
  assert.equal(a, true);
  assert.equal(b, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://warm-test.example/");
  assert.equal(calls[0].init.method, "HEAD");
  assert.equal(calls[0].init.headers, undefined);
  assert.equal(
    await warmOrigin("https://warm-test.example/", {
      request: req,
      cooldownMs: 10000,
      now: () => clock + 5000,
    }),
    false,
  );
  assert.equal(
    await warmOrigin("http://example.com/", {
      request: req,
      cooldownMs: 10000,
      now: () => clock + 20000,
    }),
    false,
  );
  assert.equal(
    await warmOrigin("https://fail-test.example/", {
      request: async () => {
        throw Error("offline");
      },
      now: () => clock,
    }),
    false,
  );
});
