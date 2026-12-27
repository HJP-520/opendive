const { withoutCommandPrefix } = require("./commands");

function desktopCommand(input) {
  const line = withoutCommandPrefix(input.trim().replace(/\s+/g, " "))
    .replace(/[.!?]+$/, "")
    .trim()
    .toLowerCase();
  if (line === "use this window") return "window";
  if (line === "check my computer") return "check";
  if (/^(?:use this window|check my computer)\b/.test(line)) return "invalid";
}

// Probe errors, window identities, coordinates and image bytes never cross IPC.
// Check cancellation between probes, including when an OS call fails.
async function computerCheck({
  platform = process.platform,
  permissions,
  restricted,
  capture,
  display,
  focus,
  pointer,
  voice,
  speech,
  signal,
}) {
  const rows = [];
  async function probe(read) {
    signal?.throwIfAborted();
    let result;
    try {
      result = await read();
    } catch {}
    signal?.throwIfAborted();
    return result;
  }
  function add(name, ok, yes, no) {
    rows.push({ name, ok: !!ok, detail: ok ? yes : no });
  }
  const available = (value) => value === "ready" || value === "test";
  const screen =
    !restricted && available(permissions.screen) && (await probe(capture));
  add(
    "Screen capture",
    screen,
    "The test picture was discarded.",
    restricted
      ? "One window only is on. Screen test skipped."
      : platform === "win32"
        ? "OpenDive couldn’t see the screen. Check screen capture in Windows Settings."
        : "Turn on screen access and reopen OpenDive.",
  );
  if (restricted) rows[0].skipped = true;
  const monitor = await probe(display);
  const { x, y, width, height } = monitor?.bounds || {};
  const scale = monitor?.scaleFactor;
  const valid =
    [x, y, width, height, scale].every(Number.isFinite) &&
    width > 0 &&
    height > 0 &&
    scale > 0;
  add(
    "Display",
    valid,
    width + " × " + height + " · " + Math.round(scale * 100) + "%",
    "Check your display selection in More.",
  );
  add(
    "Keyboard focus",
    available(permissions.input) && (await probe(focus)),
    "The active window was identified.",
    !focus && available(permissions.input)
      ? "This desktop can’t report keyboard focus."
      : "Check input access and focus a window.",
  );
  if (!focus && available(permissions.input)) rows.at(-1).skipped = true;
  const point = await probe(pointer);
  add(
    "Pointer",
    valid &&
      point &&
      Number.isFinite(point.x) &&
      Number.isFinite(point.y) &&
      point.x >= x &&
      point.x < x + width &&
      point.y >= y &&
      point.y < y + height,
    "Position checked without clicking.",
    "Move the pointer onto the selected display.",
  );
  if (voice === "off") add("Voice", true, "Voice is off.");
  else if (!available(permissions.mic))
    add("Voice", false, null, "Check microphone access.");
  else if (voice === "remote")
    add("Voice", true, "Online voice was not tested.");
  else
    add(
      "Voice",
      await probe(speech),
      "Local speech is ready.",
      "Check local speech setup.",
    );
  if (voice === "off" || (voice === "remote" && available(permissions.mic)))
    rows.at(-1).skipped = true;
  return rows;
}

// Structured, privacy-safe diagnostics for CLI `--doctor` and MCP `opensky_status`.
// Never include API keys, window titles, screenshot bytes, or local paths.
function machineDiagnostics({
  platform = process.platform,
  version = "",
  elevated = null,
  displays = [],
  selectedDisplayId = null,
  uia = null,
  inputMonitor = null,
  permissions = null,
  voice = null,
  workflows = [],
  nativeC2 = null,
  capabilities = null,
} = {}) {
  const safeDisplays = Array.isArray(displays)
    ? displays.map((d) => ({
        id: d?.id ?? null,
        primary: Boolean(d?.primary),
        selected:
          selectedDisplayId != null
            ? d?.id === selectedDisplayId
            : Boolean(d?.primary),
        bounds: d?.bounds ?? null,
        physicalBounds: d?.physicalBounds ?? null,
        scaleFactor: Number.isFinite(d?.scaleFactor) ? d.scaleFactor : 1,
      }))
    : [];
  const safeWorkflows = Array.isArray(workflows)
    ? workflows.map((w) =>
        typeof w === "string"
          ? w
          : {
              name: String(w?.name ?? ""),
              steps: Array.isArray(w?.steps) ? w.steps.length : 0,
              fields: Array.isArray(w?.fields) ? w.fields : [],
            },
      )
    : [];
  return {
    platform,
    version: String(version ?? ""),
    elevated: typeof elevated === "boolean" ? elevated : null,
    displays: safeDisplays,
    uia: uia && typeof uia === "object" ? { ...uia } : null,
    inputMonitor:
      inputMonitor && typeof inputMonitor === "object"
        ? { ...inputMonitor }
        : null,
    permissions:
      permissions && typeof permissions === "object"
        ? { ...permissions }
        : null,
    voice: voice && typeof voice === "object" ? { ...voice } : null,
    savedWorkflows: safeWorkflows,
    ...(nativeC2 && typeof nativeC2 === "object"
      ? {
          nativeC2: {
            binaryAvailable: Boolean(nativeC2.binaryAvailable),
            daemonRunning: Boolean(nativeC2.daemonRunning),
            daemonVersion:
              typeof nativeC2.daemonVersion === "string"
                ? nativeC2.daemonVersion
                : null,
          },
        }
      : {}),
    ...(capabilities && typeof capabilities === "object"
      ? {
          capabilities: {
            shortcutFamilies: Number.isFinite(capabilities.shortcutFamilies)
              ? capabilities.shortcutFamilies
              : 0,
            playbooksTotal: Number.isFinite(capabilities.playbooksTotal)
              ? capabilities.playbooksTotal
              : 0,
            playbooksVerified: Number.isFinite(capabilities.playbooksVerified)
              ? capabilities.playbooksVerified
              : 0,
          },
        }
      : {}),
  };
}

module.exports = { computerCheck, desktopCommand, machineDiagnostics };
