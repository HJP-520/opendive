// Cross-packaging needs the destination's optional Koffi dependency too.
const { existsSync, rmSync } = require("node:fs");
const { join } = require("node:path");
const { verifySources } = require("./verify-sources");
const { verifyPrograms } = require("./verify-programs");
module.exports = async ({
  appOutDir,
  electronPlatformName,
  arch,
  packager,
}) => {
  const cpu = require("builder-util").Arch[arch];
  const root =
    electronPlatformName === "darwin"
      ? join(
          appOutDir,
          packager.appInfo.productFilename + ".app",
          "Contents",
          "Resources",
        )
      : join(appOutDir, "resources");
  const entries = verifySources(
    join(root, "app.asar"),
    packager.projectDir,
    electronPlatformName === "linux"
      ? ["assets/icon.png", "packaging/omarchy/opensky.lua"]
      : [],
  );
  const extra = entries.find(
    (s) => !/^\/(app|assets|node_modules|package\.json)(\/|$)/.test(s),
  );
  if (extra || !entries.includes("/app/main.js"))
    throw Error(
      "Unexpected package contents: " + (extra || "missing app/main.js"),
    );
  const buildTool = entries.find((s) =>
    /\/node_modules\/(?:@electron\/asar|electron-builder|electron-winstaller|glob)\/package\.json$/.test(
      s,
    ),
  );
  if (buildTool)
    throw Error("Unexpected build dependency in app: " + buildTool);
  for (const file of [
    "/app/bar-bounds.js",
    "/app/gateway-url.js",
    "/app/chat-stream.js",
    "/app/controls/worker.js",
    "/app/controls/review-preload.js",
    "/app/controls/review.html",
    "/app/controls/review.css",
    "/app/setup.html",
    "/app/setup-preload.js",
    "/app/helper.html",
    "/app/coach.html",
    "/app/menu.html",
    "/app/menu-preload.js",
    "/app/tokens.css",
    "/app/controls/mac.js",
    "/app/controls/linux.js",
    "/app/controls/windows.js",
    "/app/controls/windows-helper.cs",
    "/app/controls/win-capture.js",
    "/app/controls/som-annotator.js",
    "/app/proxy.js",
    "/app/label-worker.js",
    "/app/acting-lock.js",
    "/app/app-notes.js",
    "/app/headless/mcp.js",
    "/app/mcp-bridge.js",
    "/app/opencode.js",
    "/app/win-hooks.js",
    "/app/win-hooks-worker.js",
    "/app/controls/outcome.js",
    "/app/diagnostics.js",
    "/app/workflow-learning.js",
    "/app/coordinates.js",
    "/app/frame-ring.js",
    "/app/runtime/action-registry.js",
    "/app/runtime/provider-registry.js",
    "/app/runtime/session-bus.js",
    "/app/runtime/resource-guard.js",
    "/app/runtime/session-manager.js",
    "/app/runtime/loop-detector.js",
    "/app/runtime/session-memory.js",
    "/app/runtime/playbook-library.js",
    "/app/runtime/app-shortcuts.js",
    "/app/runtime/recovery-advisor.js",
    "/app/runtime/trajectory-compressor.js",
    "/app/runtime/mcp-controller.js",
  ]) {
    if (!entries.includes(file))
      throw Error("Missing application file: " + file);
  }
  if (electronPlatformName === "linux") {
    if (!existsSync(join(root, "app.asar.unpacked", "app", "gnome-portal.py")))
      throw Error(
        "The GNOME desktop portal helper must be available to Python.",
      );
    return;
  }
  // Voice must work on a computer with nothing else installed.
  verifyPrograms(root, electronPlatformName);
  const name = "koffi-" + electronPlatformName + "-" + cpu;
  if (
    !existsSync(
      join(
        root,
        "app.asar.unpacked",
        "node_modules",
        "@koromix",
        name,
        electronPlatformName + "_" + cpu,
        "koffi.node",
      ),
    )
  )
    throw Error(
      "Missing " +
        name +
        ". Install dependencies on the target platform before packaging.",
    );
  const licensePath = join(appOutDir, "LICENSES.chromium.html");
  if (existsSync(licensePath)) {
    try {
      rmSync(licensePath, { force: true });
    } catch {}
  }
};
