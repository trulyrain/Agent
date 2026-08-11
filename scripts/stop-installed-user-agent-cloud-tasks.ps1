$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot "user-agent-cloud-bootstrap.ps1")

$expectedHostVersion = "0.4.12-ac10g12"
$expectedProtocolVersion = 9
$expectedSchemaVersion = 11
$hostPort = 3210
$webPort = 3100
$databaseDirectory = Join-Path $env:LOCALAPPDATA "Ari\agent-host"
$notificationRoot = Join-Path (Resolve-Path (Join-Path $PSScriptRoot "..")) ".ari-build\desktop-notifications"
$notificationStopFile = Join-Path $notificationRoot "independent-consumer.stop"

function Test-LoopbackListener {
    param([Parameter(Mandatory = $true)][int]$Port)
    return $null -ne (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
}

function Get-IndependentNotificationProcessCount {
    return @(
        Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
            Where-Object {
                $_.Name -eq "node.exe" -and
                $_.CommandLine -like "*assistant-notification-desktop-main.js*"
            }
    ).Count
}

foreach ($name in @("AgentCloud", "NotificationConsumer")) {
    if (-not (Get-ScheduledTask -TaskPath "\Ari\" -TaskName $name -ErrorAction SilentlyContinue)) {
        throw "The Ari user-bound tasks are not installed."
    }
}

$bootstrap = $null
try {
    if (Test-LoopbackListener -Port $hostPort) {
        $health = $null
        try {
            $health = Invoke-RestMethod -Uri "http://127.0.0.1:$hostPort/health" -TimeoutSec 3
        }
        catch { }
        if (
            $null -eq $health -or
            $health.status -ne "ok" -or
            $health.hostVersion -cne $expectedHostVersion -or
            [int]$health.protocolVersion -ne $expectedProtocolVersion -or
            [int]$health.schemaVersion -ne $expectedSchemaVersion
        ) {
            throw "The active Host cannot be authenticated as the exact Ari contract. No credential or stop request was sent."
        }
        $bootstrap = Import-AriUserAgentCloudBootstrap
        $accepted = $false
        for ($attempt = 0; $attempt -lt 30; $attempt += 1) {
            try {
                $response = Invoke-RestMethod `
                    -Method Post `
                    -Uri "http://127.0.0.1:$hostPort/internal/launcher/shutdown" `
                    -Headers @{ Authorization = "Bearer $($bootstrap.AgentHostToken)" } `
                    -TimeoutSec 2
                if ($response.schemaVersion -eq 1 -and $response.accepted -eq $true) {
                    $accepted = $true
                }
            }
            catch { }
            if (-not (Test-LoopbackListener -Port $hostPort)) { break }
            Start-Sleep -Milliseconds 500
        }
        if ((Test-LoopbackListener -Port $hostPort) -or -not $accepted) {
            throw "The exact Agent Host did not complete its bounded graceful drain."
        }
    }
}
finally {
    if ($null -ne $bootstrap) {
        $bootstrap.AgentHostToken = $null
        $bootstrap.DesktopStatusKey = $null
    }
}

New-Item -ItemType Directory -Path $notificationRoot -Force | Out-Null
[IO.File]::WriteAllText(
    $notificationStopFile,
    "stop",
    [Text.UTF8Encoding]::new($false)
)
$notificationStopped = $false
for ($attempt = 0; $attempt -lt 60; $attempt += 1) {
    $task = Get-ScheduledTask -TaskPath "\Ari\" -TaskName "NotificationConsumer"
    if ($task.State -ne "Running" -and (Get-IndependentNotificationProcessCount) -eq 0) {
        $notificationStopped = $true
        break
    }
    Start-Sleep -Milliseconds 500
}
if (-not $notificationStopped) {
    throw "The independent notification consumer did not complete its bounded graceful stop."
}

$agentTask = Get-ScheduledTask -TaskPath "\Ari\" -TaskName "AgentCloud"
if ($agentTask.State -eq "Running") {
    Stop-ScheduledTask -TaskPath "\Ari\" -TaskName "AgentCloud"
}
for ($attempt = 0; $attempt -lt 60; $attempt += 1) {
    if (-not (Test-LoopbackListener -Port $webPort)) { break }
    Start-Sleep -Milliseconds 500
}
if ((Test-LoopbackListener -Port $webPort) -or (Test-LoopbackListener -Port $hostPort)) {
    throw "An Ari loopback listener remained after the bounded graceful stop."
}

$writerMarkers = @(
    Get-ChildItem -LiteralPath $databaseDirectory -Force -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -like "ari-agent-host.db.online-writer.*.lock" }
)
if ($writerMarkers.Count -gt 0) {
    throw "The Agent Host stopped without releasing its writer marker. Automatic marker deletion is disabled."
}

[PSCustomObject]@{
    schemaVersion = 1
    stopped = $true
    agentCloudTask = [string](Get-ScheduledTask -TaskPath "\Ari\" -TaskName "AgentCloud").State
    notificationConsumerTask = [string](Get-ScheduledTask -TaskPath "\Ari\" -TaskName "NotificationConsumer").State
    hostListener = $false
    webListener = $false
    writerMarkerCount = 0
    secretsProjected = $false
} | ConvertTo-Json -Compress
