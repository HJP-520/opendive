param(
  [switch]$Test,
  [switch]$DebugBuild,
  [string]$Target = "",
  [string]$RustupHome = "",
  [string]$CargoHome = "",
  [string]$ExtraPath = ""
)

$ErrorActionPreference = "Stop"

if ($RustupHome) {
  $env:RUSTUP_HOME = $RustupHome
}
if ($CargoHome) {
  $env:CARGO_HOME = $CargoHome
  $cargoBin = Join-Path $CargoHome "bin"
  if (Test-Path $cargoBin) {
    $env:PATH = "$cargoBin;$env:PATH"
  }
}
if ($ExtraPath) {
  $env:PATH = "$ExtraPath;$env:PATH"
}

if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
  throw "Rust toolchain (cargo) not found on PATH. Install Rust via https://rustup.rs or pass -CargoHome / -RustupHome (and optional -ExtraPath for MinGW/w64devkit)."
}

$targetArgs = @()
if ($Target) {
  $targetArgs = @("--target", $Target)
}

Push-Location (Join-Path $PSScriptRoot "..\src-tauri")
try {
  if ($Test) {
    & cargo test @targetArgs
  } elseif ($DebugBuild) {
    & cargo build @targetArgs
  } else {
    & cargo build --release @targetArgs
  }
  if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
  }
} finally {
  Pop-Location
}
