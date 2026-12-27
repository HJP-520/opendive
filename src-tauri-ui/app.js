const invoke = (...args) => window.__TAURI__.core.invoke(...args);
const $ = (id) => document.getElementById(id);

function setOutput(value) {
  $("output").textContent =
    typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

async function refreshStatus() {
  try {
    const s = await invoke("get_shell_status");
    $("mem-pill").textContent = `${s.workingSetMb.toFixed(1)} MB`;
    $("m-app").textContent = s.activeApp || "--";
    $("m-bridge").textContent = s.bridgeReachable ? "已连接" : "离线";
    $("m-daemon").textContent = s.daemonReachable
      ? `就绪 (#${s.daemonEpochSeq ?? 0})`
      : "未运行";
    $("m-mem").textContent =
      `${s.playbooksTotal ?? 0} 剧本 · ${s.shortcutsFamilies ?? 0} 族`;
    const dot = $("status-dot");
    dot.classList.toggle("warn", !s.bridgeReachable && !s.daemonReachable);
    dot.classList.toggle("busy", Boolean(s.bridgeBusy));
  } catch (err) {
    setOutput(`读取状态失败：${err}`);
  }
}

async function withBusyButton(btnId, fn) {
  const btn = $(btnId);
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    await fn();
  } finally {
    btn.disabled = false;
  }
}

async function loadTelemetry() {
  try {
    const t = await invoke("get_c2_telemetry");
    $("m-displays").textContent = `${t.displays.length} 屏`;
  } catch {}
}

$("btn-observe").addEventListener("click", () =>
  withBusyButton("btn-observe", async () => {
    setOutput("正在执行原生 Rust COM UIA 扫描…");
    try {
      const data = await invoke("observe_native");
      $("mem-pill").textContent = `${data.workingSetMb.toFixed(1)} MB`;
      $("m-app").textContent = data.activeApp || "--";
      $("m-wins").textContent = `${data.windows.length}`;
      $("m-uia").textContent =
        `${data.controlsMs.toFixed(1)} ms (${data.controls.length})`;
      setOutput(data);
    } catch (err) {
      setOutput(`UIA 扫描失败：${err}`);
    }
  }),
);

$("btn-daemon").addEventListener("click", () =>
  withBusyButton("btn-daemon", async () => {
    try {
      const res = await invoke("toggle_embedded_daemon");
      setOutput(res);
    } catch (err) {
      setOutput(`启停 C2 守护失败：${err}`);
    }
    refreshStatus();
  }),
);

$("btn-probe").addEventListener("click", () =>
  withBusyButton("btn-probe", async () => {
    setOutput("正在执行原生 C2 只读自检…");
    try {
      const res = await invoke("run_c2_probe");
      $("mem-pill").textContent = `${res.workingSetMb.toFixed(1)} MB`;
      $("m-app").textContent = res.activeApp || "--";
      $("m-displays").textContent = `${res.displaysCount} 屏`;
      const backend = String(res.captureBackend || "none").toUpperCase();
      $("m-cap").textContent =
        `${backend} · OCR ${res.ocrAvailable ? "✓" : "×"}`;
      setOutput(res);
    } catch (err) {
      setOutput(`C2 自检失败：${err}`);
    }
  }),
);

$("btn-mcp-cfg").addEventListener("click", async () => {
  try {
    const snippet = await invoke("get_mcp_config_snippet");
    setOutput(snippet);
  } catch (err) {
    setOutput(`读取 MCP 配置失败：${err}`);
  }
});

$("btn-pill").addEventListener("click", async () => {
  try {
    const visible = await invoke("toggle_pill");
    setOutput(`原生 Direct2D 胶囊可见状态：${visible}`);
  } catch (err) {
    setOutput(`切换胶囊失败：${err}`);
  }
});

$("btn-tasks").addEventListener("click", async () => {
  try {
    const res = await invoke("bridge_tasks", { limit: 10 });
    setOutput(res);
  } catch (err) {
    setOutput(`读取任务失败：${err}`);
  }
});

$("btn-stop").addEventListener("click", async () => {
  try {
    const res = await invoke("bridge_stop");
    setOutput(res);
  } catch (err) {
    setOutput(`停止任务失败：${err}`);
  }
  refreshStatus();
});

$("btn-close").addEventListener("click", () => {
  invoke("close_sheet").catch(() => {});
});

$("prompt-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("prompt-input").value.trim();
  if (!text) return;
  setOutput(`正在发送至桥接服务：${text}`);
  try {
    const res = await invoke("bridge_submit", { text });
    if (res?.ok !== false) {
      $("prompt-input").value = "";
    }
    setOutput(res);
  } catch (err) {
    setOutput(`发送失败：${err}`);
  }
  refreshStatus();
});

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") invoke("close_sheet").catch(() => {});
});

refreshStatus();
loadTelemetry();
setInterval(refreshStatus, 2500);
