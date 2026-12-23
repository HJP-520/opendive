// Compile app/controls/windows-helper.cs into a native .NET executable
// (vendor/helper/win-<arch>/OpenskyHelper.exe) using the system csc.exe so
// Windows UIA, GDI capture, and optional WinRT OCR start in ~20ms without PowerShell.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

function buildWindowsHelper({
  platform = process.platform,
  arch = process.arch,
  root = path.resolve(__dirname, ".."),
} = {}) {
  if (platform !== "win32") {
    console.log("OpenskyHelper.exe is built on Windows only.");
    return null;
  }
  const sysRoot = process.env.SystemRoot || "C:\\Windows";
  const framework = path.join(
    sysRoot,
    "Microsoft.NET",
    "Framework64",
    "v4.0.30319",
  );
  const csc = path.join(framework, "csc.exe");
  if (!fs.existsSync(csc)) {
    throw Error("Could not find .NET Framework compiler at " + csc);
  }
  const source = path.join(root, "app", "controls", "windows-helper.cs");
  const outDir = path.join(root, "vendor", "helper", "win-" + arch);
  const outFile = path.join(outDir, "OpenskyHelper.exe");
  fs.mkdirSync(outDir, { recursive: true });

  const refs = [
    path.join(framework, "WPF", "WindowsBase.dll"),
    path.join(framework, "WPF", "UIAutomationTypes.dll"),
    path.join(framework, "WPF", "UIAutomationClient.dll"),
    path.join(framework, "System.Web.Extensions.dll"),
    path.join(framework, "System.Drawing.dll"),
  ];
  for (const ref of refs) {
    if (!fs.existsSync(ref))
      throw Error("Missing .NET Framework assembly: " + ref);
  }

  const winrtRefs = [
    path.join(framework, "System.Runtime.dll"),
    path.join(framework, "System.Runtime.WindowsRuntime.dll"),
    path.join(framework, "System.Runtime.InteropServices.WindowsRuntime.dll"),
    path.join(sysRoot, "System32", "WinMetadata", "Windows.Media.winmd"),
    path.join(sysRoot, "System32", "WinMetadata", "Windows.Graphics.winmd"),
    path.join(sysRoot, "System32", "WinMetadata", "Windows.Storage.winmd"),
    path.join(sysRoot, "System32", "WinMetadata", "Windows.Foundation.winmd"),
    path.join(
      sysRoot,
      "System32",
      "WinMetadata",
      "Windows.Globalization.winmd",
    ),
  ];
  const hasWinRt = winrtRefs.every((p) => fs.existsSync(p));
  const define = hasWinRt ? "HELPER_EXE;WINRT_OCR" : "HELPER_EXE";
  const allRefs = hasWinRt ? [...refs, ...winrtRefs] : refs;
  const targetPlatform = arch === "arm64" ? "anycpu" : "x64";

  const args = [
    "/nologo",
    "/optimize+",
    "/target:exe",
    `/platform:${targetPlatform}`,
    `/define:${define}`,
    `/out:${outFile}`,
    ...allRefs.map((ref) => `/reference:${ref}`),
    source,
  ];
  const result = spawnSync(csc, args, {
    encoding: "utf8",
    windowsHide: true,
    stdio: "pipe",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = [result.stdout, result.stderr]
      .filter(Boolean)
      .join("\n")
      .trim();
    throw Error("Failed to compile OpenskyHelper.exe:\n" + detail);
  }
  const size = fs.statSync(outFile).size;
  if (!size) throw Error("Compiled OpenskyHelper.exe is empty.");
  console.log(
    `Built ${path.relative(root, outFile)} (${(size / 1024).toFixed(1)} KB, WinRT OCR: ${hasWinRt ? "enabled" : "disabled"})`,
  );
  return { outFile, size, hasWinRt };
}

if (require.main === module) {
  try {
    buildWindowsHelper();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { buildWindowsHelper };
