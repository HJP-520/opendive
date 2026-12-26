const http = require("node:http");
const https = require("node:https");
const WebSocket = require("ws");
const { isLoopback } = require("./gateway-url");

// Follow the system proxy (including V2Ray / Clash system proxy mode) while
// keeping loopback and unencrypted LAN traffic direct so local secrets never
// leave through a proxy.
const local = "localhost,127.0.0.1,[::1],::1";
const direct = ({ protocol, hostname }) =>
  !["https:", "wss:"].includes(protocol) || isLoopback(hostname);

function proxyIn(answer) {
  for (const part of String(answer ?? "").split(";")) {
    const [kind, place] = part.trim().split(/\s+/);
    if (/^direct$/i.test(kind)) break;
    const scheme = { proxy: "http://", https: "https://" }[kind.toLowerCase()];
    if (!scheme || !place) continue;
    try {
      return new URL(scheme + place).origin;
    } catch {
      continue;
    }
  }
  return null;
}

function systemProxy({
  resolve,
  use = typeof http.setGlobalProxyFromEnv === "function"
    ? http.setGlobalProxyFromEnv
    : () => () => {},
  limit = 2000,
}) {
  let current = null,
    undo = null;
  async function find(address) {
    let url;
    try {
      url = new URL(address);
    } catch {
      return;
    }
    if (direct(url)) return;
    let timer;
    const late = new Promise((done) => {
      timer = setTimeout(done, limit);
    });
    const answer = await Promise.race([
      resolve(url.origin + "/").catch(() => {}),
      late,
    ]);
    clearTimeout(timer);
    return answer === undefined ? undefined : proxyIn(answer);
  }
  function take(next) {
    if (next === undefined || next === current) return;
    undo?.();
    undo = next && use({ https_proxy: next, no_proxy: local });
    current = next;
  }
  return {
    follow: async (address) => take(await find(address)),
    fetch: (request) => async (input, init) => {
      const next = await find(input?.url ?? input);
      take(next);
      return request(input, init);
    },
    get current() {
      return current;
    },
  };
}

let proxy = null;
function followSystemProxy(session) {
  if (proxy || !session?.resolveProxy) return;
  proxy = systemProxy({ resolve: (url) => session.resolveProxy(url) });
  globalThis.fetch = proxy.fetch(globalThis.fetch);
}

const addresses = {
  chatgpt: "https://chatgpt.com/",
  api: "https://api.openai.com/",
  openai: "https://api.openai.com/",
  google: "https://generativelanguage.googleapis.com/",
  gemini: "https://generativelanguage.googleapis.com/",
  routerlive: "https://openrouter.ai/",
  openrouter: "https://openrouter.ai/",
  deepseek: "https://api.deepseek.com/",
  trustedrouter: "https://trustedrouter.com/",
  vercel: "https://ai-gateway.vercel.sh/",
  opencode: "https://opencode.ai/",
};
const followProxy = async (service) =>
  addresses[service] && proxy?.follow(addresses[service]);

const warmLast = new Map();
const warmInFlight = new Map();
function warmOrigin(
  address,
  {
    request = globalThis.fetch,
    timeoutMs = 3000,
    cooldownMs = 45000,
    now = () => Date.now(),
  } = {},
) {
  let url;
  try {
    url = new URL(address);
  } catch {
    return Promise.resolve(false);
  }
  if (url.protocol !== "https:" && !isLoopback(url.hostname))
    return Promise.resolve(false);
  const origin = url.origin;
  const last = warmLast.get(origin);
  if (last !== undefined && now() - last < cooldownMs)
    return Promise.resolve(false);
  const existing = warmInFlight.get(origin);
  if (existing) return existing;
  const job = (async () => {
    try {
      await proxy?.follow(origin + "/");
      const res = await request(origin + "/", {
        method: "HEAD",
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      await res?.body?.cancel?.().catch?.(() => {});
      warmLast.set(origin, now());
      return true;
    } catch {
      return false;
    } finally {
      warmInFlight.delete(origin);
    }
  })();
  warmInFlight.set(origin, job);
  return job;
}
function warmProvider(service, customBaseUrl, opts) {
  const target =
    service === "custom" ? customBaseUrl : (addresses[service] ?? null);
  return target ? warmOrigin(target, opts) : Promise.resolve(false);
}

class ProxiedSocket extends WebSocket {
  constructor(url, options) {
    super(
      url,
      proxy?.current && !direct(new URL(url))
        ? { ...options, agent: https.globalAgent }
        : options,
    );
  }
}

function proxyVariables(env, to = proxy?.current) {
  if (
    !to ||
    Object.keys(env).some((name) => /^(?:https?|all)_proxy$/i.test(name))
  )
    return {};
  return { HTTPS_PROXY: to, NO_PROXY: local };
}

module.exports = {
  systemProxy,
  proxyIn,
  followSystemProxy,
  followProxy,
  warmOrigin,
  warmProvider,
  proxyVariables,
  ProxiedSocket,
};
