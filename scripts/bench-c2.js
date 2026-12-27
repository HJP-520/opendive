// Reproducible read-only Stage C2 native & offline runtime benchmark harness.
// Never sends physical desktop input or modifies user data/clipboard.
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { formatCompactControls } = require("../app/frame-ring");
const { compressTrajectory } = require("../app/runtime/trajectory-compressor");
const {
  resolveAppShortcut,
  supportedApps,
} = require("../app/runtime/app-shortcuts");
const { defaultNativePath } = require("../app/headless/mcp");

const SHORTCUT_POSITIVES = [
  ["命令面板", "Code.exe", "primary+shift+p"],
  ["toggle terminal", "vscode", "primary+j"],
  ["新建文件夹", "explorer.exe", "primary+shift+n"],
  ["parent folder", "File Explorer", "alt+up"],
  ["旋转元件", "lceda-pro.exe", "space"],
  ["place wire", "KiCad", "w"],
  ["搜索联系人", "QQNT", "primary+f"],
  ["替换", "WINWORD.EXE", "primary+h"],
];

const SHORTCUT_NEGATIVES = [
  ["不要保存", "vscode"],
  ["don't save", "vscode"],
  ["delete everything", "explorer"],
  ["send hi to Bob", "qq"],
  ["save and close", "lceda-pro"],
  ["命令面板", "chrome"],
  ["new folder", "notepad"],
  ["replace all and print", "word"],
];

function resolveNativeExe(env = process.env) {
  const candidates = [];
  if (env.OPENSKY_NATIVE_PATH) candidates.push(env.OPENSKY_NATIVE_PATH);
  candidates.push(
    path.resolve(
      __dirname,
      "../src-tauri/target/x86_64-pc-windows-gnu/release/opensky-native.exe",
    ),
    path.resolve(__dirname, "../src-tauri/target/release/opensky-native.exe"),
  );
  const fallback = defaultNativePath(process.platform, env);
  if (fallback && fallback !== "opensky-native") candidates.push(fallback);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function median(values) {
  const nums = (Array.isArray(values) ? values : [])
    .filter((v) => typeof v === "number" && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  const raw =
    nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
  return round1(raw);
}

function summarizeNativeRuns(runs, binaryBytes = 0) {
  const list = Array.isArray(runs) ? runs.filter(Boolean) : [];
  if (!list.length) return null;
  const last = list[list.length - 1];
  const pick = (key) => median(list.map((r) => r[key]));
  const binaryMb =
    typeof binaryBytes === "number" && binaryBytes > 0
      ? Math.round((binaryBytes / (1024 * 1024)) * 100) / 100
      : null;
  return {
    runsCount: list.length,
    binaryMb,
    workingSetMb: pick("workingSetMb"),
    workingSetMbPostVision: pick("workingSetMbPostVision"),
    captureBackend: last.captureBackend ?? "none",
    dxgiFallbackReason: last.dxgiFallbackReason ?? null,
    captureResolution: `${last.captureWidth ?? 0}x${last.captureHeight ?? 0}`,
    roiResolution: `${last.roiWidth ?? 0}x${last.roiHeight ?? 0}`,
    windowsCount: last.windowsCount ?? 0,
    windowsMs: pick("windowsMs"),
    controlsCount: last.controlsCount ?? 0,
    controlsMs: pick("controlsMs"),
    captureMs: pick("captureMs"),
    captureWarmMs: pick("captureWarmMs"),
    roiMs: pick("roiMs"),
    somAnnotateMs: pick("somAnnotateMs"),
    jpegEncodeMs: pick("jpegEncodeMs"),
    diffSameMs: pick("diffSameMs"),
    ocrStatus: last.ocrStatus ?? "unknown",
    ocrMs: pick("ocrMs"),
    ocrLinesCount: last.ocrLinesCount ?? 0,
  };
}

function runOfflineMetrics() {
  const roles = ["button", "field", "checkbox", "menuitem", "tab", "listitem"];
  const controls = Array.from({ length: 60 }, (_, i) => ({
    controlId: `c${i + 1}`,
    role: roles[i % roles.length],
    name: `Action Control ${i + 1}`,
    x: (i * 17) % 980,
    y: (i * 29) % 960,
    left: (i * 17) % 950,
    top: (i * 29) % 930,
    w: 48,
    h: 24,
  }));
  const jsonBytes = Buffer.byteLength(JSON.stringify(controls), "utf8");
  const compactBytes = Buffer.byteLength(
    formatCompactControls(controls),
    "utf8",
  );
  const compactSavingsPct = round1((1 - compactBytes / jsonBytes) * 100);

  const apps = ["Explorer", "VSCode", "Browser", "KiCad", "Terminal"];
  const steps = Array.from({ length: 30 }, (_, i) => {
    const isRepeatedFail = i === 10 || i === 11;
    const hasSecret = i === 27;
    return {
      app: apps[Math.floor(i / 6) % apps.length],
      actionSummary: hasSecret
        ? "type sk-bench-secret-123456 https://private.bench.test"
        : isRepeatedFail
          ? "click stalled export button"
          : `click toolbar item ${i + 1} in workspace panel`,
      targetSig: isRepeatedFail
        ? "click@640,420"
        : `click@${(i * 31) % 900},${(i * 19) % 700}`,
      outcome: isRepeatedFail ? "unverified" : "confirmed",
      visualChanged: !isRepeatedFail,
    };
  });
  const rawBytes = Buffer.byteLength(JSON.stringify(steps), "utf8");
  const compressed = compressTrajectory(steps);
  const compressedBytes = Buffer.byteLength(compressed.text, "utf8");
  const trajSavingsPct = round1((1 - compressedBytes / rawBytes) * 100);
  const secretLeaked =
    compressed.text.includes("sk-bench-secret") ||
    compressed.text.includes("https://");

  let positivePassed = 0;
  for (const [text, app, expected] of SHORTCUT_POSITIVES) {
    if (resolveAppShortcut(text, app)?.text === expected) positivePassed++;
  }
  let falsePositives = 0;
  for (const [text, app] of SHORTCUT_NEGATIVES) {
    if (resolveAppShortcut(text, app) !== null) falsePositives++;
  }

  return {
    compactUia: {
      controlsCount: controls.length,
      jsonBytes,
      compactBytes,
      savingsPct: compactSavingsPct,
    },
    trajectory: {
      totalSteps: steps.length,
      rawBytes,
      compressedBytes,
      savingsPct: trajSavingsPct,
      secretLeaked,
    },
    shortcuts: {
      shortcutFamilies: supportedApps().length,
      positivePassed,
      positiveTotal: SHORTCUT_POSITIVES.length,
      falsePositives,
    },
  };
}

function fmtVal(value, suffix = "") {
  if (value === null || value === undefined) return "n/a";
  return `${value}${suffix}`;
}

function formatMarkdownReport(report) {
  const lines = [];
  lines.push(`# OpenDive Stage C2 Benchmark (${report.platform})`);
  lines.push("");
  if (report.native) {
    const n = report.native;
    const backendLabel =
      typeof n.captureBackend === "string"
        ? n.captureBackend.toUpperCase()
        : "none";
    lines.push(
      `## Native Stage C2 (local Windows measurement, median of ${n.runsCount} runs)`,
    );
    lines.push("");
    lines.push(
      "> Note: `warm capture` measures DXGI cached surface reuse on a static desktop, not sustained dynamic full-frame FPS.",
    );
    lines.push("");
    lines.push("| Metric | Value |");
    lines.push("| --- | --- |");
    lines.push(
      `| Binary size (\`opensky-native.exe\`) | ${fmtVal(n.binaryMb, " MB")} |`,
    );
    lines.push(
      `| Working Set RSS (startup) | ${fmtVal(n.workingSetMb, " MB")} |`,
    );
    lines.push(
      `| Working Set RSS (post-vision) | ${fmtVal(n.workingSetMbPostVision, " MB")} |`,
    );
    lines.push(
      `| Capture backend | \`${backendLabel}\` (fallback: \`${n.dxgiFallbackReason ?? "null"}\`) |`,
    );
    lines.push(
      `| Window enumeration (${n.windowsCount} windows) | ${fmtVal(n.windowsMs, " ms")} |`,
    );
    lines.push(
      `| UIA controls (${n.controlsCount} controls) | ${fmtVal(n.controlsMs, " ms")} |`,
    );
    lines.push(
      `| ${n.captureResolution} cold capture | ${fmtVal(n.captureMs, " ms")} |`,
    );
    lines.push(
      `| ${n.captureResolution} warm capture (static surface) | ${fmtVal(n.captureWarmMs, " ms")} |`,
    );
    lines.push(
      `| ${n.roiResolution} 1:1 physical ROI crop | ${fmtVal(n.roiMs, " ms")} |`,
    );
    lines.push(
      `| Set-of-Mark bitmap annotator | ${fmtVal(n.somAnnotateMs, " ms")} |`,
    );
    lines.push(`| JPEG encode | ${fmtVal(n.jpegEncodeMs, " ms")} |`);
    lines.push(
      `| ${n.captureResolution} \`u32\` same-frame diff | ${fmtVal(n.diffSameMs, " ms")} |`,
    );
    lines.push(
      `| WinRT OCR (${n.ocrStatus}, ${n.ocrLinesCount} lines) | ${fmtVal(n.ocrMs, " ms")} |`,
    );
    lines.push("");
  }
  const o = report.offline;
  lines.push(
    "## Offline Synthetic Runtime Eval (deterministic fixtures, not live-desktop benchmarks)",
  );
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  lines.push(
    `| Compact UIA (${o.compactUia.controlsCount} controls) | ${o.compactUia.savingsPct}% saved (${o.compactUia.compactBytes}/${o.compactUia.jsonBytes} B) |`,
  );
  lines.push(
    `| Trajectory compressor (${o.trajectory.totalSteps} steps) | ${o.trajectory.savingsPct}% saved (${o.trajectory.compressedBytes}/${o.trajectory.rawBytes} B, secretLeaked=${o.trajectory.secretLeaked}) |`,
  );
  lines.push(
    `| UFO2 shortcuts (${o.shortcuts.shortcutFamilies} families) | ${o.shortcuts.positivePassed}/${o.shortcuts.positiveTotal} exact, ${o.shortcuts.falsePositives} false positives |`,
  );
  return lines.join("\n");
}

function runBenchmark({ runs = 3, offlineOnly = false, exe = null } = {}) {
  const clampedRuns = Math.max(1, Math.min(10, Math.trunc(runs) || 3));
  let native = null;
  if (!offlineOnly) {
    const bin = exe || resolveNativeExe();
    if (bin && fs.existsSync(bin)) {
      const samples = [];
      for (let i = 0; i < clampedRuns; i++) {
        const stdout = execFileSync(bin, ["--benchmark-c2"], {
          encoding: "utf8",
          timeout: 30000,
          windowsHide: true,
        });
        samples.push(JSON.parse(stdout));
      }
      const binaryBytes = fs.statSync(bin).size;
      native = summarizeNativeRuns(samples, binaryBytes);
    }
  }
  return {
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    native,
    offline: runOfflineMetrics(),
  };
}

function parseCliArgs(argv) {
  let runs = 3;
  let json = false;
  let offlineOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--offline-only") {
      offlineOnly = true;
    } else if (arg === "--runs" && i + 1 < argv.length) {
      runs = Number(argv[++i]);
    } else if (arg.startsWith("--runs=")) {
      runs = Number(arg.slice("--runs=".length));
    }
  }
  return { runs, json, offlineOnly };
}

if (require.main === module) {
  const opts = parseCliArgs(process.argv.slice(2));
  const report = runBenchmark(opts);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatMarkdownReport(report));
  }
}

module.exports = {
  resolveNativeExe,
  median,
  summarizeNativeRuns,
  runOfflineMetrics,
  formatMarkdownReport,
  runBenchmark,
};
