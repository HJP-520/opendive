const crypto = require("node:crypto");
const { WhisperGateway } = require("./vercel");
const { validModel, hasCapability } = require("./providers");
const { version } = require("../package.json");

const base = "https://opencode.ai/inference/go";
const modelsUrl = base + "/v1/models";
const chatEndpoint = base + "/openai/v1/chat/completions";

const hasImageInput = (list) =>
  Array.isArray(list) &&
  list.some(
    (item) =>
      typeof item === "string" &&
      (item === "image" || item.startsWith("image/")),
  );

async function openCodeGoModels(request = fetch) {
  const response = await request(modelsUrl, {
    signal: AbortSignal.timeout(8000),
    redirect: "error",
  });
  if (!response.ok) throw Error("OpenCode Go model list unavailable.");
  const data = (await response.json())?.data;
  if (!Array.isArray(data)) throw Error("OpenCode Go model list unavailable.");
  const ids = new Set(
    data
      .filter(
        (m) =>
          validModel("opencode", m?.id) &&
          hasImageInput(m.modalities?.input) &&
          hasCapability(m.modalities?.output, "text") &&
          m.capabilities?.tools?.supported === true,
      )
      .map((m) => m.id),
  );
  return [...ids].sort((a, b) => a.localeCompare(b)).map((id) => ({ id }));
}

class OpenCodeGo extends WhisperGateway {
  static stream = true;
  static label = "OpenCode Go";
  static endpoint = chatEndpoint;

  constructor(...args) {
    super(...args);
    this.sessionId = "ses_" + crypto.randomUUID();
  }

  extraHeaders() {
    return {
      "User-Agent": "opensky/" + version,
      "x-opencode-session": this.sessionId,
    };
  }
}

module.exports = { OpenCodeGo, openCodeGoModels };
