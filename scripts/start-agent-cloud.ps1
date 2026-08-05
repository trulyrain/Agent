[CmdletBinding()]
param(
    [ValidateRange(1, 65535)]
    [int]$Port = 3100,

    [ValidateRange(1, 65535)]
    [int]$AgentHostPort = 3210,

    [string]$AriDataDir = "",

    [string]$AgentHostDb = "",

    [switch]$EnableCodexRuntime,

    [switch]$EnableTerminalRuntime,

    [switch]$EnableGitRuntime,

    [switch]$EnableForgeRuntime,

    [switch]$EnableForgeGitPush,

    [switch]$EnableManagedMcpStdio,

    [string]$ManagedMcpCatalogPath = "",

    [string]$ManagedMcpCatalogSha256 = "",

    [string]$RemoteHostname = ""
)

$ErrorActionPreference = "Stop"
$expectedHostVersion = "0.4.7-ac10f-s7"
$expectedProtocolVersion = 6
$expectedSchemaVersion = 10
$launcherShutdownPath = "/internal/launcher/shutdown"
$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$hostOutput = Join-Path $repositoryRoot ".tmp-agent-host.out.log"
$hostError = Join-Path $repositoryRoot ".tmp-agent-host.err.log"
$hostProcess = $null
$workGuardProcess = $null
$workGuardStopFile = $null
$primaryFailure = $null
$cleanupFailures = [System.Collections.Generic.List[string]]::new()

function Resolve-LaunchPath {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Value,

        [Parameter(Mandatory = $true)]
        [string]$BasePath
    )

    try {
        $candidate = $Value
        if (-not [System.IO.Path]::IsPathRooted($candidate)) {
            $candidate = Join-Path $BasePath $candidate
        }
        return [System.IO.Path]::GetFullPath($candidate)
    }
    catch {
        throw "Ari launch storage configuration contains an invalid path."
    }
}

function Assert-RuntimeBrokerWorkspaceAcl {
    param(
        [Parameter(Mandatory = $true)]
        [string]$WorkspaceRoot
    )

    if (-not (Test-Path -LiteralPath $WorkspaceRoot -PathType Container)) {
        throw "The Runtime Broker workspace boundary is not installed. Run scripts\install-windows-runtime-broker-workspace-acl.ps1 from an elevated PowerShell."
    }
    try {
        $serviceSid = [Security.Principal.NTAccount]::new(
            "NT SERVICE\AriRuntimeBroker"
        ).Translate([Security.Principal.SecurityIdentifier])
        $acl = Get-Acl -LiteralPath $WorkspaceRoot
        $verified = @(
            $acl.Access | Where-Object {
                $_.AccessControlType -eq
                    [Security.AccessControl.AccessControlType]::Allow -and
                $_.IdentityReference.Translate(
                    [Security.Principal.SecurityIdentifier]
                ).Value -eq $serviceSid.Value -and
                ($_.FileSystemRights -band
                    [Security.AccessControl.FileSystemRights]::ReadAndExecute) -eq
                    [Security.AccessControl.FileSystemRights]::ReadAndExecute -and
                ($_.InheritanceFlags -band
                    [Security.AccessControl.InheritanceFlags]::ContainerInherit) -ne
                    [Security.AccessControl.InheritanceFlags]::None -and
                ($_.InheritanceFlags -band
                    [Security.AccessControl.InheritanceFlags]::ObjectInherit) -ne
                    [Security.AccessControl.InheritanceFlags]::None
            }
        ).Count -gt 0
    }
    catch {
        $verified = $false
    }
    if (-not $verified) {
        throw "The Runtime Broker workspace boundary is not installed. Run scripts\install-windows-runtime-broker-workspace-acl.ps1 from an elevated PowerShell."
    }
}

function Assert-NonReparseDatabasePath {
    param(
        [Parameter(Mandatory = $true)]
        [string]$DatabasePath
    )

    try {
        $root = [System.IO.Path]::GetPathRoot($DatabasePath)
        if (
            [string]::IsNullOrWhiteSpace($root) -or
            $root.StartsWith("\\", [System.StringComparison]::Ordinal)
        ) {
            throw "unverifiable-root"
        }

        # The Host lock layer canonicalizes the first existing parent. Reject
        # every existing lexical component that is a symlink/junction so the
        # launcher's later marker check observes that same physical directory.
        $current = $DatabasePath
        while (-not [string]::IsNullOrWhiteSpace($current)) {
            try {
                $attributes = [System.IO.File]::GetAttributes($current)
                if (
                    ($attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq
                    [System.IO.FileAttributes]::ReparsePoint
                ) {
                    throw "reparse-point"
                }
            }
            catch [System.IO.FileNotFoundException] {
                # A not-yet-created database or directory is checked again at
                # its first existing lexical parent below.
            }
            catch [System.IO.DirectoryNotFoundException] {
                # Continue walking toward the first existing parent.
            }
            $parent = [System.IO.Path]::GetDirectoryName($current)
            if (
                [string]::IsNullOrWhiteSpace($parent) -or
                $parent -eq $current
            ) {
                break
            }
            $current = $parent
        }
    }
    catch {
        throw "The Agent Host database path could not be verified as a non-reparse local path."
    }
}

function Assert-LoopbackPortFree {
    param(
        [Parameter(Mandatory = $true)]
        [int]$CandidatePort,

        [Parameter(Mandatory = $true)]
        [string]$Label
    )

    $listener = $null
    try {
        $listener = [System.Net.Sockets.TcpListener]::new(
            [System.Net.IPAddress]::Loopback,
            $CandidatePort
        )
        $listener.Server.ExclusiveAddressUse = $true
        $listener.Start()
    }
    catch {
        throw "The $Label loopback port $CandidatePort is unavailable."
    }
    finally {
        if ($null -ne $listener) {
            $listener.Stop()
        }
    }
}

function Request-AgentHostGracefulShutdown {
    param(
        [Parameter(Mandatory = $true)]
        [System.Diagnostics.Process]$Process,

        [Parameter(Mandatory = $true)]
        [int]$HostPort,

        [Parameter(Mandatory = $true)]
        [string]$Token
    )

    for ($attempt = 0; $attempt -lt 30; $attempt += 1) {
        $Process.Refresh()
        if ($Process.HasExited) {
            $Process.WaitForExit()
            return $true
        }
        try {
            $response = Invoke-RestMethod `
                -Method Post `
                -Uri "http://127.0.0.1:$HostPort$launcherShutdownPath" `
                -Headers @{ Authorization = "Bearer $Token" } `
                -TimeoutSec 2
            if ($response.schemaVersion -ne 1 -or $response.accepted -ne $true) {
                throw "The Agent Host rejected the launcher shutdown contract."
            }
        }
        catch {
            # The Host may close between the request and response. Process exit
            # below is the authoritative success signal; otherwise retry the
            # same authenticated endpoint without forcing termination.
        }
        if ($Process.WaitForExit(500)) {
            return $true
        }
    }
    return $false
}

function Test-AgentHostWriterMarkerReleased {
    param(
        [Parameter(Mandatory = $true)]
        [string]$DatabasePath,

        [Parameter(Mandatory = $true)]
        [int]$ProcessId
    )

    $directory = Split-Path -Parent $DatabasePath
    if (-not (Test-Path -LiteralPath $directory -PathType Container)) {
        return $true
    }
    $prefix = "$([System.IO.Path]::GetFileName($DatabasePath)).online-writer.$ProcessId."
    $markers = @(
        Get-ChildItem -LiteralPath $directory -File -ErrorAction Stop |
            Where-Object {
                $_.Name.StartsWith($prefix, [System.StringComparison]::Ordinal) -and
                $_.Name.EndsWith(".lock", [System.StringComparison]::Ordinal)
            }
    )
    return $markers.Count -eq 0
}

if ($Port -eq $AgentHostPort) {
    throw "Ari Web and Agent Host must use different loopback ports."
}
$remoteCanaryRequested = -not [string]::IsNullOrWhiteSpace($RemoteHostname)
$remoteAdminPort = 0
if ($remoteCanaryRequested) {
    if (
        $RemoteHostname -eq "127.0.0.1" -or
        $RemoteHostname -eq "localhost" -or
        $RemoteHostname -eq "::1"
    ) {
        throw "RemoteHostname must be a non-loopback private overlay IPv4 address."
    }
    $remoteAdminPortText = if (
        [string]::IsNullOrWhiteSpace($env:ARI_REMOTE_ADMIN_PORT)
    ) {
        "3101"
    }
    else {
        $env:ARI_REMOTE_ADMIN_PORT
    }
    if (
        -not [int]::TryParse($remoteAdminPortText, [ref]$remoteAdminPort) -or
        $remoteAdminPort -lt 1 -or
        $remoteAdminPort -gt 65535 -or
        $remoteAdminPort -eq $Port -or
        $remoteAdminPort -eq $AgentHostPort
    ) {
        throw "The AC-07 loopback remote-admin port is invalid or conflicts with another Ari port."
    }
    & node (Join-Path $PSScriptRoot "preflight-ac07-remote-canary.mjs") `
        --hostname $RemoteHostname `
        --port $Port
    if ($LASTEXITCODE -ne 0) {
        throw "AC-07 remote canary preflight failed. No listener was opened."
    }
}

if ([string]::IsNullOrWhiteSpace($AriDataDir)) {
    $AriDataDir = if ([string]::IsNullOrWhiteSpace($env:ARI_DATA_DIR)) {
        Join-Path $repositoryRoot "data"
    }
    else {
        $env:ARI_DATA_DIR
    }
}
$AriDataDir = Resolve-LaunchPath -Value $AriDataDir -BasePath $repositoryRoot

$workspaceRoot = if ([string]::IsNullOrWhiteSpace($env:ARI_WORKSPACE_ROOT)) {
    $userProfile = [System.Environment]::GetFolderPath(
        [System.Environment+SpecialFolder]::UserProfile
    )
    if ([string]::IsNullOrWhiteSpace($userProfile)) {
        throw "The Ari workspace root could not be resolved."
    }
    Join-Path $userProfile ".ari\workspaces"
}
else {
    $env:ARI_WORKSPACE_ROOT
}
$workspaceRoot = Resolve-LaunchPath -Value $workspaceRoot -BasePath $repositoryRoot

if ([string]::IsNullOrWhiteSpace($AgentHostDb)) {
    if (-not [string]::IsNullOrWhiteSpace($env:ARI_AGENT_HOST_DB)) {
        $AgentHostDb = $env:ARI_AGENT_HOST_DB
    }
    else {
        if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
            throw "The default Agent Host storage location is unavailable."
        }
        $AgentHostDb = Join-Path $env:LOCALAPPDATA "Ari\agent-host\ari-agent-host.db"
    }
}
$AgentHostDb = Resolve-LaunchPath -Value $AgentHostDb -BasePath $repositoryRoot
Assert-NonReparseDatabasePath -DatabasePath $AgentHostDb
$codexRuntimeLaunchRequested =
    [bool]$EnableCodexRuntime -or
    $env:ARI_WINDOWS_RUNTIME_LAUNCH -eq "1"
$terminalRuntimeLaunchRequested =
    [bool]$EnableTerminalRuntime -or
    $env:ARI_WINDOWS_TERMINAL_LAUNCH -eq "1"
$forgeGitPushLaunchRequested =
    [bool]$EnableForgeGitPush -or
    $env:ARI_FORGE_GIT_PUSH_LAUNCH -eq "1"
$gitRuntimeLaunchRequested =
    [bool]$EnableGitRuntime -or
    $env:ARI_GIT_WORKSPACE_LAUNCH -eq "1" -or
    $forgeGitPushLaunchRequested
$forgeRuntimeLaunchRequested =
    [bool]$EnableForgeRuntime -or
    $env:ARI_FORGE_RUNTIME_LAUNCH -eq "1" -or
    $forgeGitPushLaunchRequested
$managedMcpStdioLaunchRequested =
    [bool]$EnableManagedMcpStdio -or
    $env:ARI_MANAGED_MCP_STDIO_LAUNCH -eq "1"
if ($managedMcpStdioLaunchRequested) {
    if ([string]::IsNullOrWhiteSpace($ManagedMcpCatalogPath)) { $ManagedMcpCatalogPath = $env:ARI_MANAGED_MCP_COMMAND_CATALOG_PATH }
    if ([string]::IsNullOrWhiteSpace($ManagedMcpCatalogSha256)) { $ManagedMcpCatalogSha256 = $env:ARI_MANAGED_MCP_COMMAND_CATALOG_SHA256 }
    if ([string]::IsNullOrWhiteSpace($ManagedMcpCatalogPath) -or $ManagedMcpCatalogSha256 -notmatch '^[a-fA-F0-9]{64}$') {
        throw "Managed MCP stdio requires an exact protected catalog path and SHA-256."
    }
    $ManagedMcpCatalogPath = [System.IO.Path]::GetFullPath($ManagedMcpCatalogPath)
    $ManagedMcpCatalogSha256 = $ManagedMcpCatalogSha256.ToLowerInvariant()
}
if ($codexRuntimeLaunchRequested -or $managedMcpStdioLaunchRequested) {
    Assert-RuntimeBrokerWorkspaceAcl -WorkspaceRoot $workspaceRoot
}
$gitExecutable = $null
$gitExecutableSha256 = $null
if ($gitRuntimeLaunchRequested) {
    $gitCommand = Get-Command git.exe -CommandType Application -ErrorAction Stop |
        Select-Object -First 1
    $gitExecutable = [System.IO.Path]::GetFullPath($gitCommand.Source)
    $gitExecutableSha256 = (Get-FileHash -LiteralPath $gitExecutable -Algorithm SHA256).Hash.ToLowerInvariant()
}

Assert-LoopbackPortFree -CandidatePort $Port -Label "Ari Web"
Assert-LoopbackPortFree -CandidatePort $AgentHostPort -Label "Agent Host"
if ($remoteCanaryRequested) {
    Assert-LoopbackPortFree `
        -CandidatePort $remoteAdminPort `
        -Label "Ari remote admin"
}

$tokenBytes = New-Object byte[] 48
$tokenGenerator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
try {
    $tokenGenerator.GetBytes($tokenBytes)
}
finally {
    $tokenGenerator.Dispose()
}
$sessionToken = [Convert]::ToBase64String($tokenBytes)
[Array]::Clear($tokenBytes, 0, $tokenBytes.Length)

$managedEnvironment = @(
    "ARI_AGENT_HOST_TOKEN",
    "ARI_AGENT_HOST_URL",
    "ARI_AGENT_HOST_PORT",
    "ARI_AGENT_HOST_DB",
    "ARI_DATA_DIR",
    "ARI_WORKSPACE_ROOT",
    "ARI_WINDOWS_RUNTIME_LAUNCH",
    "ARI_WINDOWS_TERMINAL_LAUNCH",
    "ARI_GIT_WORKSPACE_LAUNCH",
    "ARI_FORGE_RUNTIME_LAUNCH",
    "ARI_FORGE_GIT_PUSH_LAUNCH",
    "ARI_GIT_EXECUTABLE",
    "ARI_GIT_EXECUTABLE_SHA256",
    "ARI_MANAGED_MCP_STDIO_LAUNCH",
    "ARI_MANAGED_MCP_COMMAND_CATALOG_PATH",
    "ARI_MANAGED_MCP_COMMAND_CATALOG_SHA256"
)
$previousEnvironment = @{}
foreach ($name in $managedEnvironment) {
    $previousEnvironment[$name] = [System.Environment]::GetEnvironmentVariable(
        $name,
        [System.EnvironmentVariableTarget]::Process
    )
}

$locationPushed = $false
try {
    Push-Location $repositoryRoot
    $locationPushed = $true
    $workGuardScript = Join-Path `
        $PSScriptRoot `
        "windows-work-session-guard.ps1"
    if (-not (Test-Path -LiteralPath $workGuardScript -PathType Leaf)) {
        throw "The Ari work-session guard is unavailable."
    }
    $workGuardDirectory = Join-Path `
        $repositoryRoot `
        ".ari-build\work-session-guard"
    New-Item `
        -ItemType Directory `
        -Path $workGuardDirectory `
        -Force | Out-Null
    $workGuardStopFile = Join-Path `
        $workGuardDirectory `
        "$([Guid]::NewGuid().ToString('N')).stop"
    $workGuardArguments =
        "-NoProfile -ExecutionPolicy Bypass -File " +
        "`"$workGuardScript`" -ParentProcessId $PID " +
        "-StopFile `"$workGuardStopFile`""
    $workGuardProcess = Start-Process `
        -FilePath "powershell.exe" `
        -ArgumentList $workGuardArguments `
        -WorkingDirectory $repositoryRoot `
        -WindowStyle Hidden `
        -PassThru
    Start-Sleep -Milliseconds 250
    $workGuardProcess.Refresh()
    if ($workGuardProcess.HasExited) {
        throw "The Ari work-session guard exited before startup."
    }
    Write-Host `
        "Ari work-session guard is active. Automatic sleep is blocked and pending restart cancellation is monitored."

    $env:ARI_AGENT_HOST_TOKEN = $sessionToken
    $env:ARI_AGENT_HOST_URL = "http://127.0.0.1:$AgentHostPort"
    $env:ARI_AGENT_HOST_PORT = [string]$AgentHostPort
    $env:ARI_AGENT_HOST_DB = $AgentHostDb
    $env:ARI_DATA_DIR = $AriDataDir
    $env:ARI_WORKSPACE_ROOT = $workspaceRoot
    $env:ARI_WINDOWS_RUNTIME_LAUNCH = if ($codexRuntimeLaunchRequested) {
        "1"
    }
    else {
        "0"
    }
    $env:ARI_WINDOWS_TERMINAL_LAUNCH = if ($terminalRuntimeLaunchRequested) {
        "1"
    }
    else {
        "0"
    }
    $env:ARI_GIT_WORKSPACE_LAUNCH = if ($gitRuntimeLaunchRequested) { "1" } else { "0" }
    $env:ARI_FORGE_RUNTIME_LAUNCH = if ($forgeRuntimeLaunchRequested) { "1" } else { "0" }
    $env:ARI_FORGE_GIT_PUSH_LAUNCH = if ($forgeGitPushLaunchRequested) { "1" } else { "0" }
    $env:ARI_GIT_EXECUTABLE = if ($gitExecutable) { $gitExecutable } else { "" }
    $env:ARI_GIT_EXECUTABLE_SHA256 = if ($gitExecutableSha256) { $gitExecutableSha256 } else { "" }
    $env:ARI_MANAGED_MCP_STDIO_LAUNCH = if ($managedMcpStdioLaunchRequested) { "1" } else { "0" }
    $env:ARI_MANAGED_MCP_COMMAND_CATALOG_PATH = if ($managedMcpStdioLaunchRequested) { $ManagedMcpCatalogPath } else { "" }
    $env:ARI_MANAGED_MCP_COMMAND_CATALOG_SHA256 = if ($managedMcpStdioLaunchRequested) { $ManagedMcpCatalogSha256 } else { "" }

    & npm.cmd run build:agent-host
    if ($LASTEXITCODE -ne 0) {
        throw "Agent Host build failed with exit code $LASTEXITCODE."
    }
    if ($remoteCanaryRequested) {
        & npm.cmd run build
        if ($LASTEXITCODE -ne 0) {
            throw "Ari production Web build failed with exit code $LASTEXITCODE."
        }
    }

    # Build time can be long enough for another local process to claim a port.
    # Recheck storage and both ports before the Host can open its durable database.
    Assert-NonReparseDatabasePath -DatabasePath $AgentHostDb
    Assert-LoopbackPortFree -CandidatePort $Port -Label "Ari Web"
    Assert-LoopbackPortFree -CandidatePort $AgentHostPort -Label "Agent Host"
    if ($remoteCanaryRequested) {
        Assert-LoopbackPortFree `
            -CandidatePort $remoteAdminPort `
            -Label "Ari remote admin"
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
        $hostProcess.Refresh()
        if ($hostProcess.HasExited) {
            throw "Agent Host exited before becoming ready. Check the private Agent Host error log. For an existing schema-v9 database, stop Ari and run 'npm run upgrade:agent-host:v10' once. A schema-v8 database must be upgraded to v9 first, then v10."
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
    if (
        $null -eq $health -or
        $health.status -ne "ok" -or
        [int64]$health.pid -ne [int64]$hostProcess.Id -or
        [string]$health.hostVersion -cne $expectedHostVersion -or
        [int]$health.protocolVersion -ne $expectedProtocolVersion -or
        [int]$health.schemaVersion -ne $expectedSchemaVersion
    ) {
        throw "Agent Host health did not match the launched process and exact Host contract."
    }
    $hostProcess.Refresh()
    if ($hostProcess.HasExited) {
        throw "Agent Host exited after reporting readiness."
    }

    Write-Host "Ari Agent Host is ready on 127.0.0.1:$AgentHostPort (PID $($hostProcess.Id))."
    Assert-LoopbackPortFree -CandidatePort $Port -Label "Ari Web"
    if ($remoteCanaryRequested) {
        Write-Host "Starting bounded AC-07 remote canary. It will stop at the approved expiry."
        Write-Host "Loopback administration remains available on http://127.0.0.1:$remoteAdminPort"
        & npm.cmd run start:remote-canary -- --hostname $RemoteHostname --port $Port
    }
    else {
        Write-Host "Starting Ari Web Gateway on http://127.0.0.1:$Port"
        & npm.cmd run dev -- --hostname 127.0.0.1 --port $Port
    }
    if ($LASTEXITCODE -ne 0) {
        throw "Ari Web Gateway exited with code $LASTEXITCODE."
    }
}
catch {
    $primaryFailure = $_
}
finally {
    try {
        if ($null -ne $hostProcess) {
            $hostProcess.Refresh()
            if (-not $hostProcess.HasExited) {
                $stopped = Request-AgentHostGracefulShutdown `
                    -Process $hostProcess `
                    -HostPort $AgentHostPort `
                    -Token $sessionToken
                if (-not $stopped) {
                    [void]$cleanupFailures.Add(
                        "Agent Host did not complete a safe drain after repeated launcher requests. It was not force-terminated."
                    )
                }
            }
            if ($hostProcess.HasExited) {
                $hostProcess.WaitForExit()
                if (-not (Test-AgentHostWriterMarkerReleased `
                    -DatabasePath $AgentHostDb `
                    -ProcessId $hostProcess.Id)) {
                    [void]$cleanupFailures.Add(
                        "Agent Host exited without releasing its writer marker. Automatic stale-marker removal is disabled."
                    )
                }
            }
        }
    }
    catch {
        [void]$cleanupFailures.Add(
            "Agent Host cleanup status could not be verified safely. It was not force-terminated."
        )
    }
    finally {
        if ($null -ne $workGuardProcess) {
            try {
                if (-not $workGuardProcess.HasExited) {
                    [System.IO.File]::WriteAllText(
                        $workGuardStopFile,
                        "stop",
                        [System.Text.Encoding]::UTF8
                    )
                    if (-not $workGuardProcess.WaitForExit(10000)) {
                        [void]$cleanupFailures.Add(
                            "The Ari work-session guard did not stop within its bounded shutdown window."
                        )
                    }
                }
            }
            catch {
                [void]$cleanupFailures.Add(
                    "The Ari work-session guard shutdown could not be verified."
                )
            }
            finally {
                if ($null -ne $workGuardStopFile) {
                    Remove-Item `
                        -LiteralPath $workGuardStopFile `
                        -Force `
                        -ErrorAction SilentlyContinue
                }
            }
        }
        $environmentRestoreFailed = $false
        try {
            foreach ($name in $managedEnvironment) {
                try {
                    [System.Environment]::SetEnvironmentVariable(
                        $name,
                        $previousEnvironment[$name],
                        [System.EnvironmentVariableTarget]::Process
                    )
                }
                catch {
                    $environmentRestoreFailed = $true
                }
            }
            if ($environmentRestoreFailed) {
                [void]$cleanupFailures.Add(
                    "Ari launcher environment restoration could not be completed."
                )
            }
        }
        finally {
            $sessionToken = $null
            if ($locationPushed) {
                try {
                    Pop-Location
                }
                catch {
                    [void]$cleanupFailures.Add(
                        "Ari launcher working-directory restoration could not be completed."
                    )
                }
            }
        }
    }
}

if ($cleanupFailures.Count -gt 0) {
    $cleanupSummary = [string]::Join(" ", $cleanupFailures)
    if ($null -ne $primaryFailure) {
        Write-Warning "Ari launch cleanup also failed safely. $cleanupSummary"
    }
    else {
        throw $cleanupSummary
    }
}
if ($null -ne $primaryFailure) {
    throw $primaryFailure
}
