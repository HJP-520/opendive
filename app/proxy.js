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
  gemini: "https://generativelanguage.googleapis.com/",
  routerlive: "https://openrouter.ai/",
  opencode: "https://opencode.ai/",
};
const followProxy = async (service) =>
  addresses[service] && proxy?.follow(addresses[service]);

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
  proxyVariables,
  ProxiedSocket,
};
