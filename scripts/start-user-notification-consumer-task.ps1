$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot "user-agent-cloud-bootstrap.ps1")

$bootstrap = Import-AriUserAgentCloudBootstrap
$repositoryRoot = $bootstrap.RepositoryRoot
$runtime = Join-Path $repositoryRoot ".ari-build\agent-host\schedules\assistant-notification-desktop-main.js"
$notificationRoot = Join-Path $repositoryRoot ".ari-build\desktop-notifications"
$statusFile = Join-Path $notificationRoot "consumer-status.json"
$stopFile = Join-Path $notificationRoot "independent-consumer.stop"
try {
    New-Item -ItemType Directory -Path $notificationRoot -Force | Out-Null
    Remove-Item -LiteralPath $stopFile -Force -ErrorAction SilentlyContinue
    for ($attempt = 0; $attempt -lt 240; $attempt += 1) {
        if (Test-Path -LiteralPath $runtime -PathType Leaf) { break }
        Start-Sleep -Milliseconds 500
    }
    if (-not (Test-Path -LiteralPath $runtime -PathType Leaf)) {
        throw "The compiled desktop notification consumer is unavailable."
    }
    $env:ARI_AGENT_HOST_URL = "http://127.0.0.1:3210"
    $env:ARI_AGENT_HOST_TOKEN = $bootstrap.AgentHostToken
    $env:ARI_DESKTOP_NOTIFICATION_STATUS_FILE = $statusFile
    $env:ARI_DESKTOP_NOTIFICATION_STOP_FILE = $stopFile
    $env:ARI_DESKTOP_NOTIFICATION_STATUS_KEY = $bootstrap.DesktopStatusKey
    $env:ARI_DESKTOP_NOTIFICATION_ADAPTER_SCRIPT = Join-Path $PSScriptRoot "show-windows-desktop-notification.ps1"
    $env:ARI_DESKTOP_NOTIFICATION_INDEPENDENT = "1"
    Push-Location $repositoryRoot
    try {
        & node $runtime
        if ($LASTEXITCODE -ne 0) {
            throw "The independent desktop notification consumer exited unexpectedly."
        }
    }
    finally {
        Pop-Location
    }
}
finally {
    foreach ($name in @(
        "ARI_AGENT_HOST_URL",
        "ARI_AGENT_HOST_TOKEN",
        "ARI_DESKTOP_NOTIFICATION_STATUS_FILE",
        "ARI_DESKTOP_NOTIFICATION_STOP_FILE",
        "ARI_DESKTOP_NOTIFICATION_STATUS_KEY",
        "ARI_DESKTOP_NOTIFICATION_ADAPTER_SCRIPT",
        "ARI_DESKTOP_NOTIFICATION_INDEPENDENT"
    )) {
        [Environment]::SetEnvironmentVariable($name, $null, [EnvironmentVariableTarget]::Process)
    }
    $bootstrap.AgentHostToken = $null
    $bootstrap.DesktopStatusKey = $null
}
