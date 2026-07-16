[CmdletBinding()]
param(
    [ValidateRange(1, 65535)]
    [int]$Port = 3100,

    [ValidateRange(1, 65535)]
    [int]$AgentHostPort = 3210,

    [string]$AgentHostDb = ""
)

$ErrorActionPreference = "Stop"
$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$hostOutput = Join-Path $repositoryRoot ".tmp-agent-host.out.log"
$hostError = Join-Path $repositoryRoot ".tmp-agent-host.err.log"
$hostProcess = $null

if ([string]::IsNullOrWhiteSpace($AgentHostDb)) {
    $AgentHostDb = Join-Path $env:LOCALAPPDATA "Ari\agent-host\ari-agent-host.db"
}
$AgentHostDb = [System.IO.Path]::GetFullPath($AgentHostDb)

$tokenBytes = New-Object byte[] 48
$tokenGenerator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
try {
    $tokenGenerator.GetBytes($tokenBytes)
}
finally {
    $tokenGenerator.Dispose()
}
$sessionToken = [Convert]::ToBase64String($tokenBytes)

Push-Location $repositoryRoot
try {
    $env:ARI_AGENT_HOST_TOKEN = $sessionToken
    $env:ARI_AGENT_HOST_URL = "http://127.0.0.1:$AgentHostPort"
    $env:ARI_AGENT_HOST_PORT = [string]$AgentHostPort
    $env:ARI_AGENT_HOST_DB = $AgentHostDb

    & npm.cmd run build:agent-host
    if ($LASTEXITCODE -ne 0) {
        throw "Agent Host build failed with exit code $LASTEXITCODE."
    }

    Remove-Item -LiteralPath $hostOutput -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $hostError -Force -ErrorAction SilentlyContinue
    $hostProcess = Start-Process `
        -FilePath "node" `
        -ArgumentList @(".ari-build/agent-host/main.js") `
        -WorkingDirectory $repositoryRoot `
        -WindowStyle Hidden `
        -RedirectStandardOutput $hostOutput `
        -RedirectStandardError $hostError `
        -PassThru

    $health = $null
    for ($attempt = 0; $attempt -lt 40; $attempt += 1) {
        if ($hostProcess.HasExited) {
            throw "Agent Host exited before becoming ready. Check $hostError."
        }
        try {
            $health = Invoke-RestMethod `
                -Method Get `
                -Uri "http://127.0.0.1:$AgentHostPort/health" `
                -TimeoutSec 2
            break
        }
        catch {
            Start-Sleep -Milliseconds 250
        }
    }
    if ($null -eq $health -or $health.status -ne "ok") {
        throw "Agent Host did not become ready. Check $hostError."
    }

    Write-Host "Ari Agent Host is ready on 127.0.0.1:$AgentHostPort (PID $($hostProcess.Id))."
    Write-Host "Starting Ari Web Gateway on http://127.0.0.1:$Port"
    & npm.cmd run dev -- --hostname 127.0.0.1 --port $Port
    if ($LASTEXITCODE -ne 0) {
        throw "Ari Web Gateway exited with code $LASTEXITCODE."
    }
}
finally {
    if ($null -ne $hostProcess -and -not $hostProcess.HasExited) {
        Stop-Process -Id $hostProcess.Id -Force -ErrorAction SilentlyContinue
        $hostProcess.WaitForExit()
    }
    Remove-Item Env:ARI_AGENT_HOST_TOKEN -ErrorAction SilentlyContinue
    Remove-Item Env:ARI_AGENT_HOST_URL -ErrorAction SilentlyContinue
    Remove-Item Env:ARI_AGENT_HOST_PORT -ErrorAction SilentlyContinue
    Remove-Item Env:ARI_AGENT_HOST_DB -ErrorAction SilentlyContinue
    Pop-Location
}
