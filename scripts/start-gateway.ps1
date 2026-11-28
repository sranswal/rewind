param(
  [int]$Port = 18080,
  [int]$HttpPort = 18081,
  [string]$GatewayName = "rewind-local",
  [string]$Verbosity = "info"
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$envFile = Join-Path $repoRoot ".env"

if (Test-Path $envFile) {
  Get-Content $envFile | ForEach-Object {
    $line = $_.Trim()
    if (-not $line -or $line.StartsWith("#")) { return }
    $idx = $line.IndexOf("=")
    if ($idx -gt 0) {
      $key = $line.Substring(0, $idx).Trim()
      $val = $line.Substring($idx + 1).Trim().Trim('"').Trim("'")
      if ($key -eq "GC_PROJECT_KEY" -and $val) {
        $env:GC_PROJECT_KEY = $val
      }
    }
  }
}

if (-not $env:GC_PROJECT_KEY) {
  Write-Error "GC_PROJECT_KEY is not set. Add GC_PROJECT_KEY=... to .env or your environment."
  exit 1
}

$ggExe = $null
$cmd = Get-Command "gg.exe" -ErrorAction SilentlyContinue
if ($cmd) {
  $ggExe = $cmd.Source
} else {
  $localGg = Join-Path $env:LOCALAPPDATA "graftcode\bin\gg.exe"
  if (Test-Path $localGg) {
    $ggExe = $localGg
  }
}

if (-not $ggExe) {
  Write-Error "GraftCode Gateway (gg.exe) not found. Install from https://github.com/grft-dev/graftcode-gateway/releases"
  exit 1
}

$modulePath = Join-Path $repoRoot "packages\graftcode\package.json"
if (-not (Test-Path $modulePath)) {
  Write-Error "GraftCode receiver package.json not found at $modulePath. Run 'pnpm build' first."
  exit 1
}

Write-Host "Starting GraftCode Gateway ($ggExe)..."
Write-Host "Module:       $modulePath"
Write-Host "WebSocket:    ws://127.0.0.1:$Port"
Write-Host "Vision/HTTP:  http://127.0.0.1:$HttpPort"
Write-Host "Press Ctrl+C to stop."

& $ggExe `
  --runtime nodejs `
  --modules "$modulePath" `
  --port $Port `
  --httpPort $HttpPort `
  --gatewayName $GatewayName `
  --verbosity $Verbosity
