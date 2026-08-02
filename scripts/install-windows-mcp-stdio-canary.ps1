[CmdletBinding()]
param(
    [string]$BundleId = "mcp-stdio-canary-1.0.1-win32-x64",
    [string]$SourceRoot,
    [string]$CatalogPath,
    [string]$HostSid = "",
    [string]$ResultPath
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
$projectRoot = Split-Path -Parent $PSScriptRoot
if (-not $SourceRoot) { $SourceRoot = Join-Path $projectRoot ".ari-build\managed-tools\$BundleId" }
if (-not $CatalogPath) { $CatalogPath = Join-Path $projectRoot ".ari-build\managed-tools\tool-catalogs\canary-catalog.json" }
if (-not $ResultPath) { $ResultPath = Join-Path $projectRoot ".ari-build\windows-runtime-broker\mcp-stdio-install-result.json" }

$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw "Administrator elevation is required to install the MCP stdio canary." }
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
$resolvedProject = (Resolve-Path -LiteralPath $projectRoot).Path
$resolvedSource = (Resolve-Path -LiteralPath $SourceRoot).Path
$resolvedCatalog = (Resolve-Path -LiteralPath $CatalogPath).Path
$allowed = Join-Path $resolvedProject ".ari-build\managed-tools"
if (-not $resolvedSource.StartsWith($allowed + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -or
    -not $resolvedCatalog.StartsWith($allowed + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw "MCP installation source leaves the verified build root." }
$manifestPath = Join-Path $resolvedSource "bundle-manifest.json"
$executablePath = Join-Path $resolvedSource "bin\mcp-server.exe"
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
if ($manifest.schemaVersion -ne 1 -or $manifest.bundleId -ne $BundleId -or $manifest.runtimeKind -ne "mcp-stdio" -or
    $manifest.protocolVersion -ne "2025-06-18" -or $manifest.entrypointRelativePath -ne "bin/mcp-server.exe" -or
    $manifest.manifestHash -notmatch '^[a-f0-9]{64}$' -or $manifest.files.Count -ne 1 -or
    $manifest.files[0].relativePath -ne "bin/mcp-server.exe") { throw "MCP bundle manifest is invalid." }
$exeHash = (Get-FileHash -LiteralPath $executablePath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($exeHash -ne $manifest.files[0].sha256 -or (Get-Item -LiteralPath $executablePath).Length -ne [long]$manifest.files[0].byteCount) { throw "MCP bundle executable identity changed." }
$catalogHash = (Get-FileHash -LiteralPath $resolvedCatalog -Algorithm SHA256).Hash.ToLowerInvariant()
$catalog = Get-Content -LiteralPath $resolvedCatalog -Raw | ConvertFrom-Json
if ($catalog.schemaVersion -ne 1 -or $catalog.commands.Count -ne 1 -or $catalog.commands[0].bundleId -ne $BundleId -or
    $catalog.commands[0].bundleManifestHash -ne $manifest.manifestHash -or $catalog.commands[0].commandRef -ne "server-command:mcp:canary") { throw "MCP command catalog does not bind the exact bundle." }

$installRoot = Join-Path $env:ProgramFiles "Ari Runtime Broker"
$bundleParent = Join-Path $installRoot "tool-bundles"
$catalogParent = Join-Path $installRoot "tool-catalogs"
$bundleTarget = Join-Path $bundleParent $BundleId
$catalogDirectory = Join-Path $catalogParent $catalogHash
$catalogTarget = Join-Path $catalogDirectory "catalog.json"
New-Item -ItemType Directory -Path $bundleParent -Force | Out-Null
New-Item -ItemType Directory -Path $catalogDirectory -Force | Out-Null
if (Test-Path -LiteralPath $bundleTarget) {
    $installedHash = (Get-FileHash -LiteralPath (Join-Path $bundleTarget "bin\mcp-server.exe") -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($installedHash -ne $exeHash) { throw "An immutable MCP bundle with different bytes is already installed." }
} else {
    Copy-Item -LiteralPath $resolvedSource -Destination $bundleTarget -Recurse
}
if (Test-Path -LiteralPath $catalogTarget) {
    if ((Get-FileHash -LiteralPath $catalogTarget -Algorithm SHA256).Hash.ToLowerInvariant() -ne $catalogHash) { throw "The immutable MCP catalog identity changed." }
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
foreach ($entry in $entries) { $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($entry[0], $entry[1], $inherit, $propagation, $allow)) }
Set-Acl -LiteralPath $bundleTarget -AclObject $acl
Set-Acl -LiteralPath $catalogDirectory -AclObject $acl

$result = [PSCustomObject]@{ schemaVersion = 1; bundleId = $BundleId; manifestHash = $manifest.manifestHash; catalogPath = $catalogTarget; catalogSha256 = $catalogHash; aclHardened = $true; installed = $true; productionReady = $false }
New-Item -ItemType Directory -Path (Split-Path -Parent $ResultPath) -Force | Out-Null
[IO.File]::WriteAllText(
    $ResultPath,
    ($result | ConvertTo-Json -Compress),
    [Text.UTF8Encoding]::new($false)
)
$result | ConvertTo-Json -Compress
