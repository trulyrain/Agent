[CmdletBinding()]
param(
    [ValidateRange(1, 65535)]
    [int]$Port = 3100,

    [ValidateRange(1, 65535)]
    [int]$AgentHostPort = 3210,

    [string]$AriDataDir = "",

    [string]$AgentHostDb = "",

    [switch]$EnableCodexRuntime,

    [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$')]
    [string]$CodexRuntimeBundleId = "codex-0.146.1-win32-x64",

    [switch]$EnableTerminalRuntime,

    [switch]$EnableGitRuntime,

    [switch]$EnableForgeRuntime,

    [switch]$EnableForgeGitPush,

    [switch]$EnableManagedMcpStdio,

    [string]$ManagedMcpCatalogPath = "",

    [string]$ManagedMcpCatalogSha256 = "",

    [string]$DeploymentHealthWorkspaceRoot = "",

    [string]$RemoteHostname = "",

    [switch]$ExternalDesktopNotification,

    [switch]$ProductionWeb
)

$ErrorActionPreference = "Stop"
$expectedHostVersion = "0.4.12-ac10g12"
$expectedProtocolVersion = 9
$expectedSchemaVersion = 11
$launcherShutdownPath = "/internal/launcher/shutdown"
$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$hostOutput = Join-Path $repositoryRoot ".tmp-agent-host.out.log"
$hostError = Join-Path $repositoryRoot ".tmp-agent-host.err.log"
$hostProcess = $null
$workGuardProcess = $null
$workGuardStopFile = $null
$desktopNotificationProcess = $null
$desktopNotificationStopFile = $null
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

function Assert-RuntimeBrokerDeploymentHealthAcl {
    param(
        [Parameter(Mandatory = $true)]
        [string]$RepositoryRoot
    )
    $serviceSid = [Security.Principal.NTAccount]::new(
        "NT SERVICE\AriRuntimeBroker"
    ).Translate([Security.Principal.SecurityIdentifier])
    $directoryRights =
        [Security.AccessControl.FileSystemRights]::Traverse -bor
        [Security.AccessControl.FileSystemRights]::ReadAttributes -bor
        [Security.AccessControl.FileSystemRights]::ReadPermissions
    $fileRights =
        [Security.AccessControl.FileSystemRights]::ReadData -bor
        [Security.AccessControl.FileSystemRights]::ReadAttributes -bor
        [Security.AccessControl.FileSystemRights]::ReadPermissions
    function Test-MinimalRule {
        param(
            [Parameter(Mandatory = $true)][string]$Path,
            [Parameter(Mandatory = $true)][Security.AccessControl.FileSystemRights]$Rights
        )
        if (-not (Test-Path -LiteralPath $Path)) { return $false }
        return @(
            (Get-Acl -LiteralPath $Path).Access | Where-Object {
                $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
                $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -eq $serviceSid.Value -and
                ($_.FileSystemRights -band $Rights) -eq $Rights -and
                $_.InheritanceFlags -eq [Security.AccessControl.InheritanceFlags]::None
            }
        ).Count -gt 0
    }
    $gitDirectory = Join-Path $RepositoryRoot ".git"
    $headPath = Join-Path $gitDirectory "HEAD"
    if (
        -not (Test-MinimalRule -Path $RepositoryRoot -Rights $directoryRights) -or
        -not (Test-MinimalRule -Path $gitDirectory -Rights $directoryRights) -or
        -not (Test-MinimalRule -Path $headPath -Rights $fileRights)
    ) {
        throw "The Runtime Broker deployment health Git metadata boundary is not installed."
    }
    $head = (Get-Content -LiteralPath $headPath -Raw).Trim()
    if ($head.StartsWith("ref: ", [StringComparison]::Ordinal)) {
        $reference = $head.Substring(5)
        if ($reference -notmatch '^refs/[A-Za-z0-9._/-]+$' -or
            $reference.Contains("..") -or $reference.Contains("\")) {
            throw "The deployment health Git reference is invalid."
        }
        $referencePath = Join-Path $gitDirectory ($reference.Replace('/', [IO.Path]::DirectorySeparatorChar))
        $cursor = Split-Path -Parent $referencePath
        while ($cursor.StartsWith($gitDirectory + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
            if (-not (Test-MinimalRule -Path $cursor -Rights $directoryRights)) {
                throw "The Runtime Broker deployment health Git reference boundary is incomplete."
            }
            if ($cursor -eq $gitDirectory) { break }
            $cursor = Split-Path -Parent $cursor
        }
        $packedRefsPath = Join-Path $gitDirectory "packed-refs"
        $looseReady = Test-MinimalRule -Path $referencePath -Rights $fileRights
        $packedReady = Test-MinimalRule -Path $packedRefsPath -Rights $fileRights
        if (-not $looseReady -and -not $packedReady) {
            throw "The Runtime Broker deployment health Git reference boundary is incomplete."
        }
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
if (-not [string]::IsNullOrWhiteSpace($DeploymentHealthWorkspaceRoot)) {
    $DeploymentHealthWorkspaceRoot = Resolve-LaunchPath `
        -Value $DeploymentHealthWorkspaceRoot `
        -BasePath $repositoryRoot
    Assert-RuntimeBrokerDeploymentHealthAcl `
        -RepositoryRoot $DeploymentHealthWorkspaceRoot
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

if ($ExternalDesktopNotification) {
    $sessionToken = $env:ARI_AGENT_HOST_TOKEN
    if (
        [string]::IsNullOrWhiteSpace($sessionToken) -or
        $sessionToken.Length -lt 32 -or
        $sessionToken.Length -gt 512 -or
        $sessionToken.Contains("`r") -or
        $sessionToken.Contains("`n")
    ) {
        throw "The user-bound Agent Host authentication bootstrap is invalid."
    }
}
else {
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
}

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
    "ARI_MANAGED_MCP_COMMAND_CATALOG_SHA256",
    "ARI_DEPLOYMENT_HEALTH_WORKSPACE_ROOT",
    "ARI_DESKTOP_NOTIFICATION_ENABLED",
    "ARI_DESKTOP_NOTIFICATION_STATUS_FILE",
    "ARI_DESKTOP_NOTIFICATION_STATUS_KEY",
    "ARI_DESKTOP_NOTIFICATION_STOP_FILE",
    "ARI_DESKTOP_NOTIFICATION_ADAPTER_SCRIPT",
    "ARI_DESKTOP_NOTIFICATION_PARENT_PID",
    "ARI_DESKTOP_NOTIFICATION_INDEPENDENT",
    "ARI_WEB_PARENT_PID"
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
    $env:ARI_CODEX_RUNTIME_BUNDLE_ID = if ($codexRuntimeLaunchRequested) {
        $CodexRuntimeBundleId
    }
    else {
        ""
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
    $env:ARI_DEPLOYMENT_HEALTH_WORKSPACE_ROOT = if (
        $managedMcpStdioLaunchRequested -and
        -not [string]::IsNullOrWhiteSpace($DeploymentHealthWorkspaceRoot)
    ) { $DeploymentHealthWorkspaceRoot } else { "" }

    $desktopNotificationDirectory = Join-Path `
        $repositoryRoot `
        ".ari-build\desktop-notifications"
    New-Item `
        -ItemType Directory `
        -Path $desktopNotificationDirectory `
        -Force | Out-Null
    $desktopNotificationStatusFile = Join-Path `
        $desktopNotificationDirectory `
        "consumer-status.json"
    $desktopNotificationStopName = if ($ExternalDesktopNotification) {
        "independent-consumer.stop"
    }
    else {
        "$([Guid]::NewGuid().ToString('N')).stop"
    }
    $desktopNotificationStopFile = Join-Path `
        $desktopNotificationDirectory `
        $desktopNotificationStopName
    if ($ExternalDesktopNotification) {
        if (
            [string]::IsNullOrWhiteSpace($env:ARI_DESKTOP_NOTIFICATION_STATUS_KEY) -or
            $env:ARI_DESKTOP_NOTIFICATION_STATUS_KEY.Length -lt 32
        ) {
            throw "The user-bound desktop notification status bootstrap is invalid."
        }
        $env:ARI_DESKTOP_NOTIFICATION_INDEPENDENT = "1"
    }
    else {
        $desktopStatusKeyBytes = New-Object byte[] 32
        $desktopStatusKeyGenerator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
        try {
            $desktopStatusKeyGenerator.GetBytes($desktopStatusKeyBytes)
            $env:ARI_DESKTOP_NOTIFICATION_STATUS_KEY =
                [Convert]::ToBase64String($desktopStatusKeyBytes)
        }
        finally {
            $desktopStatusKeyGenerator.Dispose()
            [Array]::Clear(
                $desktopStatusKeyBytes,
                0,
                $desktopStatusKeyBytes.Length
            )
        }
        $env:ARI_DESKTOP_NOTIFICATION_INDEPENDENT = "0"
    }
    $env:ARI_DESKTOP_NOTIFICATION_ENABLED = "1"
    $env:ARI_DESKTOP_NOTIFICATION_STATUS_FILE =
        $desktopNotificationStatusFile
    $env:ARI_DESKTOP_NOTIFICATION_STOP_FILE =
        $desktopNotificationStopFile
    $env:ARI_DESKTOP_NOTIFICATION_ADAPTER_SCRIPT = Join-Path `
        $PSScriptRoot `
        "show-windows-desktop-notification.ps1"
    $env:ARI_DESKTOP_NOTIFICATION_PARENT_PID = if ($ExternalDesktopNotification) {
        ""
    }
    else {
        [string]$PID
    }
    $env:ARI_WEB_PARENT_PID = if ($ProductionWeb) { [string]$PID } else { "" }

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
    elseif ($ProductionWeb -and -not (Test-Path -LiteralPath (Join-Path $repositoryRoot ".next\BUILD_ID") -PathType Leaf)) {
        throw "The Ari production Web build is unavailable. Reinstall the CurrentUser Agent Cloud tasks."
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
            throw "Agent Host exited before becoming ready. Check the private Agent Host error log. For an existing schema-v10 database, stop Ari and run 'npm run upgrade:agent-host:v11' once. Older databases must be upgraded one schema version at a time."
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
    if (-not $ExternalDesktopNotification) {
        Remove-Item `
            -LiteralPath $desktopNotificationStatusFile `
            -Force `
            -ErrorAction SilentlyContinue
        Remove-Item `
            -LiteralPath $desktopNotificationStopFile `
            -Force `
            -ErrorAction SilentlyContinue
        $desktopNotificationOutput = Join-Path `
            $desktopNotificationDirectory `
            "consumer.out.log"
        $desktopNotificationError = Join-Path `
            $desktopNotificationDirectory `
            "consumer.err.log"
        $desktopNotificationProcess = Start-Process `
            -FilePath "node" `
            -ArgumentList @(
                ".ari-build/agent-host/schedules/assistant-notification-desktop-main.js"
            ) `
            -WorkingDirectory $repositoryRoot `
            -WindowStyle Hidden `
            -RedirectStandardOutput $desktopNotificationOutput `
            -RedirectStandardError $desktopNotificationError `
            -PassThru
    }
    $desktopNotificationReady = $false
    for ($attempt = 0; $attempt -lt 120; $attempt += 1) {
        if ($null -ne $desktopNotificationProcess) {
            $desktopNotificationProcess.Refresh()
            if ($desktopNotificationProcess.HasExited) {
                throw "The desktop notification consumer exited before becoming ready."
            }
        }
        if (Test-Path -LiteralPath $desktopNotificationStatusFile -PathType Leaf) {
            $desktopNotificationReady = $true
            break
        }
        Start-Sleep -Milliseconds 250
    }
    if (-not $desktopNotificationReady) {
        throw "The desktop notification consumer did not publish a readiness heartbeat."
    }
    if ($null -ne $desktopNotificationProcess) {
        Write-Host `
            "Ari Windows user-session notification consumer is ready (PID $($desktopNotificationProcess.Id))."
    }
    else {
        Write-Host "Ari independent Windows notification consumer heartbeat is ready."
    }
    Assert-LoopbackPortFree -CandidatePort $Port -Label "Ari Web"
    if ($remoteCanaryRequested) {
        Write-Host "Starting bounded AC-07 remote canary. It will stop at the approved expiry."
        Write-Host "Loopback administration remains available on http://127.0.0.1:$remoteAdminPort"
        & npm.cmd run start:remote-canary -- --hostname $RemoteHostname --port $Port
    }
    elseif ($ProductionWeb) {
        $webOutput = Join-Path $repositoryRoot ".tmp-ari-web.out.log"
        $webError = Join-Path $repositoryRoot ".tmp-ari-web.err.log"
        Remove-Item -LiteralPath $webOutput -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $webError -Force -ErrorAction SilentlyContinue
        Write-Host "Starting Ari production Web Gateway on http://127.0.0.1:$Port"
        & node scripts/ari-web-server.mjs `
            --hostname 127.0.0.1 `
            --port $Port `
            1>> $webOutput `
            2>> $webError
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
        if ($null -ne $desktopNotificationProcess) {
            try {
                $desktopNotificationProcess.Refresh()
                if (-not $desktopNotificationProcess.HasExited) {
                    [System.IO.File]::WriteAllText(
                        $desktopNotificationStopFile,
                        "stop",
                        [System.Text.Encoding]::UTF8
                    )
                    if (-not $desktopNotificationProcess.WaitForExit(10000)) {
                        [void]$cleanupFailures.Add(
                            "The desktop notification consumer did not stop within its bounded shutdown window. It was not force-terminated."
                        )
                    }
                }
            }
            catch {
                [void]$cleanupFailures.Add(
                    "The desktop notification consumer shutdown could not be verified."
                )
            }
            finally {
                if ($null -ne $desktopNotificationStopFile) {
                    Remove-Item `
                        -LiteralPath $desktopNotificationStopFile `
                        -Force `
                        -ErrorAction SilentlyContinue
                }
            }
        }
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
