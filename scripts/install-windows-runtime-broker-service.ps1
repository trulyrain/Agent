[CmdletBinding()]
param(
    [string]$BrokerBinary,
    [string]$InstallDirectory = "$env:ProgramFiles\Ari Runtime Broker",
    [string]$WorkspaceRoot = "",
    [string]$HostSid = "",
    [string]$ResultPath
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$serviceName = "AriRuntimeBroker"
$projectRoot = Split-Path -Parent $PSScriptRoot
if (-not $BrokerBinary) {
    $BrokerBinary = Join-Path $projectRoot ".ari-build\windows-runtime-broker\ari-windows-runtime-broker-service.exe"
}
if (-not $ResultPath) {
    $ResultPath = Join-Path $projectRoot ".ari-build\windows-runtime-broker\service-install-result.json"
}
$rollbackBinary = $null
$publishedTarget = $null
$serviceWasRunning = $false
$newBinaryPublished = $false
trap {
    $originalError = $_.Exception.Message
    if ($newBinaryPublished -and $rollbackBinary -and $publishedTarget -and (Test-Path -LiteralPath $rollbackBinary -PathType Leaf)) {
        try {
            $rollbackService = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
            if ($rollbackService -and $rollbackService.Status -ne [ServiceProcess.ServiceControllerStatus]::Stopped) {
                Stop-Service -Name $serviceName -Force -ErrorAction SilentlyContinue
                $rollbackService.WaitForStatus([ServiceProcess.ServiceControllerStatus]::Stopped, [TimeSpan]::FromSeconds(15))
            }
            $failedBinary = "$publishedTarget.failed"
            if (Test-Path -LiteralPath $failedBinary) { Remove-Item -LiteralPath $failedBinary -Force }
            [IO.File]::Replace($rollbackBinary, $publishedTarget, $failedBinary, $true)
            if (Test-Path -LiteralPath $failedBinary) { Remove-Item -LiteralPath $failedBinary -Force }
            if ($serviceWasRunning) { Start-Service -Name $serviceName -ErrorAction SilentlyContinue }
        } catch {
            # Preserve the original failure. Rollback evidence remains on disk
            # for manual recovery when this best-effort path cannot complete.
        }
    }
    $resultDirectory = Split-Path -Parent $ResultPath
    New-Item -ItemType Directory -Path $resultDirectory -Force -ErrorAction SilentlyContinue | Out-Null
    $failureResult = [PSCustomObject]@{
        schemaVersion = 1
        serviceName = $serviceName
        installed = $false
        runtimeLaunchEnabled = $false
        productionReady = $false
        error = $originalError
    }
    try {
        [IO.File]::WriteAllText(
            $ResultPath,
            ($failureResult | ConvertTo-Json -Compress),
            [Text.UTF8Encoding]::new($false)
        )
    } catch {
        # The original install failure remains authoritative.
    }
    [Console]::Error.WriteLine("Runtime Broker installation failed. See: $ResultPath")
    exit 1
}

$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "Administrator elevation is required to install the Runtime Broker service."
}
if (-not (Test-Path -LiteralPath $BrokerBinary -PathType Leaf)) {
    throw "The Runtime Broker build output is missing."
}

$resolvedBinary = (Resolve-Path -LiteralPath $BrokerBinary).Path
$resolvedProject = (Resolve-Path -LiteralPath $projectRoot).Path
if (-not $resolvedBinary.StartsWith($resolvedProject + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw "The Runtime Broker binary must come from this workspace build."
}
$expectedHash = (Get-FileHash -LiteralPath $resolvedBinary -Algorithm SHA256).Hash.ToLowerInvariant()
$resolvedHostSidValue = if ([string]::IsNullOrWhiteSpace($HostSid)) {
    [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
} else {
    $HostSid.Trim()
}
if ($resolvedHostSidValue -notmatch '^S-1-5-21-(?:\d+-){3}\d+$') {
    throw "HostSid must identify the Windows user account that runs Ari Agent Host."
}
try {
    $hostSecurityIdentifier = [Security.Principal.SecurityIdentifier]::new($resolvedHostSidValue)
} catch {
    throw "HostSid is not a valid Windows security identifier."
}
$hostSid = $hostSecurityIdentifier.Value

New-Item -ItemType Directory -Path $InstallDirectory -Force | Out-Null
$installRoot = (Resolve-Path -LiteralPath $InstallDirectory).Path
$programFilesRoot = (Resolve-Path -LiteralPath $env:ProgramFiles).Path
if (-not $installRoot.StartsWith($programFilesRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw "The Runtime Broker install directory must stay under Program Files."
}

$target = Join-Path $installRoot "ari-windows-runtime-broker-service.exe"
$staging = Join-Path $installRoot ("ari-windows-runtime-broker-service.{0}.staging" -f [Guid]::NewGuid().ToString("N"))
Copy-Item -LiteralPath $resolvedBinary -Destination $staging
try {
    $stagingHash = (Get-FileHash -LiteralPath $staging -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($stagingHash -ne $expectedHash) { throw "The staged Runtime Broker hash does not match." }

    $existing = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
    $serviceWasRunning = $existing -and $existing.Status -ne [ServiceProcess.ServiceControllerStatus]::Stopped
    if ($existing -and $existing.Status -ne [ServiceProcess.ServiceControllerStatus]::Stopped) {
        Stop-Service -Name $serviceName -Force
        (Get-Service -Name $serviceName).WaitForStatus([ServiceProcess.ServiceControllerStatus]::Stopped, [TimeSpan]::FromSeconds(15))
    }
    $publishedTarget = $target
    if (Test-Path -LiteralPath $target -PathType Leaf) {
        $rollbackBinary = Join-Path $installRoot ("ari-windows-runtime-broker-service.{0}.rollback" -f [Guid]::NewGuid().ToString("N"))
        [IO.File]::Replace($staging, $target, $rollbackBinary, $true)
    } else {
        Move-Item -LiteralPath $staging -Destination $target
    }
    $newBinaryPublished = $true
} finally {
    if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Force }
}

$binaryPath = ('"{0}" --service {1}' -f $target, $hostSid)
if (-not (Get-Service -Name $serviceName -ErrorAction SilentlyContinue)) {
    # Do not route the quoted binary path through PowerShell 5.1's native
    # argv reconstruction. Win32_Service passes the exact string to SCM.
    $createResult = Invoke-CimMethod -ClassName Win32_Service -MethodName Create -Arguments @{
        Name = $serviceName
        DisplayName = "Ari Runtime Broker"
        PathName = $binaryPath
        ServiceType = [byte]16
        ErrorControl = [byte]1
        StartMode = "Manual"
        DesktopInteract = $false
        StartName = "NT AUTHORITY\LocalService"
        StartPassword = $null
    }
    if ($createResult.ReturnValue -ne 0) {
        throw "Runtime Broker service creation failed with Win32_Service code $($createResult.ReturnValue)."
    }
    $descriptionOutput = & sc.exe description $serviceName "Launch-disabled Ari Windows Runtime Broker security boundary." 2>&1
    if ($LASTEXITCODE -ne 0) { throw "Runtime Broker service description failed: $descriptionOutput" }
} else {
    $serviceCim = Get-CimInstance -ClassName Win32_Service -Filter "Name='$serviceName'"
    $changeResult = Invoke-CimMethod -InputObject $serviceCim -MethodName Change -Arguments @{
        PathName = $binaryPath
        ServiceType = [byte]16
        ErrorControl = [byte]1
        StartMode = "Manual"
        DesktopInteract = $false
        StartName = "NT AUTHORITY\LocalService"
        StartPassword = $null
        DisplayName = "Ari Runtime Broker"
    }
    if ($changeResult.ReturnValue -ne 0) {
        throw "Runtime Broker service reconfiguration failed with Win32_Service code $($changeResult.ReturnValue)."
    }
}
$sidOutput = & sc.exe sidtype $serviceName restricted 2>&1
if ($LASTEXITCODE -ne 0) { throw "Runtime Broker restricted service SID configuration failed: $sidOutput" }
$privilegeOutput = & sc.exe privs $serviceName SeChangeNotifyPrivilege/SeImpersonatePrivilege/SeAssignPrimaryTokenPrivilege/SeIncreaseQuotaPrivilege 2>&1
if ($LASTEXITCODE -ne 0) { throw "Runtime Broker privilege allowlist configuration failed: $privilegeOutput" }
# Failure-action configuration is deferred until the native controller is
# launch-enabled. The launch-disabled boundary has no Job to recover and must
# not weaken an otherwise valid install because of sc.exe quoting differences.

$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
$propagation = [Security.AccessControl.PropagationFlags]::None
$allow = [Security.AccessControl.AccessControlType]::Allow
$administratorsSid = [Security.Principal.NTAccount]::new("BUILTIN\Administrators").Translate([Security.Principal.SecurityIdentifier])
$systemSid = [Security.Principal.NTAccount]::new("NT AUTHORITY\SYSTEM").Translate([Security.Principal.SecurityIdentifier])
$localServiceSid = [Security.Principal.NTAccount]::new("NT AUTHORITY\LOCAL SERVICE").Translate([Security.Principal.SecurityIdentifier])
$brokerServiceSid = [Security.Principal.NTAccount]::new("NT SERVICE\AriRuntimeBroker").Translate([Security.Principal.SecurityIdentifier])
foreach ($entry in @(
    @($administratorsSid, [Security.AccessControl.FileSystemRights]::FullControl),
    @($systemSid, [Security.AccessControl.FileSystemRights]::FullControl),
    @($localServiceSid, [Security.AccessControl.FileSystemRights]::ReadAndExecute),
    @($brokerServiceSid, [Security.AccessControl.FileSystemRights]::ReadAndExecute),
    @($hostSecurityIdentifier, [Security.AccessControl.FileSystemRights]::ReadAndExecute)
)) {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($entry[0], $entry[1], $inherit, $propagation, $allow))
}
Set-Acl -LiteralPath $installRoot -AclObject $acl

$workspaceAclInstaller = Join-Path $PSScriptRoot "install-windows-runtime-broker-workspace-acl.ps1"
$workspaceAclArguments = @{}
if (-not [string]::IsNullOrWhiteSpace($WorkspaceRoot)) {
    $workspaceAclArguments.WorkspaceRoot = $WorkspaceRoot
}
& $workspaceAclInstaller @workspaceAclArguments

Start-Service -Name $serviceName
(Get-Service -Name $serviceName).WaitForStatus([ServiceProcess.ServiceControllerStatus]::Running, [TimeSpan]::FromSeconds(15))
$installedHash = (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLowerInvariant()
if ($installedHash -ne $expectedHash) { throw "The installed Runtime Broker hash does not match." }
if ($rollbackBinary -and (Test-Path -LiteralPath $rollbackBinary -PathType Leaf)) {
    Remove-Item -LiteralPath $rollbackBinary -Force
}
$newBinaryPublished = $false

$resultDirectory = Split-Path -Parent $ResultPath
New-Item -ItemType Directory -Path $resultDirectory -Force | Out-Null
$successResult = [PSCustomObject]@{
    schemaVersion = 1
    serviceName = $serviceName
    serviceStatus = (Get-Service -Name $serviceName).Status.ToString()
    serviceSidType = "restricted"
    binarySha256 = $installedHash
    startupType = "Manual"
    requiredPrivileges = @(
        "SeChangeNotifyPrivilege",
        "SeImpersonatePrivilege",
        "SeAssignPrimaryTokenPrivilege",
        "SeIncreaseQuotaPrivilege"
    )
    runtimeLaunchEnabled = $false
    productionReady = $false
}
[IO.File]::WriteAllText(
    $ResultPath,
    ($successResult | ConvertTo-Json -Compress),
    [Text.UTF8Encoding]::new($false)
)
