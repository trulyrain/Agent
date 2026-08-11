[CmdletBinding()]
param([switch]$StartNow)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
Add-Type -AssemblyName System.Security

$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    throw "The local application data directory is unavailable."
}
$serviceRoot = Join-Path $env:LOCALAPPDATA "Ari\agent-cloud-service"
$bootstrapPath = Join-Path $serviceRoot "bootstrap.json"
New-Item -ItemType Directory -Path $serviceRoot -Force | Out-Null

$currentIdentity = [Security.Principal.WindowsIdentity]::GetCurrent()
$currentSid = $currentIdentity.User
$administratorsSid = [Security.Principal.SecurityIdentifier]::new("S-1-5-32-544")
$systemSid = [Security.Principal.SecurityIdentifier]::new("S-1-5-18")
$directoryGrants = @(
    "*$($currentSid.Value):(OI)(CI)F",
    "*$($administratorsSid.Value):(OI)(CI)F",
    "*$($systemSid.Value):(OI)(CI)F"
)
& icacls.exe $serviceRoot /inheritance:r /grant:r $directoryGrants | Out-Null
if ($LASTEXITCODE -ne 0) { throw "The Ari service bootstrap directory ACL could not be hardened." }

$tokenBytes = New-Object byte[] 48
$statusBytes = New-Object byte[] 32
$generator = [Security.Cryptography.RandomNumberGenerator]::Create()
$entropy = [Text.Encoding]::UTF8.GetBytes("Ari.UserAgentCloud.v1")
$tokenPlain = $null
$statusPlain = $null
$tokenProtected = $null
$statusProtected = $null
$tokenText = $null
$statusText = $null
try {
    $generator.GetBytes($tokenBytes)
    $generator.GetBytes($statusBytes)
    $tokenText = [Convert]::ToBase64String($tokenBytes)
    $statusText = [Convert]::ToBase64String($statusBytes)
    $tokenPlain = [Text.Encoding]::UTF8.GetBytes($tokenText)
    $statusPlain = [Text.Encoding]::UTF8.GetBytes($statusText)
    try {
        $tokenProtected = [System.Security.Cryptography.ProtectedData]::Protect(
            $tokenPlain,
            $entropy,
            [System.Security.Cryptography.DataProtectionScope]::CurrentUser
        )
        $statusProtected = [System.Security.Cryptography.ProtectedData]::Protect(
            $statusPlain,
            $entropy,
            [System.Security.Cryptography.DataProtectionScope]::CurrentUser
        )
        $document = [PSCustomObject]@{
            schemaVersion = 1
            repositoryRoot = $repositoryRoot
            agentHostTokenProtected = [Convert]::ToBase64String($tokenProtected)
            desktopStatusKeyProtected = [Convert]::ToBase64String($statusProtected)
        }
        [IO.File]::WriteAllText(
            $bootstrapPath,
            ($document | ConvertTo-Json -Compress),
            [Text.UTF8Encoding]::new($false)
        )
    }
    finally {
        [Array]::Clear($tokenPlain, 0, $tokenPlain.Length)
        [Array]::Clear($statusPlain, 0, $statusPlain.Length)
        if ($null -ne $tokenProtected) { [Array]::Clear($tokenProtected, 0, $tokenProtected.Length) }
        if ($null -ne $statusProtected) { [Array]::Clear($statusProtected, 0, $statusProtected.Length) }
        $tokenText = $null
        $statusText = $null
    }
}
finally {
    $generator.Dispose()
    [Array]::Clear($tokenBytes, 0, $tokenBytes.Length)
    [Array]::Clear($statusBytes, 0, $statusBytes.Length)
    [Array]::Clear($entropy, 0, $entropy.Length)
}
$fileGrants = @(
    "*$($currentSid.Value):F",
    "*$($administratorsSid.Value):F",
    "*$($systemSid.Value):F"
)
& icacls.exe $bootstrapPath /inheritance:r /grant:r $fileGrants | Out-Null
if ($LASTEXITCODE -ne 0) { throw "The Ari service bootstrap file ACL could not be hardened." }

& npm.cmd run build:agent-host
if ($LASTEXITCODE -ne 0) { throw "The Agent Host build failed." }
& npm.cmd run build
if ($LASTEXITCODE -ne 0) { throw "The Ari production Web build failed." }

$powerShell = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
$agentScript = Join-Path $PSScriptRoot "start-user-agent-cloud-task.ps1"
$notificationScript = Join-Path $PSScriptRoot "start-user-notification-consumer-task.ps1"
$principal = New-ScheduledTaskPrincipal `
    -UserId $currentIdentity.Name `
    -LogonType Interactive `
    -RunLevel Limited
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentIdentity.Name
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1)
foreach ($task in @(
    @("AgentCloud", $agentScript),
    @("NotificationConsumer", $notificationScript)
)) {
    $action = New-ScheduledTaskAction `
        -Execute $powerShell `
        -Argument "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$($task[1])`"" `
        -WorkingDirectory $repositoryRoot
    Register-ScheduledTask `
        -TaskPath "\Ari\" `
        -TaskName $task[0] `
        -Action $action `
        -Trigger $trigger `
        -Principal $principal `
        -Settings $settings `
        -Force | Out-Null
}

if ($StartNow) {
    Start-ScheduledTask -TaskPath "\Ari\" -TaskName "AgentCloud"
    Start-ScheduledTask -TaskPath "\Ari\" -TaskName "NotificationConsumer"
}
[PSCustomObject]@{
    schemaVersion = 1
    taskPath = "\Ari\"
    tasks = @("AgentCloud", "NotificationConsumer")
    logonType = "Interactive"
    dpapiScope = "CurrentUser"
    aclProtected = $true
    started = [bool]$StartNow
    secretsProjected = $false
    productionReady = $false
} | ConvertTo-Json -Compress
