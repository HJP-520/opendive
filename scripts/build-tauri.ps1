param(
  [switch]$Test,
  [switch]$DebugBuild
)

$ErrorActionPreference = "Stop"

$env:RUSTUP_HOME = "D:\rust\rustup"
$env:CARGO_HOME = "D:\rust\cargo"
$env:PATH = "D:\rust\w64devkit\bin;D:\rust\cargo\bin;$env:PATH"

Push-Location (Join-Path $PSScriptRoot "..\src-tauri")
try {
  if ($Test) {
    cargo test --target x86_64-pc-windows-gnu
  } elseif ($DebugBuild) {
    cargo build --target x86_64-pc-windows-gnu
  } else {
    cargo build --release --target x86_64-pc-windows-gnu
  }
  if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
  }
} finally {
  Pop-Location
}
