const { spawn } = require("node:child_process");
const fs = require("node:fs");
const nativePath = require("node:path");
const zlib = require("node:zlib");
const { win32: path } = nativePath;
const { cleanName, containerRoles, focusData } = require("./map");

const helperSource = fs
  .readFileSync(nativePath.join(__dirname, "windows-helper.cs"), "utf8")
  .split(/\r?\n#if HELPER_EXE\b/)[0]
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith("//"))
  .join("\n");
const helperSourceB64 = zlib
  .gzipSync(Buffer.from(helperSource, "utf8"))
  .toString("base64");

function resolveHelperExe() {
  if (process.platform !== "win32") return null;
  const candidates = [];
  if (process.resourcesPath) {
    candidates.push(
      nativePath.join(process.resourcesPath, "helper", "OpenskyHelper.exe"),
    );
  }
  candidates.push(
    nativePath.resolve(
      __dirname,
      "..",
      "..",
      "vendor",
      "helper",
      "win-" + process.arch,
      "OpenskyHelper.exe",
    ),
  );
  return candidates.find((file) => fs.existsSync(file)) || null;
}

// Windows PowerShell ships with the .NET Framework UI Automation client. Keep
// it out of Electron's UI thread: a single provider call can block indefinitely.
// This entire command is constant. Only a PID, window token, point and (after
// verifying the response) a fixed acknowledgement ever travel over stdin.
const scriptBody =
  String.raw`
$ErrorActionPreference = 'Stop'
$writer = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), [Text.UTF8Encoding]::new($false))
$writer.AutoFlush = $true
# Use the installed .NET Framework's WPF assemblies directly. A name-only
# Add-Type can spend the entire input deadline searching for a module.
$wpf = [IO.Path]::Combine([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory(), 'WPF')
$references = foreach ($lib in 'WindowsBase', 'UIAutomationTypes', 'UIAutomationClient') {
  $file = [IO.Path]::Combine($wpf, $lib + '.dll')
  [void][Reflection.Assembly]::LoadFrom($file)
  $file
}
Import-Module -Name ([IO.Path]::Combine($PSHOME, 'Modules', 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Utility.psd1'))
$uiaGz = [Convert]::FromBase64String('` +
  helperSourceB64 +
  String.raw`')
$uiaMs = [IO.MemoryStream]::new($uiaGz)
$uiaDec = [IO.Compression.GZipStream]::new($uiaMs, [IO.Compression.CompressionMode]::Decompress)
$uiaReader = [IO.StreamReader]::new($uiaDec, [Text.Encoding]::UTF8)
$uiaSource = $uiaReader.ReadToEnd()
$uiaReader.Dispose(); $uiaDec.Dispose(); $uiaMs.Dispose()
$loaded = $false
if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
  try {
    $cacheDir = [IO.Path]::Combine($env:LOCALAPPDATA, 'Opensky', 'cache')
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
      $hashBytes = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($uiaSource))
      $hash = [BitConverter]::ToString($hashBytes).Replace('-', '').ToLowerInvariant().Substring(0, 16)
    } finally {
      $sha.Dispose()
    }
    $dll = [IO.Path]::Combine($cacheDir, "opensky-uia-$hash.dll")
    if (-not (Test-Path -LiteralPath $dll)) {
      [void][IO.Directory]::CreateDirectory($cacheDir)
      $tmp = [IO.Path]::Combine($cacheDir, "opensky-uia-$hash-$([Guid]::NewGuid().ToString('N')).dll")
      Add-Type -OutputAssembly $tmp -ReferencedAssemblies $references -TypeDefinition $uiaSource
      try {
        [IO.File]::Move($tmp, $dll)
      } catch {
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
      }
    }
    if (Test-Path -LiteralPath $dll) {
      [void][Reflection.Assembly]::LoadFrom($dll)
      $loaded = $null -ne ('ActiveWindow' -as [type])
    }
  } catch {
    $loaded = $false
  }
}
if (-not $loaded) {
  Add-Type -ReferencedAssemblies $references -TypeDefinition $uiaSource
}
while ($true) {
  $line = [Console]::ReadLine()
  if ($null -eq $line) { exit 0 }
  $request = ConvertFrom-Json -InputObject $line
  try {
    if ($request.warm) {
      $writer.WriteLine('true')
      continue
    }
    if ($request.trim) {
      try { [void][ActiveWindow]::TrimMemory() } catch {}
      $writer.WriteLine('true')
      continue
    }
    if ($request.ime) {
      $composing = $false
      if ($request.self) { try { $composing = [ImeProbe]::IsComposing([int]$request.self) } catch {} }
      $writer.WriteLine($composing.ToString().ToLowerInvariant())
      continue
    }
    if ($request.focus) {
      $focus = $null
      if ($request.self) { try { $focus = [ActiveWindow]::Focus($request.self) } catch {} }
      $writer.WriteLine((ConvertTo-Json -InputObject $focus -Depth 4 -Compress))
      continue
    }
    if ($request.headless -and $request.allowBackgroundTab -and $request.window) {
      $view = [ActiveWindow]::new($request.self, [string]$request.window)
    } else {
      $view = [ActiveWindow]::new($request.self)
    }
    $isSetValue = [bool]$request.setValue
    $allowBgTab = [bool]($request.headless -and -not $isSetValue -and $request.allowBackgroundTab)
    $controlId = if ($request.controlId) { [string]$request.controlId } else { '' }
    $ok = $true
    if ($request.window) {
      if ($request.window -cne $view.window) { $ok = $false }
      elseif ($isSetValue) { $view.ProbeSetValue($controlId, $request.x, $request.y) }
      elseif ($allowBgTab -and $controlId -and $view.backgroundTab) { $view.ProbeBackgroundTab($controlId) }
      elseif ($controlId) { $view.ProbeById($controlId, $request.x, $request.y, [bool]$request.headless) }
      else { $view.Probe($request.x, $request.y, [bool]$request.headless) }
    } elseif ($request.probe) {
      $view.Probe([int]$request.x, [int]$request.y, $false)
    } else {
      $mode = if ($request.mode) { [string]$request.mode } else { '' }
      $rootId = if ($request.rootId) { [string]$request.rootId } else { '' }
      $view.Walk([bool]$request.named, $mode, $rootId)
    }
    $validWindow = if ($allowBgTab -and $view.backgroundTab) { $view.Alive() } else { $view.Active() }
    if (-not $ok -or -not $validWindow) {
      $writer.WriteLine('null')
      continue
    }
    $writer.WriteLine((ConvertTo-Json -InputObject $view -Depth 4 -Compress))
    if ($request.press -and -not $view.pointerOnly -and [Console]::ReadLine() -ceq 'invoke') {
      $writer.WriteLine($view.Activate([bool]$request.headless).ToString().ToLowerInvariant())
    } elseif ($isSetValue -and -not $view.pointerOnly) {
      $ackLine = [Console]::ReadLine()
      if ($null -ne $ackLine) {
        $ack = ConvertFrom-Json -InputObject $ackLine
        if ($ack.cmd -ceq 'setvalue') { $writer.WriteLine($view.ApplyValue([string]$ack.text).ToString().ToLowerInvariant()) }
        else { $writer.WriteLine('false') }
      }
    }
  } catch {
    $writer.WriteLine('null')
  }
}
`
    .replace(/^\s+/gm, "")
    .replace(/#[^\n]*\n/g, "");
const script = scriptBody;

const roles = new Set([
  "button",
  "link",
  "tab",
  "checkbox",
  "radio",
  "menuitem",
  "switch",
  "field",
  "combobox",
  "listitem",
]);
const headlessRoles = new Set([
  "button",
  "link",
  "checkbox",
  "switch",
  "tab",
  "radio",
  "menuitem",
]);
const token = (value) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function item(value, { includeContainers = false } = {}) {
  if (!value) return null;
  const { id, name, role, x, y, width, height, state, childCount } = value;
  const isContainer = containerRoles.has(role);
  if (
    !token(id) ||
    (!roles.has(role) && !(includeContainers && isContainer)) ||
    (state != null && typeof state !== "boolean") ||
    (childCount != null && (!Number.isInteger(childCount) || childCount < 0)) ||
    !cleanName(name) ||
    ![x, y, width, height].every(
      (n) => Number.isFinite(n) && Math.abs(n) <= 1_000_000,
    ) ||
    width < 1 ||
    height < 1
  )
    return null;
  return {
    id,
    name,
    role,
    x,
    y,
    width,
    height,
    ...(state != null && { state }),
    ...(isContainer && childCount != null && { childCount }),
  };
}

function snapshotData(value, named, { includeContainers = false } = {}) {
  if (
    !token(value?.window) ||
    !Array.isArray(value.controls) ||
    value.controls.length > (named ? 512 : 96) ||
    (value.truncated !== undefined && typeof value.truncated !== "boolean")
  )
    return null;
  const controls = value.controls
    .map((entry) => item(entry, { includeContainers }))
    .filter(Boolean);
  if (new Set(controls.map((c) => c.id)).size !== controls.length) return null;
  return {
    window: value.window,
    controls,
    ...(value.truncated && { truncated: true }),
  };
}

const rectKeys = new Set(["x", "y", "width", "height"]);
function sameTarget(reply, window, expected) {
  if (
    reply?.window !== window ||
    !Array.isArray(reply.controls) ||
    reply.controls.length !== 1
  )
    return false;
  const current = item(reply.controls[0]);
  return (
    current &&
    current.state === expected.state &&
    Object.keys(expected).every((key) =>
      rectKeys.has(key)
        ? Number.isFinite(current[key]) &&
          Number.isFinite(expected[key]) &&
          Math.abs(current[key] - expected[key]) <= 1.5
        : current[key] === expected[key],
    )
  );
}

function windowsFocus(value) {
  const focus = focusData(value, token);
  if (!focus?.frame || !value?.outer || !value?.visible) return focus;
  // Discard only a border Windows can account for on this exact window.
  // Never trim a field, guess an allowance or clip to the chosen display.
  const { frame, field } = focus;
  if (!Object.keys(frame).every((key) => frame[key] === value.outer[key]))
    return focus;
  const visible = focusData(
    { window: focus.window, frame: value.visible },
    token,
  )?.frame;
  const inside = (a, b) =>
    a.x >= b.x &&
    a.y >= b.y &&
    a.x + a.width <= b.x + b.width &&
    a.y + a.height <= b.y + b.height;
  if (
    visible &&
    inside(visible, frame) &&
    (!value.field || (field && inside(field, visible)))
  )
    focus.frame = visible;
  return focus;
}

function ocrData(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    if (!entry || typeof entry.text !== "string") continue;
    const r = entry.rect;
    if (
      !r ||
      ![r.left, r.top, r.right, r.bottom].every(Number.isFinite) ||
      r.right <= r.left ||
      r.bottom <= r.top
    )
      continue;
    out.push({
      text: entry.text,
      confidence: Number.isFinite(entry.confidence) ? entry.confidence : 0,
      rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
      flags: Number.isInteger(entry.flags) ? entry.flags : 0,
    });
  }
  return out;
}

function captureData(value) {
  if (
    !value ||
    typeof value.image !== "string" ||
    !value.image.startsWith("data:image/") ||
    !Number.isInteger(value.width) ||
    !Number.isInteger(value.height) ||
    value.width < 1 ||
    value.height < 1
  )
    return null;
  return {
    image: value.image,
    width: value.width,
    height: value.height,
  };
}

function openHelper(start, helperPath = null) {
  const { SystemRoot = "C:\\Windows", TEMP, TMP } = process.env;
  if (helperPath) {
    return start(helperPath, [], {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
      cwd: nativePath.dirname(helperPath),
      env: {
        SystemRoot,
        WINDIR: SystemRoot,
        TEMP,
        TMP,
        USERPROFILE: process.env.USERPROFILE,
        APPDATA: process.env.APPDATA,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
      },
    });
  }
  const dir = path.join(SystemRoot, "System32", "WindowsPowerShell", "v1.0");
  return start(
    path.join(dir, "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Mta", "-Command", script],
    {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
      cwd: dir,
      env: {
        SystemRoot,
        WINDIR: SystemRoot,
        TEMP,
        TMP,
        // PowerShell and the .NET compiler need their normal per-user cache
        // directories. Keep provider keys and third-party module paths out.
        USERPROFILE: process.env.USERPROFILE,
        APPDATA: process.env.APPDATA,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        ProgramData: process.env.ProgramData,
        ProgramFiles: process.env.ProgramFiles,
        ComSpec: path.join(SystemRoot, "System32", "cmd.exe"),
        PATH: [path.join(SystemRoot, "System32"), SystemRoot, dir].join(";"),
        PSModulePath: path.join(dir, "Modules"),
      },
    },
  );
}

function createAdapter(
  start = process.platform === "win32" && spawn,
  {
    persistent = Boolean(start && start === spawn),
    helperPath = start === spawn ? resolveHelperExe() : null,
  } = {},
) {
  let worker = null,
    workerReady = false,
    workerBuffer = "",
    pending = null,
    idleTimer = null,
    lastLatencyMs = null,
    lastMethod = null,
    workerQueue = Promise.resolve();

  function prepareRequest(method, options) {
    const {
      window,
      control,
      signal,
      check,
      x,
      y,
      timeoutMs,
      mode,
      rootId,
      headless,
      width,
      height,
      crop,
      maxDim,
      quality,
      format,
      bgra,
    } = options ?? {};
    const warming = method === "warm";
    const trimming = method === "trim";
    const ime = method === "ime";
    const capturing = method === "capture";
    const ocring = method === "ocr";
    const probing = method === "probe";
    const focusing = method === "focus";
    const reading = method === "snapshot" || probing || focusing;
    const press = method === "press";
    const settingValue = method === "setValue";
    const failure = ocring ? [] : reading || capturing ? null : false;
    if (!start || signal?.aborted) return { ok: false, failure };
    const request = { self: process.pid };
    let expected;
    let includeContainers = false;
    if (warming) {
      request.warm = true;
    } else if (trimming) {
      request.trim = true;
    } else if (ime) {
      request.ime = true;
    } else if (ocring) {
      if (
        !helperPath ||
        !Number.isInteger(width) ||
        !Number.isInteger(height) ||
        width < 1 ||
        height < 1 ||
        typeof bgra !== "string" ||
        !bgra.length
      )
        return { ok: false, failure };
      request.ocr = true;
      request.width = width;
      request.height = height;
      request.bgra = bgra;
    } else if (capturing) {
      if (
        !helperPath ||
        ![x, y, width, height].every(Number.isFinite) ||
        width < 1 ||
        height < 1
      )
        return { ok: false, failure };
      request.capture = true;
      request.x = Math.round(x);
      request.y = Math.round(y);
      request.width = Math.round(width);
      request.height = Math.round(height);
      if (crop != null) {
        if (
          typeof crop !== "object" ||
          ![crop.x, crop.y, crop.w, crop.h].every(Number.isFinite) ||
          crop.w <= 0 ||
          crop.h <= 0
        )
          return { ok: false, failure };
        request.crop = { x: crop.x, y: crop.y, w: crop.w, h: crop.h };
      }
      if (Number.isFinite(maxDim) && maxDim > 0)
        request.maxDim = Math.round(maxDim);
      if (Number.isFinite(quality) && quality >= 1 && quality <= 100)
        request.quality = Math.round(quality);
      if (format === "png" || format === "jpeg") request.format = format;
    } else if (focusing) {
      request.focus = true;
    } else if (probing) {
      if (!Number.isFinite(x) || !Number.isFinite(y))
        return { ok: false, failure };
      request.probe = true;
      request.x = Math.round(x);
      request.y = Math.round(y);
    } else if (reading) {
      if (options?.named === true) request.named = true;
      if (mode === "skeleton") {
        request.mode = "skeleton";
        includeContainers = true;
      }
      if (rootId != null) {
        if (!token(rootId)) return { ok: false, failure };
        request.rootId = rootId;
      }
    } else if (!reading) {
      expected = item(control);
      const allowHeadless = press && headless === true;
      if (
        !token(window) ||
        !expected ||
        (press &&
          (allowHeadless
            ? !headlessRoles.has(expected.role)
            : expected.role !== "button")) ||
        (settingValue &&
          (typeof options?.text !== "string" ||
            !["field", "combobox"].includes(expected.role)))
      )
        return { ok: false, failure };
      request.window = window;
      request.controlId = expected.id;
      request.x = Math.floor(expected.x + expected.width / 2);
      request.y = Math.floor(expected.y + expected.height / 2);
      request.press = press;
      if (settingValue) {
        request.setValue = true;
        request.headless = true;
      } else if (allowHeadless) {
        request.headless = true;
        if (expected.role === "tab") {
          request.allowBackgroundTab = true;
        }
      }
    }
    return {
      ok: true,
      method,
      warming,
      trimming,
      ime,
      capturing,
      ocring,
      reading,
      probing,
      focusing,
      press,
      settingValue,
      valueText: settingValue ? options.text : undefined,
      includeContainers,
      failure,
      request,
      expected,
      window,
      signal,
      check,
      timeoutMs,
      maxBuffer: capturing
        ? 8 * 1024 * 1024
        : ocring
          ? 2 * 1024 * 1024
          : 96 * 1024,
    };
  }

  function workerActivity(child, active) {
    const fn = active ? "ref" : "unref";
    child?.[fn]?.();
    child?.stdin?.[fn]?.();
    child?.stdout?.[fn]?.();
  }

  function dropWorker(kill = true) {
    clearTimeout(idleTimer);
    idleTimer = null;
    const child = worker;
    worker = null;
    workerReady = false;
    workerBuffer = "";
    if (kill && child && child.exitCode === null) child.kill();
  }

  function ensureWorker() {
    if (worker && worker.exitCode === null && !worker.killed) return worker;
    workerBuffer = "";
    const child = openHelper(start, helperPath);
    worker = child;
    const abortWorker = () => {
      if (worker !== child) return;
      const current = pending;
      dropWorker(false);
      current?.fail();
    };
    child.once("error", abortWorker);
    child.stdin.once("error", abortWorker);
    child.stdout.once("error", abortWorker);
    child.once("close", abortWorker);
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      if (worker !== child || !pending) {
        if (worker === child) dropWorker(true);
        return;
      }
      workerBuffer += chunk;
      const limit = pending?.maxBuffer ?? 96 * 1024;
      if (workerBuffer.length > limit) return pending.fail(true);
      let nl;
      while (
        worker === child &&
        pending &&
        (nl = workerBuffer.indexOf("\n")) !== -1
      ) {
        const line = workerBuffer.slice(0, nl);
        workerBuffer = workerBuffer.slice(nl + 1);
        pending.onLine(line);
      }
    });
    return child;
  }

  function runPersistent(spec) {
    const {
      method,
      warming,
      trimming,
      ime,
      capturing,
      ocring,
      reading,
      probing,
      focusing,
      press,
      settingValue,
      valueText,
      includeContainers,
      failure,
      request,
      expected,
      window,
      signal,
      check,
      timeoutMs,
      maxBuffer,
    } = spec;
    const job = () =>
      new Promise((resolve) => {
        if (signal?.aborted) return resolve(failure);
        clearTimeout(idleTimer);
        idleTimer = null;
        const cold = !worker || worker.exitCode !== null || worker.killed;
        const timeout =
          cold || warming
            ? Math.max(40, Math.min(15000, timeoutMs ?? 4800))
            : capturing
              ? Math.max(40, Math.min(5000, timeoutMs ?? 2500))
              : ocring
                ? Math.max(40, Math.min(8000, timeoutMs ?? 3000))
                : ime
                  ? Math.max(40, Math.min(1850, timeoutMs ?? 250))
                  : probing || focusing
                    ? Math.max(
                        40,
                        Math.min(1850, timeoutMs ?? (focusing ? 300 : 150)),
                      )
                    : 1850;
        const unknown = ocring
          ? []
          : reading || capturing
            ? null
            : press || settingValue
              ? "unsent"
              : "late";
        let child,
          checking = false,
          confirmed = false,
          done = false;
        const startedAt = performance.now();
        const deadline = startedAt + timeout;
        const finish = (value, keepAlive = true) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
          if (pending?.finish === finish) pending = null;
          lastLatencyMs = Math.round((performance.now() - startedAt) * 10) / 10;
          lastMethod = method;
          if (!keepAlive) {
            dropWorker(true);
          } else if (worker === child && worker.exitCode === null) {
            workerActivity(child, false);
            if (trimming) {
              idleTimer = setTimeout(() => dropWorker(true), 45_000);
            } else {
              idleTimer = setTimeout(() => {
                idleTimer = null;
                if (
                  worker === child &&
                  workerReady &&
                  worker.exitCode === null
                ) {
                  trim();
                } else {
                  dropWorker(true);
                }
              }, 15_000);
            }
            idleTimer.unref?.();
          }
          resolve(value);
        };
        const cancel = () => finish(failure, false);
        const late = () =>
          finish(confirmed || checking || !cold ? failure : unknown, false);
        const timer = setTimeout(late, timeout);
        try {
          child = ensureWorker();
          workerActivity(child, true);
          pending = {
            finish,
            maxBuffer,
            fail: (kill = false) => finish(failure, !kill && false),
            onLine: async (raw) => {
              if (done || checking) return;
              try {
                const reply = JSON.parse(raw);
                workerReady = true;
                if (warming) return finish(reply === true);
                if (trimming) return finish(reply === true);
                if (ime) return finish(reply === true);
                if (ocring) return finish(ocrData(reply));
                if (capturing) return finish(captureData(reply));
                if (focusing) return finish(windowsFocus(reply));
                if (reading)
                  return finish(
                    snapshotData(reply, request.named, { includeContainers }),
                  );
                if (confirmed) return finish(reply === true);
                if (signal?.aborted || !sameTarget(reply, window, expected))
                  return finish(
                    false,
                    !((press || settingValue) && reply !== null),
                  );
                if (!press && !settingValue) return finish(true);
                if (
                  reply.pointerOnly !== undefined &&
                  typeof reply.pointerOnly !== "boolean"
                )
                  return cancel();
                if (check) {
                  checking = true;
                  const allowed = await check().catch(() => false);
                  checking = false;
                  if (allowed === false) return cancel();
                }
                if (done || signal?.aborted) return cancel();
                if (reply.pointerOnly) return finish("pointer", true);
                if (performance.now() >= deadline - 400)
                  return finish(unknown, false);
                confirmed = true;
                child.stdin.write(
                  settingValue
                    ? JSON.stringify({ cmd: "setvalue", text: valueText }) +
                        "\n"
                    : "invoke\n",
                );
              } catch {
                cancel();
              }
            },
          };
          signal?.addEventListener("abort", cancel, { once: true });
          child.stdin.write(JSON.stringify(request) + "\n");
        } catch {
          cancel();
        }
      });
    const runTask = workerQueue.catch(() => {}).then(job);
    workerQueue = runTask;
    return runTask;
  }

  function runSingle(spec) {
    const {
      warming,
      ime,
      capturing,
      ocring,
      reading,
      probing,
      focusing,
      press,
      settingValue,
      valueText,
      includeContainers,
      failure,
      request,
      expected,
      window,
      signal,
      check,
      timeoutMs,
      maxBuffer,
    } = spec;
    return new Promise((resolve) => {
      let child,
        buffer = "",
        checking = false,
        confirmed = false,
        result,
        done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        if (child?.exitCode === null) child.kill();
        resolve(value);
      };
      const cancel = () => finish(failure);
      const timeout = capturing
          ? Math.max(40, Math.min(5000, timeoutMs ?? 2500))
          : ocring
            ? Math.max(40, Math.min(8000, timeoutMs ?? 3000))
            : probing || focusing
              ? Math.max(40, Math.min(1850, timeoutMs ?? 1850))
              : 1850,
        deadline = performance.now() + timeout;
      const timer = setTimeout(cancel, timeout);
      try {
        child = openHelper(start, helperPath);
        signal?.addEventListener("abort", cancel, { once: true });
        child.once("error", cancel);
        child.stdin.once("error", cancel);
        child.stdout.once("error", cancel);
        child.once("close", (code) =>
          finish(
            code === 0 && result !== undefined && !buffer && !signal?.aborted
              ? result
              : failure,
          ),
        );
        child.stdout.setEncoding("utf8").on("data", async (chunk) => {
          if (done) return;
          buffer += chunk;
          if (checking || buffer.length > maxBuffer || result !== undefined)
            return cancel();
          if (!buffer.includes("\n")) return;
          try {
            const reply = JSON.parse(buffer);
            buffer = "";
            if (warming) return (result = reply === true);
            if (ime) return (result = reply === true);
            if (ocring) return (result = ocrData(reply));
            if (capturing) return (result = captureData(reply));
            if (focusing) return (result = windowsFocus(reply));
            if (reading)
              return (result = snapshotData(reply, request.named, {
                includeContainers,
              }));
            if (confirmed) return (result = reply === true);
            if (signal?.aborted || !sameTarget(reply, window, expected))
              return cancel();
            if (!press && !settingValue) return (result = true);
            if (
              reply.pointerOnly !== undefined &&
              typeof reply.pointerOnly !== "boolean"
            )
              return cancel();

            // A user may take over while PowerShell or a provider starts.
            if (check) {
              checking = true;
              if ((await check()) === false) return cancel();
              checking = false;
            }
            if (done || signal?.aborted) return cancel();
            if (reply.pointerOnly) return finish("pointer");
            if (performance.now() >= deadline) return cancel();
            confirmed = true;
            child.stdin.end(
              settingValue
                ? JSON.stringify({ cmd: "setvalue", text: valueText }) + "\n"
                : "invoke\n",
            );
          } catch {
            cancel();
          }
        });
        const line = JSON.stringify(request) + "\n";
        if (press || settingValue) child.stdin.write(line);
        else child.stdin.end(line);
      } catch {
        cancel();
      }
    });
  }

  function run(method, options) {
    const spec = prepareRequest(method, options);
    if (!spec.ok) return Promise.resolve(spec.failure);
    return persistent ? runPersistent(spec) : runSingle(spec);
  }
  function warm(signal, { timeoutMs } = {}) {
    if (!start || !persistent) return;
    if (worker && workerReady && worker.exitCode === null && !worker.killed)
      return;
    const limit = Number.isFinite(timeoutMs)
      ? Math.max(400, Math.min(15000, timeoutMs))
      : 4800;
    const deadline = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(limit)])
      : AbortSignal.timeout(limit);
    const spec = prepareRequest("warm", { signal: deadline, timeoutMs: limit });
    if (!spec.ok) return;
    return runPersistent(spec).then(Boolean);
  }
  function trim(signal) {
    if (!start || !persistent) return Promise.resolve(false);
    if (!worker || !workerReady || worker.exitCode !== null || worker.killed)
      return Promise.resolve(false);
    const deadline = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(500)])
      : AbortSignal.timeout(500);
    const spec = prepareRequest("trim", { signal: deadline, timeoutMs: 500 });
    if (!spec.ok) return Promise.resolve(false);
    return runPersistent(spec).then(Boolean);
  }
  return {
    snapshot: (options) => run("snapshot", options),
    probe: (options) => run("probe", options),
    focus: (options) => run("focus", options),
    ime: (options) => run("ime", options),
    ocr: (options) => run("ocr", options),
    capture: (options) => run("capture", options),
    matches: (options) => run("matches", options),
    press: (options) => run("press", options),
    setValue: (options) => run("setValue", options),
    warm,
    trim,
    close: ({ keepWarm } = {}) => {
      if (!keepWarm) dropWorker(true);
    },
    stats: () => ({
      persistent,
      native: Boolean(helperPath),
      ready: Boolean(
        worker && workerReady && worker.exitCode === null && !worker.killed,
      ),
      pid: worker && worker.exitCode === null ? worker.pid : null,
      lastLatencyMs,
      lastMethod,
    }),
    dispose: () => dropWorker(true),
  };
}

module.exports = {
  createAdapter,
  windowsFocus,
  resolveHelperExe,
  ...createAdapter(),
};
