[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$projectRoot = Split-Path -Parent $PSScriptRoot
Push-Location $projectRoot
try {
    $env:ARI_REAL_CODEX_SETTLEMENT_CANARY = "1"
    npm run build:agent-host
    if ($LASTEXITCODE -ne 0) {
        throw "Agent Host build failed before the real settlement canary."
    }
    npx vitest run src/server/agent-host/real-codex-settlement.canary.test.ts
    if ($LASTEXITCODE -ne 0) {
        throw "The real Host-owned Codex Store settlement canary failed."
    }
} finally {
    Remove-Item Env:ARI_REAL_CODEX_SETTLEMENT_CANARY -ErrorAction SilentlyContinue
    Pop-Location
}
