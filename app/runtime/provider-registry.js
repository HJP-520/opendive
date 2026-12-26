const BUILTIN_PROVIDERS = {
  chatgpt: () => require("../codex").Subscription,
  openai: () => require("../openai").OpenAI,
  google: () => require("../openai").Google,
  api: () => require("../realtime"),
  gemini: () => require("../gemini").Gemini,
  routerlive: () => require("../gemini").Gemini,
  here: () => require("../local-vision"),
  ollama: () => require("../local-vision"),
  studio: () => require("../local-vision"),
  minicpm: () => require("../minicpm"),
  openrouter: (config) =>
    config?.routerAudio
      ? require("../openrouter").OpenRouter
      : require("../openrouter").OpenRouterText,
  trustedrouter: () => require("../trustedrouter").TrustedRouter,
  opencode: () => require("../opencode").OpenCodeGo,
  vercel: () => require("../vercel").Vercel,
  deepseek: () => require("../deepseek").DeepSeek,
  custom: () => require("../vercel").CustomGateway,
};

function createProviderRegistry(initial = BUILTIN_PROVIDERS) {
  const providers = new Map(Object.entries(initial));

  const register = (id, factory) => {
    if (typeof id !== "string" || !id.trim() || typeof factory !== "function") {
      throw Error("Invalid provider registration.");
    }
    providers.set(id, factory);
  };

  const resolve = (mode, config = {}) => {
    const factory = providers.get(mode);
    if (!factory) throw Error(`Unsupported provider: ${mode}`);
    return factory(config);
  };

  return {
    register,
    has: (id) => providers.has(id),
    resolve,
    list: () => [...providers.keys()],
  };
}

module.exports = { BUILTIN_PROVIDERS, createProviderRegistry };
