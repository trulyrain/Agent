[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[a-f0-9]{64}$')]
    [string]$ExpectedManifestHash,
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[a-f0-9]{64}$')]
    [string]$ExpectedCatalogSha256,
    [string]$HostSid = "",
    [string]$ResultPath
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
$projectRoot = Split-Path -Parent $PSScriptRoot
$bundleId = "deployment-health-1.0.1-win32-x64"
$sourceRoot = Join-Path $projectRoot ".ari-build\managed-tools\$bundleId"
$catalogPath = Join-Path $projectRoot ".ari-build\managed-tools\tool-catalogs\deployment-health-catalog.json"
if (-not $ResultPath) {
    $ResultPath = Join-Path $projectRoot ".ari-build\windows-runtime-broker\deployment-health-install-result.json"
}

$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "Administrator elevation is required to install the deployment health runner."
}
$resolvedHostSidValue = if ([string]::IsNullOrWhiteSpace($HostSid)) {
    [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
} else {
    $HostSid.Trim()
}
if ($resolvedHostSidValue -notmatch '^S-1-5-21-(?:\d+-){3}\d+$') {
    throw "HostSid must identify the Windows user account that runs Ari Agent Host."
}
$hostSecurityIdentifier = [Security.Principal.SecurityIdentifier]::new($resolvedHostSidValue)

$resolvedProject = (Resolve-Path -LiteralPath $projectRoot).Path
$resolvedSource = (Resolve-Path -LiteralPath $sourceRoot).Path
$resolvedCatalog = (Resolve-Path -LiteralPath $catalogPath).Path
$allowed = Join-Path $resolvedProject ".ari-build\managed-tools"
if (-not $resolvedSource.StartsWith($allowed + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -or
    -not $resolvedCatalog.StartsWith($allowed + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Deployment health installation source leaves the verified build root."
}

$manifestPath = Join-Path $resolvedSource "bundle-manifest.json"
$executablePath = Join-Path $resolvedSource "bin\mcp-server.exe"
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
$catalogSha256 = (Get-FileHash -LiteralPath $resolvedCatalog -Algorithm SHA256).Hash.ToLowerInvariant()
$executableSha256 = (Get-FileHash -LiteralPath $executablePath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($manifest.schemaVersion -ne 1 -or $manifest.bundleId -cne $bundleId -or
    $manifest.runtimeKind -cne "mcp-stdio" -or $manifest.platform -cne "win32" -or
    $manifest.architecture -cne "x64" -or $manifest.protocolVersion -cne "2025-06-18" -or
    $manifest.entrypointRelativePath -cne "bin/mcp-server.exe" -or
    $manifest.manifestHash -cne $ExpectedManifestHash -or $manifest.files.Count -ne 1 -or
    $manifest.files[0].relativePath -cne "bin/mcp-server.exe" -or
    $manifest.files[0].sha256 -cne $executableSha256 -or
    [long]$manifest.files[0].byteCount -ne (Get-Item -LiteralPath $executablePath).Length -or
    $catalogSha256 -cne $ExpectedCatalogSha256) {
    throw "Deployment health bundle identity differs from the approved preflight."
}
$catalog = Get-Content -LiteralPath $resolvedCatalog -Raw | ConvertFrom-Json
if ($catalog.schemaVersion -ne 1 -or $catalog.catalogId -cne "catalog:deployment-health" -or
    $catalog.revision -ne 1 -or $catalog.commands.Count -ne 1 -or
    $catalog.commands[0].commandRef -cne "server-command:mcp:deployment-health" -or
    $catalog.commands[0].bundleId -cne $bundleId -or
    $catalog.commands[0].bundleManifestHash -cne $ExpectedManifestHash -or
    $catalog.commands[0].protocolVersion -cne "2025-06-18" -or
    $catalog.commands[0].enabled -ne $true) {
    throw "Deployment health command catalog is invalid."
}

$installRoot = Join-Path $env:ProgramFiles "Ari Runtime Broker"
$bundleParent = Join-Path $installRoot "tool-bundles"
$catalogParent = Join-Path $installRoot "tool-catalogs"
$bundleTarget = Join-Path $bundleParent $bundleId
$catalogDirectory = Join-Path $catalogParent $ExpectedCatalogSha256
$catalogTarget = Join-Path $catalogDirectory "catalog.json"
New-Item -ItemType Directory -Path $bundleParent -Force | Out-Null
New-Item -ItemType Directory -Path $catalogDirectory -Force | Out-Null
if (Test-Path -LiteralPath $bundleTarget) {
    $installedManifest = Get-Content -LiteralPath (Join-Path $bundleTarget "bundle-manifest.json") -Raw | ConvertFrom-Json
    $installedExecutableHash = (Get-FileHash -LiteralPath (Join-Path $bundleTarget "bin\mcp-server.exe") -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($installedManifest.manifestHash -cne $ExpectedManifestHash -or $installedExecutableHash -cne $executableSha256) {
        throw "An immutable deployment health bundle with different bytes is already installed."
    }
} else {
    Copy-Item -LiteralPath $resolvedSource -Destination $bundleTarget -Recurse
}
if (Test-Path -LiteralPath $catalogTarget) {
    if ((Get-FileHash -LiteralPath $catalogTarget -Algorithm SHA256).Hash.ToLowerInvariant() -cne $ExpectedCatalogSha256) {
        throw "The immutable deployment health catalog identity changed."
    }
} else {
    Copy-Item -LiteralPath $resolvedCatalog -Destination $catalogTarget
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
    @($hostSecurityIdentifier, [Security.AccessControl.FileSystemRights]::ReadAndExecute)
)
foreach ($entry in $entries) {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($entry[0], $entry[1], $inherit, $propagation, $allow))
}
Set-Acl -LiteralPath $bundleTarget -AclObject $acl
Set-Acl -LiteralPath $catalogDirectory -AclObject $acl

$result = [PSCustomObject]@{
    schemaVersion = 1
    bundleId = $bundleId
    manifestHash = $ExpectedManifestHash
    catalogPath = $catalogTarget
    catalogSha256 = $ExpectedCatalogSha256
    executableSha256 = $executableSha256
    hostSid = $hostSecurityIdentifier.Value
    aclHardened = $true
    installed = $true
    runtimeRegistered = $false
    productionReady = $false
}
New-Item -ItemType Directory -Path (Split-Path -Parent $ResultPath) -Force | Out-Null
[IO.File]::WriteAllText(
    $ResultPath,
    ($result | ConvertTo-Json -Compress),
    [Text.UTF8Encoding]::new($false)
)
$result | ConvertTo-Json -Compress
