[CmdletBinding()]
param(
    [string]$SourceDirectory,
    [string]$InstallRoot = "$env:ProgramFiles\Ari Runtime Broker",
    [string]$ResultPath
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$projectRoot = Split-Path -Parent $PSScriptRoot
if (-not $SourceDirectory) {
    $SourceDirectory = Join-Path $projectRoot ".ari-build\windows-runtime-broker"
}
if (-not $ResultPath) {
    $ResultPath = Join-Path $projectRoot ".ari-build\windows-runtime-broker\addon-install-result.json"
}
$addonName = "ari-windows-pipe-client.node"
$manifestName = "ari-windows-pipe-client.manifest.json"
$pointerName = "node-addon-current.json"
$staging = $null
$pointerTemporary = $null
$pointerBackup = $null

function Write-Utf8NoBom([string]$Path, [string]$Value) {
    [IO.File]::WriteAllText($Path, $Value, [Text.UTF8Encoding]::new($false))
}

function Get-LowerSha256([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Assert-ExactProperties([object]$Value, [string[]]$Expected) {
    $actual = @($Value.PSObject.Properties.Name | Sort-Object)
    $wanted = @($Expected | Sort-Object)
    if ((Compare-Object $wanted $actual)) {
        throw "The addon metadata shape is invalid."
    }
}

function Assert-NoReparsePoint([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "The addon path contains a reparse point."
    }
}

function New-ProtectedRuntimeAcl {
    $service = Get-Service -Name "AriRuntimeBroker" -ErrorAction SilentlyContinue
    if (-not $service) {
        throw "The Ari Runtime Broker service must be installed first."
    }
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
    $propagation = [Security.AccessControl.PropagationFlags]::None
    $allow = [Security.AccessControl.AccessControlType]::Allow
    $entries = @(
        @([Security.Principal.NTAccount]::new("BUILTIN\Administrators").Translate([Security.Principal.SecurityIdentifier]), [Security.AccessControl.FileSystemRights]::FullControl),
        @([Security.Principal.NTAccount]::new("NT AUTHORITY\SYSTEM").Translate([Security.Principal.SecurityIdentifier]), [Security.AccessControl.FileSystemRights]::FullControl),
        @([Security.Principal.NTAccount]::new("NT AUTHORITY\LOCAL SERVICE").Translate([Security.Principal.SecurityIdentifier]), [Security.AccessControl.FileSystemRights]::ReadAndExecute),
        @([Security.Principal.NTAccount]::new("NT SERVICE\AriRuntimeBroker").Translate([Security.Principal.SecurityIdentifier]), [Security.AccessControl.FileSystemRights]::ReadAndExecute),
        @([Security.Principal.WindowsIdentity]::GetCurrent().User, [Security.AccessControl.FileSystemRights]::ReadAndExecute)
    )
    foreach ($entry in $entries) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            $entry[0], $entry[1], $inherit, $propagation, $allow
        ))
    }
    return $acl
}

function New-ProtectedPointerAcl {
    $acl = [Security.AccessControl.FileSecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $allow = [Security.AccessControl.AccessControlType]::Allow
    $entries = @(
        @([Security.Principal.NTAccount]::new("BUILTIN\Administrators").Translate([Security.Principal.SecurityIdentifier]), [Security.AccessControl.FileSystemRights]::FullControl),
        @([Security.Principal.NTAccount]::new("NT AUTHORITY\SYSTEM").Translate([Security.Principal.SecurityIdentifier]), [Security.AccessControl.FileSystemRights]::FullControl),
        @([Security.Principal.NTAccount]::new("NT AUTHORITY\LOCAL SERVICE").Translate([Security.Principal.SecurityIdentifier]), [Security.AccessControl.FileSystemRights]::ReadAndExecute),
        @([Security.Principal.NTAccount]::new("NT SERVICE\AriRuntimeBroker").Translate([Security.Principal.SecurityIdentifier]), [Security.AccessControl.FileSystemRights]::ReadAndExecute),
        @([Security.Principal.WindowsIdentity]::GetCurrent().User, [Security.AccessControl.FileSystemRights]::ReadAndExecute)
    )
    foreach ($entry in $entries) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            $entry[0], $entry[1], $allow
        ))
    }
    return $acl
}

trap {
    foreach ($candidate in @($pointerTemporary, $pointerBackup)) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            Remove-Item -LiteralPath $candidate -Force -ErrorAction SilentlyContinue
        }
    }
    if ($staging -and (Test-Path -LiteralPath $staging -PathType Container)) {
        $leaf = Split-Path -Leaf $staging
        if ($leaf -match '^\.addon-staging-[a-f0-9]{32}$') {
            Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    $resultDirectory = Split-Path -Parent $ResultPath
    New-Item -ItemType Directory -Path $resultDirectory -Force -ErrorAction SilentlyContinue | Out-Null
    $failure = [ordered]@{
        schemaVersion = 1
        installed = $false
        error = "addon_install_failed"
        runtimeLaunchEnabled = $false
        productionReady = $false
    } | ConvertTo-Json -Compress
    Write-Utf8NoBom $ResultPath $failure
    [Console]::Error.WriteLine("Runtime Broker addon installation failed. See: $ResultPath")
    exit 1
}

if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
    throw "The Runtime Broker addon can only be installed on Windows."
}
$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "Administrator elevation is required to install the Runtime Broker addon."
}

$resolvedProject = (Resolve-Path -LiteralPath $projectRoot).Path
$resolvedSource = (Resolve-Path -LiteralPath $SourceDirectory).Path
$allowedSource = Join-Path $resolvedProject ".ari-build\windows-runtime-broker"
if (-not $resolvedSource.Equals($allowedSource, [StringComparison]::OrdinalIgnoreCase)) {
    throw "The addon must come from this workspace build directory."
}
Assert-NoReparsePoint $resolvedSource

$sourceAddon = Join-Path $resolvedSource $addonName
$sourceManifest = Join-Path $resolvedSource $manifestName
foreach ($candidate in @($sourceAddon, $sourceManifest)) {
    if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) {
        throw "The Runtime Broker addon build output is missing."
    }
    Assert-NoReparsePoint $candidate
}
if ((Get-Item -LiteralPath $sourceAddon).Length -lt 1 -or (Get-Item -LiteralPath $sourceAddon).Length -gt 67108864 -or
    (Get-Item -LiteralPath $sourceManifest).Length -lt 1 -or (Get-Item -LiteralPath $sourceManifest).Length -gt 4096) {
    throw "The Runtime Broker addon build output has an invalid size."
}

$manifest = Get-Content -LiteralPath $sourceManifest -Raw | ConvertFrom-Json
Assert-ExactProperties $manifest @(
    "schemaVersion", "filename", "sha256", "architecture", "nodeAbi",
    "napiVersion", "runtimeLaunchEnabled", "productionReady"
)
$currentAbi = (& node -p "process.versions.modules").Trim()
$currentNapi = [int](& node -p "process.versions.napi").Trim()
if ($manifest.schemaVersion -ne 1 -or $manifest.filename -ne $addonName -or
    $manifest.sha256 -notmatch '^[a-f0-9]{64}$' -or $manifest.architecture -ne "x64" -or
    $manifest.nodeAbi -ne $currentAbi -or [int]$manifest.napiVersion -ne $currentNapi -or
    $manifest.runtimeLaunchEnabled -ne $false -or $manifest.productionReady -ne $false -or
    (Get-LowerSha256 $sourceAddon) -ne $manifest.sha256) {
    throw "The Runtime Broker addon manifest is invalid."
}
$addonHash = [string]$manifest.sha256

if (-not (Test-Path -LiteralPath $InstallRoot -PathType Container)) {
    throw "The Runtime Broker service install directory is unavailable."
}
$resolvedInstall = (Resolve-Path -LiteralPath $InstallRoot).Path
$programFilesRoot = (Resolve-Path -LiteralPath $env:ProgramFiles).Path
if (-not $resolvedInstall.StartsWith($programFilesRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw "The Runtime Broker addon install root must stay under Program Files."
}
Assert-NoReparsePoint $resolvedInstall

$addonsRoot = Join-Path $resolvedInstall "addons"
New-Item -ItemType Directory -Path $addonsRoot -Force | Out-Null
Assert-NoReparsePoint $addonsRoot
$finalRoot = Join-Path $addonsRoot $addonHash
if (Test-Path -LiteralPath $finalRoot) {
    Assert-NoReparsePoint $finalRoot
    $installedAddon = Join-Path $finalRoot $addonName
    $installedManifest = Join-Path $finalRoot $manifestName
    if (-not (Test-Path -LiteralPath $installedAddon -PathType Leaf) -or
        -not (Test-Path -LiteralPath $installedManifest -PathType Leaf) -or
        (Get-LowerSha256 $installedAddon) -ne $addonHash -or
        (Get-FileHash -LiteralPath $installedManifest -Algorithm SHA256).Hash -ne
            (Get-FileHash -LiteralPath $sourceManifest -Algorithm SHA256).Hash) {
        throw "An existing immutable addon directory does not match."
    }
} else {
    $staging = Join-Path $addonsRoot (".addon-staging-{0}" -f [Guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $staging | Out-Null
    Copy-Item -LiteralPath $sourceAddon -Destination (Join-Path $staging $addonName)
    Copy-Item -LiteralPath $sourceManifest -Destination (Join-Path $staging $manifestName)
    if ((Get-LowerSha256 (Join-Path $staging $addonName)) -ne $addonHash) {
        throw "The staged Runtime Broker addon hash does not match."
    }
    Set-Acl -LiteralPath $staging -AclObject (New-ProtectedRuntimeAcl)
    Move-Item -LiteralPath $staging -Destination $finalRoot
    $staging = $null
}
Set-Acl -LiteralPath $finalRoot -AclObject (New-ProtectedRuntimeAcl)

$pointerPath = Join-Path $resolvedInstall $pointerName
$pointerTemporary = Join-Path $resolvedInstall (".node-addon-current.{0}.tmp" -f [Guid]::NewGuid().ToString("N"))
$pointer = [ordered]@{
    schemaVersion = 1
    relativeDirectory = "addons/$addonHash"
    addonSha256 = $addonHash
    runtimeLaunchEnabled = $false
    productionReady = $false
} | ConvertTo-Json -Compress
Write-Utf8NoBom $pointerTemporary $pointer
Set-Acl -LiteralPath $pointerTemporary -AclObject (New-ProtectedPointerAcl)
if (Test-Path -LiteralPath $pointerPath -PathType Leaf) {
    $pointerBackup = Join-Path $resolvedInstall (".node-addon-current.{0}.rollback" -f [Guid]::NewGuid().ToString("N"))
    [IO.File]::Replace($pointerTemporary, $pointerPath, $pointerBackup, $true)
    $pointerTemporary = $null
    Remove-Item -LiteralPath $pointerBackup -Force
    $pointerBackup = $null
} else {
    Move-Item -LiteralPath $pointerTemporary -Destination $pointerPath
    $pointerTemporary = $null
}
Set-Acl -LiteralPath $pointerPath -AclObject (New-ProtectedPointerAcl)

if ((Get-LowerSha256 (Join-Path $finalRoot $addonName)) -ne $addonHash) {
    throw "The installed Runtime Broker addon failed final verification."
}
$resultDirectory = Split-Path -Parent $ResultPath
New-Item -ItemType Directory -Path $resultDirectory -Force | Out-Null
$result = [ordered]@{
    schemaVersion = 1
    addonSha256 = $addonHash
    relativeDirectory = "addons/$addonHash"
    installed = $true
    aclHardened = $true
    runtimeLaunchEnabled = $false
    productionReady = $false
} | ConvertTo-Json -Compress
Write-Utf8NoBom $ResultPath $result
$result
