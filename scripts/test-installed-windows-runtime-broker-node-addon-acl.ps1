[CmdletBinding()]
param(
    [string]$InstallRoot = "$env:ProgramFiles\Ari Runtime Broker"
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Assert-ExactProperties([object]$Value, [string[]]$Expected) {
    $actual = @($Value.PSObject.Properties.Name | Sort-Object)
    $wanted = @($Expected | Sort-Object)
    if ((Compare-Object $wanted $actual)) { throw "Installed addon metadata has an invalid shape." }
}

function Assert-NoReparsePoint([string]$Path) {
    if (((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "The installed addon path contains a reparse point."
    }
}

function Assert-ImmutableAcl([string]$Path) {
    $acl = Get-Acl -LiteralPath $Path
    $rules = @($acl.Access)
    $writeMask = `
        [Security.AccessControl.FileSystemRights]::WriteData -bor `
        [Security.AccessControl.FileSystemRights]::AppendData -bor `
        [Security.AccessControl.FileSystemRights]::WriteExtendedAttributes -bor `
        [Security.AccessControl.FileSystemRights]::WriteAttributes -bor `
        [Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor `
        [Security.AccessControl.FileSystemRights]::Delete -bor `
        [Security.AccessControl.FileSystemRights]::ChangePermissions -bor `
        [Security.AccessControl.FileSystemRights]::TakeOwnership
    $expectedWriteSids = @(
        [Security.Principal.NTAccount]::new("BUILTIN\Administrators").Translate([Security.Principal.SecurityIdentifier]).Value,
        [Security.Principal.NTAccount]::new("NT AUTHORITY\SYSTEM").Translate([Security.Principal.SecurityIdentifier]).Value
    ) | Sort-Object
    $expectedReadSids = @(
        [Security.Principal.NTAccount]::new("NT AUTHORITY\LOCAL SERVICE").Translate([Security.Principal.SecurityIdentifier]).Value,
        [Security.Principal.NTAccount]::new("NT SERVICE\AriRuntimeBroker").Translate([Security.Principal.SecurityIdentifier]).Value,
        [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    ) | Sort-Object
    $writeSids = @($rules | Where-Object {
        $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
        ($_.FileSystemRights -band $writeMask) -ne 0
    } | ForEach-Object {
        $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
    } | Sort-Object -Unique)
    $readSids = @($rules | Where-Object {
        $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
        ($_.FileSystemRights -band $writeMask) -eq 0 -and
        ($_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::ReadAndExecute) -eq
            [Security.AccessControl.FileSystemRights]::ReadAndExecute
    } | ForEach-Object {
        $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
    } | Sort-Object -Unique)
    if (-not $acl.AreAccessRulesProtected -or
        @($rules | Where-Object { $_.IsInherited -or $_.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow }).Count -ne 0 -or
        (Compare-Object $expectedWriteSids $writeSids) -or
        (Compare-Object $expectedReadSids $readSids)) {
        throw "The installed Runtime Broker addon ACL is not immutable."
    }
    return @($rules | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
}

$resolvedInstall = (Resolve-Path -LiteralPath $InstallRoot).Path
$programFilesRoot = (Resolve-Path -LiteralPath $env:ProgramFiles).Path
if (-not $resolvedInstall.StartsWith($programFilesRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw "The Runtime Broker addon install root must stay under Program Files."
}
Assert-NoReparsePoint $resolvedInstall
$pointerPath = Join-Path $resolvedInstall "node-addon-current.json"
if (-not (Test-Path -LiteralPath $pointerPath -PathType Leaf) -or (Get-Item -LiteralPath $pointerPath).Length -gt 4096) {
    throw "The installed Runtime Broker addon pointer is unavailable."
}
Assert-NoReparsePoint $pointerPath
$pointer = Get-Content -LiteralPath $pointerPath -Raw | ConvertFrom-Json
Assert-ExactProperties $pointer @(
    "schemaVersion", "relativeDirectory", "addonSha256",
    "runtimeLaunchEnabled", "productionReady"
)
if ($pointer.schemaVersion -ne 1 -or $pointer.addonSha256 -notmatch '^[a-f0-9]{64}$' -or
    $pointer.relativeDirectory -ne "addons/$($pointer.addonSha256)" -or
    $pointer.runtimeLaunchEnabled -ne $false -or $pointer.productionReady -ne $false) {
    throw "The installed Runtime Broker addon pointer is invalid."
}

$versionRoot = Join-Path $resolvedInstall ($pointer.relativeDirectory.Replace('/', [IO.Path]::DirectorySeparatorChar))
$resolvedVersion = (Resolve-Path -LiteralPath $versionRoot).Path
$expectedVersion = Join-Path $resolvedInstall "addons\$($pointer.addonSha256)"
if (-not $resolvedVersion.Equals($expectedVersion, [StringComparison]::OrdinalIgnoreCase)) {
    throw "The installed Runtime Broker addon path is invalid."
}
foreach ($candidate in @(
    (Join-Path $resolvedInstall "addons"),
    $resolvedVersion
)) {
    Assert-NoReparsePoint $candidate
}

$addonPath = Join-Path $resolvedVersion "ari-windows-pipe-client.node"
$manifestPath = Join-Path $resolvedVersion "ari-windows-pipe-client.manifest.json"
foreach ($candidate in @($addonPath, $manifestPath)) {
    if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) {
        throw "The installed Runtime Broker addon artifact is missing."
    }
    Assert-NoReparsePoint $candidate
}
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
Assert-ExactProperties $manifest @(
    "schemaVersion", "filename", "sha256", "architecture", "nodeAbi",
    "napiVersion", "runtimeLaunchEnabled", "productionReady"
)
$currentAbi = (& node -p "process.versions.modules").Trim()
$currentNapi = [int](& node -p "process.versions.napi").Trim()
$addonHash = (Get-FileHash -LiteralPath $addonPath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($manifest.schemaVersion -ne 1 -or $manifest.filename -ne "ari-windows-pipe-client.node" -or
    $manifest.sha256 -ne $pointer.addonSha256 -or $addonHash -ne $pointer.addonSha256 -or
    $manifest.architecture -ne "x64" -or $manifest.nodeAbi -ne $currentAbi -or
    [int]$manifest.napiVersion -ne $currentNapi -or $manifest.runtimeLaunchEnabled -ne $false -or
    $manifest.productionReady -ne $false) {
    throw "The installed Runtime Broker addon failed identity verification."
}

$pointerPrincipals = Assert-ImmutableAcl $pointerPath
$versionPrincipals = Assert-ImmutableAcl $resolvedVersion
[PSCustomObject]@{
    schemaVersion = 1
    addonSha256 = $addonHash
    nodeAbi = $currentAbi
    napiVersion = $currentNapi
    pointerAclProtected = $true
    versionAclProtected = $true
    pointerPrincipals = $pointerPrincipals
    versionPrincipals = $versionPrincipals
    verified = $true
    runtimeLaunchEnabled = $false
    productionReady = $false
} | ConvertTo-Json -Compress
