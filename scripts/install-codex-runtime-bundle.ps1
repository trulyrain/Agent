[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[a-fA-F0-9]{64}$')]
    [string]$ExpectedManifestHash,
    [string]$BundleId = "codex-0.146.1-win32-x64",
    [string]$SourceRoot,
    [string]$InstallRoot = "$env:ProgramFiles\Ari Runtime Broker\bundles",
    [string]$ResultPath
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$projectRoot = Split-Path -Parent $PSScriptRoot
if (-not $SourceRoot) { $SourceRoot = Join-Path $projectRoot ".ari-build\runtime-bundles\$BundleId" }
if (-not $ResultPath) { $ResultPath = Join-Path $projectRoot ".ari-build\windows-runtime-broker\bundle-install-result.json" }
$staging = $null
function Get-StrictRelativeChildPath([string]$Root, [string]$Candidate) {
    $rootFull = [IO.Path]::GetFullPath($Root).TrimEnd([IO.Path]::DirectorySeparatorChar)
    $candidateFull = [IO.Path]::GetFullPath($Candidate)
    $prefix = $rootFull + [IO.Path]::DirectorySeparatorChar
    if (-not $candidateFull.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { throw "The path leaves its expected root." }
    return $candidateFull.Substring($prefix.Length)
}
trap {
    $originalError = $_.Exception.Message
    if ($staging -and (Test-Path -LiteralPath $staging -PathType Container)) {
        try {
            $resolvedStaging = (Resolve-Path -LiteralPath $staging).Path
            $resolvedInstall = (Resolve-Path -LiteralPath $InstallRoot).Path
            $relativeStaging = Get-StrictRelativeChildPath $resolvedInstall $resolvedStaging
            if ($relativeStaging -match '^\.staging-[a-f0-9]{32}$' -and -not $relativeStaging.Contains([IO.Path]::DirectorySeparatorChar)) {
                Remove-Item -LiteralPath $resolvedStaging -Recurse -Force
            }
        } catch {
            # Preserve the original error and leave unexpected paths untouched.
        }
    }
    $resultDirectory = Split-Path -Parent $ResultPath
    New-Item -ItemType Directory -Path $resultDirectory -Force -ErrorAction SilentlyContinue | Out-Null
    [PSCustomObject]@{
        schemaVersion = 1
        bundleId = $BundleId
        installed = $false
        productionReady = $false
        error = $originalError
    } | ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8 -ErrorAction SilentlyContinue
    [Console]::Error.WriteLine("Codex runtime bundle installation failed. See: $ResultPath")
    exit 1
}

function Get-LowerSha256([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-CanonicalManifestPayload([object]$Manifest) {
    $fileJson = @()
    foreach ($file in $Manifest.files) {
        $fileJson += ('{{"byteCount":{0},"relativePath":"{1}","sha256":"{2}"}}' -f `
            ([long]$file.byteCount), $file.relativePath, $file.sha256.ToLowerInvariant())
    }
    return ('{{"architecture":"{0}","bundleId":"{1}","entrypointRelativePath":"{2}","files":[{3}],"packageName":"{4}","packageVersion":"{5}","platform":"{6}","runtimeKind":"{7}","schemaVersion":{8},"totalByteCount":{9}}}' -f `
        $Manifest.architecture, $Manifest.bundleId, $Manifest.entrypointRelativePath,
        ($fileJson -join ','), $Manifest.packageName, $Manifest.packageVersion,
        $Manifest.platform, $Manifest.runtimeKind, ([int]$Manifest.schemaVersion),
        ([long]$Manifest.totalByteCount))
}

function Get-TextSha256([string]$Value) {
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes($Value)
        try { return ([BitConverter]::ToString($algorithm.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant() }
        finally { [Array]::Clear($bytes, 0, $bytes.Length) }
    } finally { $algorithm.Dispose() }
}

function Assert-SafeRelativePath([string]$RelativePath) {
    if ($RelativePath -notmatch '^[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*$') { throw "The bundle contains an invalid relative path." }
    foreach ($segment in $RelativePath.Split('/')) {
        if ($segment -eq '.' -or $segment -eq '..') { throw "The bundle contains an invalid relative path." }
    }
}

function Assert-NoReparsePath([string]$Root, [string]$Candidate) {
    $relative = Get-StrictRelativeChildPath $Root $Candidate
    $current = $Root
    foreach ($segment in $relative.Split([IO.Path]::DirectorySeparatorChar)) {
        $current = Join-Path $current $segment
        $item = Get-Item -LiteralPath $current -Force
        if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw "The bundle contains a reparse point." }
    }
}

$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw "Administrator elevation is required to install a runtime bundle." }
if ($BundleId -notmatch '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$') { throw "The bundle identifier is invalid." }
$ExpectedManifestHash = $ExpectedManifestHash.ToLowerInvariant()

$resolvedProject = (Resolve-Path -LiteralPath $projectRoot).Path
$resolvedSource = (Resolve-Path -LiteralPath $SourceRoot).Path
$allowedSourceRoot = Join-Path $resolvedProject ".ari-build\runtime-bundles"
if (-not $resolvedSource.StartsWith($allowedSourceRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw "The bundle source is outside the verified build root." }
$sourceItem = Get-Item -LiteralPath $resolvedSource -Force
if (($sourceItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw "The bundle source cannot be a reparse point." }

$manifestPath = Join-Path $resolvedSource "bundle-manifest.json"
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) { throw "The bundle manifest is missing." }
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
if ($manifest.schemaVersion -ne 1 -or $manifest.bundleId -ne $BundleId -or
    $manifest.runtimeKind -ne 'codex-jsonl' -or $manifest.platform -ne 'win32' -or
    $manifest.architecture -notin @('x64', 'arm64') -or $manifest.packageName -ne '@openai/codex' -or
    $manifest.packageVersion -notmatch '^[0-9A-Za-z][0-9A-Za-z.+_-]{0,79}$' -or
    $manifest.manifestHash -notmatch '^[a-f0-9]{64}$' -or $manifest.files.Count -lt 1 -or $manifest.files.Count -gt 32) {
    throw "The bundle manifest shape is invalid."
}
Assert-SafeRelativePath $manifest.entrypointRelativePath
$seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
$previous = $null
$totalBytes = [long]0
foreach ($file in $manifest.files) {
    Assert-SafeRelativePath $file.relativePath
    if ($file.sha256 -notmatch '^[a-f0-9]{64}$' -or [long]$file.byteCount -lt 1 -or [long]$file.byteCount -gt 536870912) { throw "The bundle file identity is invalid." }
    if (-not $seen.Add([string]$file.relativePath) -or ($previous -and [StringComparer]::Ordinal.Compare($previous, [string]$file.relativePath) -ge 0)) { throw "The bundle file list is not uniquely sorted." }
    $previous = [string]$file.relativePath
    $totalBytes += [long]$file.byteCount
}
if (-not $seen.Contains([string]$manifest.entrypointRelativePath) -or $totalBytes -ne [long]$manifest.totalByteCount -or $totalBytes -gt 1073741824) { throw "The bundle manifest totals are invalid." }
$calculatedManifestHash = Get-TextSha256 (Get-CanonicalManifestPayload $manifest)
if ($calculatedManifestHash -ne $ExpectedManifestHash -or $manifest.manifestHash -ne $ExpectedManifestHash) { throw "The bundle manifest hash does not match the approved value." }

foreach ($file in $manifest.files) {
    $sourceFile = Join-Path $resolvedSource ($file.relativePath.Replace('/', [IO.Path]::DirectorySeparatorChar))
    $resolvedFile = (Resolve-Path -LiteralPath $sourceFile).Path
    Assert-NoReparsePath $resolvedSource $resolvedFile
    $metadata = Get-Item -LiteralPath $resolvedFile
    if ($metadata.Length -ne [long]$file.byteCount -or (Get-LowerSha256 $resolvedFile) -ne $file.sha256) { throw "A source bundle file does not match its manifest." }
}

New-Item -ItemType Directory -Path $InstallRoot -Force | Out-Null
$resolvedInstall = (Resolve-Path -LiteralPath $InstallRoot).Path
$programFilesRoot = (Resolve-Path -LiteralPath $env:ProgramFiles).Path
if (-not $resolvedInstall.StartsWith($programFilesRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw "The runtime bundle install root must stay under Program Files." }
$finalRoot = Join-Path $resolvedInstall $BundleId
$staging = Join-Path $resolvedInstall (".staging-{0}" -f [Guid]::NewGuid().ToString('N'))
if (Test-Path -LiteralPath $finalRoot) { throw "The immutable runtime bundle already exists; it will not be overwritten." }
New-Item -ItemType Directory -Path $staging | Out-Null
foreach ($file in $manifest.files) {
    $sourceFile = Join-Path $resolvedSource ($file.relativePath.Replace('/', [IO.Path]::DirectorySeparatorChar))
    $destination = Join-Path $staging ($file.relativePath.Replace('/', [IO.Path]::DirectorySeparatorChar))
    New-Item -ItemType Directory -Path (Split-Path -Parent $destination) -Force | Out-Null
    Copy-Item -LiteralPath $sourceFile -Destination $destination
    if ((Get-Item -LiteralPath $destination).Length -ne [long]$file.byteCount -or (Get-LowerSha256 $destination) -ne $file.sha256) { throw "A staged bundle file does not match its manifest." }
}
Copy-Item -LiteralPath $manifestPath -Destination (Join-Path $staging "bundle-manifest.json")

$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
$propagation = [Security.AccessControl.PropagationFlags]::None
$allow = [Security.AccessControl.AccessControlType]::Allow
$hostSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$entries = @(
    @([Security.Principal.NTAccount]::new("BUILTIN\Administrators").Translate([Security.Principal.SecurityIdentifier]), [Security.AccessControl.FileSystemRights]::FullControl),
    @([Security.Principal.NTAccount]::new("NT AUTHORITY\SYSTEM").Translate([Security.Principal.SecurityIdentifier]), [Security.AccessControl.FileSystemRights]::FullControl),
    @([Security.Principal.NTAccount]::new("NT AUTHORITY\LOCAL SERVICE").Translate([Security.Principal.SecurityIdentifier]), [Security.AccessControl.FileSystemRights]::ReadAndExecute),
    @([Security.Principal.NTAccount]::new("NT SERVICE\AriRuntimeBroker").Translate([Security.Principal.SecurityIdentifier]), [Security.AccessControl.FileSystemRights]::ReadAndExecute),
    @($hostSid, [Security.AccessControl.FileSystemRights]::ReadAndExecute)
)
foreach ($entry in $entries) { $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($entry[0], $entry[1], $inherit, $propagation, $allow)) }
Set-Acl -LiteralPath $staging -AclObject $acl
Move-Item -LiteralPath $staging -Destination $finalRoot
$staging = $null

foreach ($file in $manifest.files) {
    $installedFile = Join-Path $finalRoot ($file.relativePath.Replace('/', [IO.Path]::DirectorySeparatorChar))
    if ((Get-Item -LiteralPath $installedFile).Length -ne [long]$file.byteCount -or (Get-LowerSha256 $installedFile) -ne $file.sha256) { throw "An installed bundle file does not match its manifest." }
}
$resultDirectory = Split-Path -Parent $ResultPath
New-Item -ItemType Directory -Path $resultDirectory -Force | Out-Null
[PSCustomObject]@{
    schemaVersion = 1
    bundleId = $BundleId
    manifestHash = $ExpectedManifestHash
    fileCount = $manifest.files.Count
    totalByteCount = [long]$manifest.totalByteCount
    aclHardened = $true
    installed = $true
    runtimeLaunchEnabled = $false
    productionReady = $false
} | ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
