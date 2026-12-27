# Governance

OpenDive (`HJP-520/opendive`) is an independent, MIT-licensed community fork of [saadkamal/opensky](https://github.com/saadkamal/opensky), maintaining the original MIT copyright notice in [LICENSE](LICENSE).

## Maintainership

- **Current maintainer:** `HJP-520`
- **Scope:** Windows-first desktop automation reliability, multi-client MCP session isolation, local WinRT OCR, persistent UIA helper enhancements, and the optional Rust Stage C1/C2 native execution plane.
- **Upstream relationship:** OpenDive is not endorsed by or affiliated with `saadkamal/opensky`. Upstream `saadkamal/opensky` continues evolving independently; OpenDive tracks selected fixes selectively while keeping its own fork roadmap.

## Decisions and Reviews

- Changes land via focused commits or pull requests reviewed against [AGENTS.md](AGENTS.md) and [SECURITY.md](SECURITY.md).
- Safety, approval fail-closed defaults, secret redaction, and reproducible tests take precedence over new features or performance shortcuts.
- Security vulnerabilities are handled privately through [GitHub Security Advisories](https://github.com/HJP-520/opendive/security/advisories/new).
- OpenDive currently distributes **source code only**; prebuilt binaries and release tags will only be published after dedicated release automation, reproducible checksums, and clear support boundaries are in place.
