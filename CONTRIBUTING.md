# Contributing to OpenDive

OpenDive (`HJP-520/opendive`) is an MIT-licensed Windows-first fork of [saadkamal/opensky](https://github.com/saadkamal/opensky) (forked from `57b982d`). Thank you for reporting bugs, auditing safety boundaries, or proposing improvements.

- **Found a bug?** Open an issue on [HJP-520/opendive/issues](https://github.com/HJP-520/opendive/issues) with your OS, commit SHA, minimal reproduction steps using sample data, and expected vs actual behavior.
- **Found a security issue?** Use [private security reporting](SECURITY.md) — never post exploits, keys, or personal screenshots in public issues.
- **Upstream bugs?** If an issue also affects `saadkamal/opensky`, consider reporting it upstream as well.
- **AI coding assistants:** Have them read [AGENTS.md](AGENTS.md) first, and review every line yourself before submitting.

## Local Development

```sh
node scripts/check-lockfile.js
npm ci --ignore-scripts
npm run build:helper
npm run check
```

For the optional Rust Stage C1/C2 execution plane (`src-tauri/`):

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/build-tauri.ps1 -Test
pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/build-tauri.ps1
npm run bench:c2
```

For unpacked Windows packaging (without publishing or signing):

```sh
npx electron-builder --win --dir --x64 --publish never
```

## Pull Request Checklist

- Keep changes focused and include a regression test that fails before the fix and passes after.
- Format JS/JSON changes with Prettier and keep `node scripts/check-lockfile.js && npm run check` green.
- Keep `windows-rust-c2` unit tests and release smoke green when touching `src-tauri/`.
- Never commit API keys, personal screenshots, `dist/`, `src-tauri/target/`, or unreviewed binary artifacts.
- Document any new dependency, permission, stored file, or network destination, and note untested platforms (e.g., macOS/Linux).
- For benchmark claims, separate live local measurements from synthetic offline fixtures and note caching/RSS timing boundaries.
