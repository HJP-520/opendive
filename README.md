# OpenDive

**Windows-first AI desktop agent with multi-client MCP isolation, local WinRT OCR, persistent UIA helper, and a pure-Rust Stage C1/C2 native execution plane.**

> OpenDive is an MIT-licensed community fork of [saadkamal/opensky](https://github.com/saadkamal/opensky), retaining the original MIT copyright notice in [LICENSE](LICENSE).  
> 本项目是基于 [saadkamal/opensky](https://github.com/saadkamal/opensky) 的 MIT 开源增强分支，聚焦 Windows 10/11 原生执行效率、多智能体 MCP 协作与轻量化 Rust 执行面。

<p>
  <a href="https://github.com/HJP-520/opendive/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/HJP-520/opendive/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-1767d6"></a>
  <img alt="Platform: Windows x64 primary" src="https://img.shields.io/badge/platform-Windows%20x64%20primary-0078d4">
</p>

- **Quick links / 快速导航:** [Key Upgrades](#key-upgrades-over-upstream) · [Build from Source](#build-from-source) · [MCP Integration](#mcp-integration) · [Rust Stage C1/C2](#rust-stage-c1c2-native-execution-plane) · [Platform Support](#platform-support) · [Security](#security--unsigned-builds) · [中文简介](#中文简介)

---

## Key Upgrades over Fork Base (`saadkamal/opensky` v0.9.0 @ `57b982d`)

> Note: Comparisons below are against the fork base `57b982d` (v0.9.0 + 15 commits), **not** current upstream HEAD. Upstream `saadkamal/opensky` continues advancing independently (including adding its own Windows UIA helper in later releases).

| Area | OpenDive Enhancement |
| --- | --- |
| **MCP Server (10 tools)** | Full stdio MCP server (`bin/opensky-mcp.js`) with `X-Opensky-Session` multi-client isolation (`frameRing` & `controlLeases` per session, LRU cap 16, cross-session invalidation on mutation), session-scoped `POST /stop` (preserving sibling active sessions unless `scope: "all"`), `dryRun`, `sourceFrameId` freshness checks, epoch-fenced `waitFor` (`POST /wait_for`, including state-aware `waitFor.controlQuery`), post-action UIA controls on `opensky_act` (`includeControls`, `compactControls`, `diffControls`, `controlQuery`), Set-of-Mark (`annotate=true`) with clean guard baseline, compact UIA digest (`63.8%` on synthetic 60-control fixture), semantic `diffControls`, skeleton/subtree drill-down, `controlId` leases, and spawn `error` listeners. |
| **Enhanced Windows Helper** | Expanded persistent `OpenskyHelper.exe` (.NET Framework 4.x `csc.exe`, building on the Windows UIA helper design) with cached `CacheRequest` & `RuntimeId`, UWP `CoreWindow` penetration, headless `Invoke` / `Toggle` / `Select` / `ExpandCollapse` / `ValuePattern.SetValue`, bounded image/line limits, in-memory PowerShell fallback (no unverified disk DLL cache), and `LargeObjectHeapCompactionMode.CompactOnce` working-set trimming. |
| **Local WinRT OCR & Redaction** | Zero-cost on-device OCR supporting `image=false&ocr=true` with ROI `region`, 2×2 overlapping tiled fallback, 2× upscale fallback for small text, CJK inter-character spacing normalization, and unified JS/Rust secret redaction covering cloud keys (`sk-`, `oc_sk_`, `gh*_`, `xox*-`, `AIza`, `AQ.`, `vck_`, `AKIA`/`ASIA`, `gsk_`), Bearer tokens, PEM headers, labeled secrets, and 6-digit OTPs near OTP keywords. |
| **Agent Reliability & Memory** | Loop detector (1/2/3-step cycles + 3× visual stagnation), System-2 structured recovery advisor (8 deterministic strategies + IME paste hint), shared Electron/Rust OS-Copilot parameterized playbook library (`playbooks.json`, `/playbooks`), UFO² bilingual app-specific shortcuts (`/shortcuts`), session scratchpad, and long-horizon trajectory compressor (`90.5%` on synthetic 30-step fixture with secret/URL redaction). |
| **Performance & Reliability** | In-process GDI `HALFTONE` capture, vectorized `Uint32Array` diff with caret-only filtering, Raw Input preemption resilience, PID-reuse-safe UIPI checks, IME/modal guards, fractional-DPI rounding tolerance, and smoother floating-bar hover/shrink transitions. |
| **Rust Stage C1/C2 (`src-tauri/`)** | Optional Tauri v2 + Direct2D pill shell with embedded daemon toggle, multi-monitor sheet positioning, standalone Stop/Tasks fallback, and pure-Rust execution plane (`--daemon`, `--mcp`, `--benchmark-c2`): `3.6 MB` release binary, `20.8 MB` startup RSS / `86.6 MB` post-vision RSS, `DXGI` Desktop Duplication (`2.8 ms` static-surface warm capture, automatic `GDI` fallback, `OPENSKY_CAPTURE=gdi` override), persistent 4 MB MTA WinRT OCR worker (`5s` timeout) with CJK spacing & secret redaction, `1.3 ms` Set-of-Mark annotator, `focus_window`, exact-lease headless UIA + ACT-6 clipboard sequence guard + RAII drag/hold release guards, aligned `RAWINPUT` preemption, bounded HTTP headers/connections & stdio line reads, dynamic per-step `cost_native.rs` (safe key-chord allowlist + single-point raw-click UIA probe + per-step UIPI), fail-closed post-action verification (`None` → `unverified`), shared `playbooks_native.rs`, and standalone stdio `--mcp` server (**9 tools**, including `opensky_shortcuts` & `opensky_playbooks`, zero Node.js required). |
| **OpenCode Go & App Notes** | Adds OpenCode Go provider support (bring your own key) and persistent per-app short hints with process alias resolution (`app-notes`). |

For compatibility with existing MCP clients and local configurations, the binary filename (`Opensky.exe`), user data folder (`%APPDATA%\Opensky`), and `opensky_*` MCP tool names are preserved.

---

## Build from Source

### Prerequisites

- **Node.js 24** and `npm`
- **Windows 10/11 x64** (primary tested platform)
- **.NET Framework 4.x** (`csc.exe` is built into Windows for `OpenskyHelper.exe`)
- **Optional (Rust Stage C1/C2):** Rust toolchain (`rustup` / `cargo`, MSVC or `x86_64-pc-windows-gnu` with MinGW/w64devkit)

### Electron App + Helper

```bash
node scripts/check-lockfile.js
npm ci --ignore-scripts
npm run build:helper
npm run check
npm start
```

Package an unpacked directory build without publishing:

```bash
npx electron-builder --win --dir --x64 --publish never
```

> Automatic in-app updates remain **disabled by default** (`allowInstall: false` in `app/main.js`) so official upstream installers never overwrite local OpenDive builds.

### Rust Stage C1/C2 Native Execution Plane (Optional)

```powershell
# Run unit tests (uses cargo from PATH; pass -RustupHome / -CargoHome / -ExtraPath / -Target if custom)
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/build-tauri.ps1 -Test

# Build optimized release binary
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/build-tauri.ps1

# Run reproducible 3-run median benchmark (+ offline runtime metrics)
npm run bench:c2
node scripts/bench-c2.js --runs 3 --json
node scripts/bench-c2.js --offline-only --json
```

### Native Stage C2 Snapshot (Windows x64 local measurement, median of 3 runs)

Measured via `npm run bench:c2` (`x86_64-pc-windows-gnu`, release LTO, `OPENSKY_CAPTURE=auto`).  
*Caveat:* `warm capture` measures DXGI cached surface reuse on a static desktop, not sustained dynamic full-frame FPS.

| Metric | Value |
| --- | --- |
| Binary size (`opensky-native.exe`) | `3.6 MB` |
| Working Set RSS (startup) | `20.8 MB` |
| Working Set RSS (post-vision) | `86.6 MB` |
| Capture backend | `DXGI` (`dxgiFallbackReason: null`) |
| Window enumeration (`12` windows) | `0.9 ms` |
| UIA controls (`71` controls) | `158.2 ms` |
| `1440×960` cold / warm capture (static surface) | `144.9 ms` / `2.8 ms` |
| `540×288` 1:1 physical ROI crop | `6.3 ms` |
| Set-of-Mark bitmap annotator | `1.3 ms` |
| JPEG encode | `13.6 ms` |
| `1440×960` `u32` same-frame diff | `3.2 ms` |
| WinRT OCR (persistent 4 MB MTA worker) | `ok` (`4` lines, `100.5 ms`) |

### Offline Synthetic Runtime Eval (deterministic fixtures, not live-desktop benchmarks)

Measured via `node scripts/bench-c2.js --offline-only --json` using fixed synthetic fixtures (`60` controls, `30` steps, `8+8` bilingual shortcut queries):

| Fixture Metric | Result |
| --- | --- |
| Compact UIA (`60` synthetic controls) | `63.8%` saved (`2463/6805 B`) |
| Trajectory compressor (`30` synthetic steps) | `90.5%` saved (`418/4406 B`, `secretLeaked=false`) |
| UFO² shortcuts (`5` families, `8+8` pairs) | `8/8` exact, `0` false positives |

---

## MCP Integration

OpenDive supports three MCP modes (preserving `opensky_*` tool names):

1. **Electron GUI Bridge (10 tools, interactive approvals):**

```json
{
  "mcpServers": {
    "opensky": {
      "command": "node",
      "args": ["bin/opensky-mcp.js"],
      "env": {
        "OPENSKY_MCP_SESSION": "my-agent-client"
      }
    }
  }
}
```

2. **Node MCP backed by Rust C2 Daemon (auto-launch supported):**

```json
{
  "mcpServers": {
    "opensky-c2": {
      "command": "node",
      "args": ["bin/opensky-mcp.js"],
      "env": {
        "OPENSKY_BACKEND": "rust-c2",
        "OPENSKY_MCP_SESSION": "my-agent-client"
      }
    }
  }
}
```

3. **Standalone Pure-Rust Stdio MCP (9 tools, zero Node.js/Electron required, fail-closed via `cost_native.rs` on approval-required actions):**

```json
{
  "mcpServers": {
    "opensky-native": {
      "command": "src-tauri/target/release/opensky-native.exe",
      "args": ["--mcp"]
    }
  }
}
```

When `OPENSKY_MCP_SESSION` is omitted, each stdio MCP process generates an isolated `mcp-<pid>-<rand>` session ID and sends it via the `X-Opensky-Session` header.

---

## Platform Support

| Platform | Status |
| --- | --- |
| **Windows 10/11 x64** | **Primary target & actively verified** (Electron, `OpenskyHelper.exe`, WinRT OCR, MCP bridge, Rust Stage C1/C2) |
| **macOS / Linux** | Inherited from upstream `saadkamal/opensky`; **not re-verified** on OpenDive fork commits |

---

## Security & Unsigned Builds

- **Read [SECURITY.md](SECURITY.md) before granting desktop control.** OpenDive can send real mouse/keyboard input and capture your screen.
- **No secrets included:** Provider API keys are never bundled. Bring your own keys (via environment variables or the encrypted settings store). Default `reviewMode` stays conservative (`"matters"` / `"all"`).
- **Localhost only & fail-closed daemon:** Both the Electron MCP bridge and the experimental Rust `--daemon` bind strictly to `127.0.0.1:0` with CSPRNG Bearer authentication, `Host`/`Origin` checks, bounded headers/connections, and `X-Opensky-Session` isolation (including session-scoped `POST /stop`). The standalone `--daemon` has no interactive consent popup and fails closed (`403 approval_required`) via dynamic `cost_native.rs` checks (tracking `focus_window`, probing raw clicks via UIA, and enforcing an explicit safe key-chord allowlist).
- **Source-build only (no prebuilt GitHub Releases yet):** OpenDive currently distributes source code only — no prebuilt Release installers or EV code-signed binaries are published yet. Build directly from source using the commands above; self-packaged binaries may trigger Windows SmartScreen / Defender warnings on `SendInput` / Raw Input hooks.
- **Report vulnerabilities privately:** [GitHub Security Advisories](https://github.com/HJP-520/opendive/security/advisories/new).

---

## 中文简介

**OpenDive** 是基于 [saadkamal/opensky](https://github.com/saadkamal/opensky) 的 MIT 开源增强分支，面向 Windows 10/11 桌面环境深度优化：

- **多客户端 MCP 与安全加固**：相比分叉基线 `saadkamal/opensky`（`v0.9.0 @ 57b982d`；上游本身也在持续独立演进），保留 `opensky_*` 工具名兼容，新增 `X-Opensky-Session` 会话隔离、会话级 `POST /stop`、Set-of-Mark 数字标注（`annotate=true`）、Epoch 围栏 `waitFor`、`opensky_act` 动作后直返控件树、统一 JS/Rust 云密钥/PEM/OTP 脱敏、循环检测、System-2 恢复建议、共享 `playbooks.json`、UFO² 双语快捷键与轨迹压缩（离线合成夹具节省 `63.8%` / `90.5%`）。
- **增强型原生 helper 与 ROI OCR**：在 Windows UIA helper 基础上扩展 UWP `CoreWindow` 穿透、无头 UIA 操作、输入/行长边界限制、纯内存 PowerShell 回退、`LOH` 内存压缩，以及带 2×2 分块、2× 上采样与中文字符间距规整的本地 WinRT OCR。
- **Rust Stage C1/C2 原生执行面（可选）**：位于 `src-tauri/`，`3.6 MB` 发布体积、启动 RSS **`20.8 MB`** / 视觉激活后 RSS **`86.6 MB`**，提供 DXGI 桌面复制（静态桌面热采集 `2.8 ms`，自动 GDI 回退与 `OPENSKY_CAPTURE=gdi` 切换）、常驻 4 MB MTA WinRT OCR 线程（`5s` 超时）、`1.3 ms` SoM 标注、对齐 `RAWINPUT` 抢占、动态 `focus_window` 审批与按键白名单、单点 UIA 原始点击探测、失败关闭结果校验、HTTP/Stdio DoS 限流、RAII 按键/拖拽释放，以及零 Node.js 依赖的原生 **9 工具** `--mcp` Stdio 服务。
- **发布与构建说明**：当前仅提供源码构建（尚未发布预编译 GitHub Releases 与商业签名安装包），源码构建见上方 [Build from Source](#build-from-source)，安全模型详见 [SECURITY.md](SECURITY.md)。

---

## License & Upstream Credits

Licensed under the [MIT License](LICENSE).  
Originally created by **Saad Kamal and Opensky contributors** ([saadkamal/opensky](https://github.com/saadkamal/opensky)); Windows-first MCP, OCR, performance, and Rust Stage C1/C2 extensions by **HJP-520**.
