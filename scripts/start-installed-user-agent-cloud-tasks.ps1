$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$expectedHostVersion = "0.4.12-ac10g12"
$expectedProtocolVersion = 9
$expectedSchemaVersion = 11
$databaseDirectory = Join-Path $env:LOCALAPPDATA "Ari\agent-host"
$hostListener = Get-NetTCPConnection -State Listen -LocalPort 3210 -ErrorAction SilentlyContinue
$webListener = Get-NetTCPConnection -State Listen -LocalPort 3100 -ErrorAction SilentlyContinue
$activeHealth = $null
if ($hostListener) {
    try {
        $activeHealth = Invoke-RestMethod -Uri "http://127.0.0.1:3210/health" -TimeoutSec 2
    }
    catch { }
}
if (
    $hostListener -and
    $webListener -and
    $null -ne $activeHealth -and
    $activeHealth.status -eq "ok" -and
    $activeHealth.hostVersion -ceq $expectedHostVersion -and
    [int]$activeHealth.protocolVersion -eq $expectedProtocolVersion -and
    [int]$activeHealth.schemaVersion -eq $expectedSchemaVersion
) {
    [PSCustomObject]@{
        schemaVersion = 1
        activated = $true
        alreadyActive = $true
        hostVersion = $activeHealth.hostVersion
        protocolVersion = $activeHealth.protocolVersion
        databaseSchemaVersion = $activeHealth.schemaVersion
        secretsProjected = $false
    } | ConvertTo-Json -Compress
    exit 0
}
if ($hostListener) {
    if ($null -ne $activeHealth) {
        throw "An incompatible Ari Agent Host is active. Stop the existing Ari process, then run 'npm run preflight:agent-cloud:user-cutover'."
    }
    throw "Port 3210 is occupied by an unverified process. Stop it explicitly, then run 'npm run preflight:agent-cloud:user-cutover'."
}
if ($webListener) {
    throw "An Ari Web process is still active on port 3100. Stop it explicitly, then run 'npm run preflight:agent-cloud:user-cutover'."
}
$writerMarkers = @(
    Get-ChildItem -LiteralPath $databaseDirectory -Force -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -like "ari-agent-host.db.online-writer.*.lock" }
)
if ($writerMarkers.Count -gt 0) {
    throw "A stopped Agent Host writer marker is present. Run 'npm run recover:agent-host-writer', then rerun 'npm run preflight:agent-cloud:user-cutover'."
}
foreach ($name in @("AgentCloud", "NotificationConsumer")) {
    if (-not (Get-ScheduledTask -TaskPath "\Ari\" -TaskName $name -ErrorAction SilentlyContinue)) {
        throw "The Ari user-bound tasks are not installed."
    }
}
Start-ScheduledTask -TaskPath "\Ari\" -TaskName "AgentCloud"
Start-ScheduledTask -TaskPath "\Ari\" -TaskName "NotificationConsumer"

$health = $null
for ($attempt = 0; $attempt -lt 120; $attempt += 1) {
    try {
        $health = Invoke-RestMethod -Uri "http://127.0.0.1:3210/health" -TimeoutSec 2
        if (
            $health.status -eq "ok" -and
            $health.hostVersion -ceq $expectedHostVersion -and
            [int]$health.protocolVersion -eq $expectedProtocolVersion -and
            [int]$health.schemaVersion -eq $expectedSchemaVersion
        ) { break }
    }
    catch { }
    Start-Sleep -Milliseconds 500
}
if (
    $null -eq $health -or
    $health.status -ne "ok" -or
    $health.hostVersion -cne $expectedHostVersion -or
    [int]$health.protocolVersion -ne $expectedProtocolVersion -or
    [int]$health.schemaVersion -ne $expectedSchemaVersion
) {
    Stop-ScheduledTask -TaskPath "\Ari\" -TaskName "NotificationConsumer" -ErrorAction SilentlyContinue
    Stop-ScheduledTask -TaskPath "\Ari\" -TaskName "AgentCloud" -ErrorAction SilentlyContinue
    throw "The installed Agent Cloud did not reach the exact Host contract. Both tasks were stopped."
}
$webHealth = $null
for ($attempt = 0; $attempt -lt 240; $attempt += 1) {
    try {
        $webHealth = Invoke-RestMethod -Uri "http://127.0.0.1:3100/api/health" -TimeoutSec 2
        if (
            $webHealth.status -in @("ok", "degraded") -and
            $webHealth.storage -eq "ready"
        ) { break }
    }
    catch { }
    Start-Sleep -Milliseconds 500
}
if (
    $null -eq $webHealth -or
    $webHealth.status -notin @("ok", "degraded") -or
    $webHealth.storage -ne "ready"
) {
    Stop-ScheduledTask -TaskPath "\Ari\" -TaskName "NotificationConsumer" -ErrorAction SilentlyContinue
    Stop-ScheduledTask -TaskPath "\Ari\" -TaskName "AgentCloud" -ErrorAction SilentlyContinue
    throw "The installed Ari Web Gateway did not become ready. Both tasks were stopped. Check the private Web error log."
}
[PSCustomObject]@{
    schemaVersion = 1
    activated = $true
    hostVersion = $health.hostVersion
    protocolVersion = $health.protocolVersion
    databaseSchemaVersion = $health.schemaVersion
    webStatus = $webHealth.status
    webStorage = $webHealth.storage
    agentCloudTask = "Running"
    notificationConsumerTask = "Running"
    secretsProjected = $false
} | ConvertTo-Json -Compress
