# OpenDive Roadmap

Priorities are ordered by desktop safety and verifiable reliability first, then performance and packaging maturity.

## Current Focus (Hardening & Verification)

- **Approval & execution integrity:** Keep `cost_native.rs` dynamic across `focus_window`, enforce explicit safe key-chord allowlists, probe raw coordinate clicks via UIA, recheck UIPI per step, keep fail-closed post-action verification (`None` -> `unverified`), and protect held keys with RAII guards.
- **Multi-client isolation & DoS bounds:** Session-scoped `/stop` across Electron and Rust, bounded HTTP headers/connections, bounded stdio JSON-RPC line reading, bounded helper image/line sizes, and expanded JS/Rust secret redaction.
- **CI & honest benchmarking:** Run `cargo build --release` + `--mcp` initialize smoke and `bench-c2.js --offline-only` in CI; separate native local measurements (with startup & post-vision RSS and static DXGI caveats) from synthetic offline fixtures.

## Next

- **Dependency maintenance:** Review and merge queued Dependabot updates after CI passes (`npm run audit:deps`, lockfile checks, and smoke checks).
- **Upstream parity review:** Continue selectively evaluating bug fixes and reliability improvements from `saadkamal/opensky`.
- **Reproducible benchmark archive:** Track real-desktop multi-step task benchmarks (distinct from synthetic fixtures) with saved raw JSON reports.
- **Pre-release readiness:** Publish the first tagged GitHub pre-release with `SHA256SUMS.txt` only once CI builds, packaging checks, and external review criteria are complete.

## Security Reporting

Report suspected vulnerabilities privately via [SECURITY.md](SECURITY.md).
