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

## Key Upgrades over Upstream

| Area | OpenDive Enhancement |
| --- | --- |
| **MCP Server (10 tools)** | Full stdio MCP server (`bin/opensky-mcp.js`) with `X-Opensky-Session` multi-client isolation (`frameRing` & `controlLeases` per session, LRU cap 16, cross-session invalidation on mutation), `dryRun`, `sourceFrameId` freshness checks, epoch-fenced `waitFor` (`POST /wait_for`, including state-aware `waitFor.controlQuery`), post-action UIA controls on `opensky_act` (`includeControls`, `compactControls`, `diffControls`, `controlQuery`), Set-of-Mark (`annotate=true`) with clean guard baseline, compact UIA digest (`63.8%` byte reduction), semantic `diffControls`, skeleton/subtree drill-down, and `controlId` leases. |
| **Native Windows Helper** | Persistent `OpenskyHelper.exe` (.NET Framework 4.x `csc.exe`) with cached `CacheRequest` & `RuntimeId`, UWP `CoreWindow` penetration, headless `Invoke` / `Toggle` / `Select` / `ExpandCollapse` / `ValuePattern.SetValue`, and `LargeObjectHeapCompactionMode.CompactOnce` working-set trimming. |
| **Local WinRT OCR** | Zero-cost on-device OCR supporting `image=false&ocr=true` with ROI `region`, 2×2 overlapping tiled fallback, 2× upscale fallback for small text, CJK inter-character spacing normalization, and API token/Bearer secret redaction (plus pure-Rust 4 MB MTA WinRT OCR worker in Stage C2). |
| **Agent Reliability & Memory** | Loop detector (1/2/3-step cycles + 3× visual stagnation), System-2 structured recovery advisor (8 deterministic strategies + IME paste hint), shared Electron/Rust OS-Copilot parameterized playbook library (`playbooks.json`, `/playbooks`), UFO² bilingual app-specific shortcuts (`/shortcuts`), session scratchpad, and long-horizon trajectory compressor (`90.5%` compaction on 30-step sample with secret/URL redaction). |
| **Performance & Reliability** | In-process GDI `HALFTONE` capture, vectorized `Uint32Array` diff with caret-only filtering, Raw Input preemption resilience, PID-reuse-safe UIPI checks, IME/modal guards, fractional-DPI rounding tolerance, and smoother floating-bar hover/shrink transitions. |
| **Rust Stage C1/C2 (`src-tauri/`)** | Optional Tauri v2 + Direct2D pill shell with embedded daemon toggle, multi-monitor sheet positioning, standalone Stop/Tasks fallback, and pure-Rust execution plane (`--daemon`, `--mcp`, `--benchmark-c2`): `3.57 MB` release binary, `20.5 MB` working set, `DXGI` Desktop Duplication (`3.9 ms` warm capture, automatic `GDI` fallback, `OPENSKY_CAPTURE=gdi` override), pure-Rust WinRT OCR with CJK spacing & secret redaction, `1.4 ms` Set-of-Mark annotator, `focus_window`, exact-lease headless UIA + ACT-6 clipboard sequence guard + RAII drag release, `dHash` + 6×6 tile drift gate, shared `playbooks_native.rs`, local fail-closed `cost_native.rs` safety classifier, and standalone stdio `--mcp` server (**9 tools**, including `opensky_shortcuts` & `opensky_playbooks`, zero Node.js required). |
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

Latest measured Windows x64 `npm run bench:c2` snapshot (median of 3 runs, `x86_64-pc-windows-gnu`, release LTO, `OPENSKY_CAPTURE=auto`):

| Metric | Value |
| --- | --- |
| Binary size (`opensky-native.exe`) | `3.57 MB` |
| Working Set RSS | `20.5 MB` |
| Capture backend | `DXGI` (`dxgiFallbackReason: null`) |
| Window enumeration (`14` windows) | `0.9 ms` |
| UIA controls (`3` controls) | `31.3 ms` |
| `1440×960` cold / warm capture | `131.3 ms` / `3.9 ms` |
| `540×288` 1:1 physical ROI crop | `5.8 ms` |
| Set-of-Mark bitmap annotator | `1.4 ms` |
| JPEG encode | `12.6 ms` |
| `1440×960` `u32` same-frame diff | `3.5 ms` |
| WinRT OCR (4 MB MTA worker) | `ok` (`8` lines, `100.7 ms`) |
| Compact UIA (`60` controls) | `63.8%` saved (`2463/6805 B`) |
| Trajectory compressor (`30` steps) | `90.5%` saved (`418/4406 B`, `secretLeaked=false`) |
| UFO² shortcuts (`5` families) | `8/8` exact, `0` false positives |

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
- **Localhost only & fail-closed daemon:** Both the Electron MCP bridge and the experimental Rust `--daemon` bind strictly to `127.0.0.1:0` with CSPRNG Bearer authentication, `Host`/`Origin` checks, and `X-Opensky-Session` isolation. The standalone `--daemon` has no interactive consent popup and fails closed (`403 approval_required`) on any non-`dryRun` step with `effect != "none"`.
- **Unsigned community binaries:** OpenDive releases are **not** signed with a commercial EV certificate (Windows SmartScreen / Defender may warn on `SendInput` / Raw Input hooks). Always verify SHA-256 checksums or build directly from source.
- **Report vulnerabilities privately:** [GitHub Security Advisories](https://github.com/HJP-520/opendive/security/advisories/new).

---

## 中文简介

**OpenDive** 是基于 [saadkamal/opensky](https://github.com/saadkamal/opensky) 的 MIT 开源增强分支，面向 Windows 10/11 桌面环境深度优化：

- **多客户端 MCP 与智能体可靠性**：保留 `opensky_*` 工具名兼容现有客户端，新增 `X-Opensky-Session` 会话隔离、Set-of-Mark 数字标注（`annotate=true`）、Epoch 围栏 `waitFor`（含状态感知 `waitFor.controlQuery`）、`opensky_act` 动作后直返控件树（`includeControls`/`compactControls`/`diffControls`/`controlQuery`）、紧凑控件摘要（节省 `63.8%` 字节）、循环检测、System-2 恢复建议、Electron/Rust 共享 OS-Copilot Playbook 技能库（`playbooks.json`）、UFO² 双语应用快捷键与长程轨迹压缩（30 步样本压缩 `90.5%` 并脱敏密钥/URL）。
- **常驻原生 helper 与 ROI OCR**：`OpenskyHelper.exe` 集成 UWP `CoreWindow` 穿透、无头 UIA 操作、`LOH` 内存压缩，以及带 2×2 分块、2× 上采样、中文字符间距规整与密钥脱敏的本地 WinRT OCR。
- **Rust Stage C1/C2 原生执行面（可选）**：位于 `src-tauri/`，`3.57 MB` 发布体积、`20.5 MB` 常驻内存，提供 DXGI 桌面复制（`3.9 ms` 热采集，自动 GDI 回退与 `OPENSKY_CAPTURE=gdi` 切换）、纯 Rust 4 MB MTA WinRT OCR、`1.4 ms` SoM 标注、`focus_window`、精确租约无头 UIA、ACT-6 剪贴板序列保护与 RAII 拖拽释放、本地安全分类器 `cost_native.rs`、Stage C1 多屏定位与独立 Stop/Tasks 回退，以及零 Node.js 依赖的原生 **9 工具** `--mcp` Stdio 服务；运行 `npm run bench:c2` 可复现基准测试。
- **安全与构建**：默认不内置任何密钥、不开启官方自动覆盖更新；源码构建见上方 [Build from Source](#build-from-source)，安全模型与未签名提示见 [SECURITY.md](SECURITY.md)。

---

## License & Upstream Credits

Licensed under the [MIT License](LICENSE).  
Originally created by **Saad Kamal and Opensky contributors** ([saadkamal/opensky](https://github.com/saadkamal/opensky)); Windows-first MCP, OCR, performance, and Rust Stage C1/C2 extensions by **HJP-520**.
