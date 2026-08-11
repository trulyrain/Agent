[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$RepositoryRoot,

    [string]$ResultPath = ""
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$projectRoot = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($ResultPath)) {
    $ResultPath = Join-Path $projectRoot ".ari-build\windows-runtime-broker\deployment-health-workspace-acl-install-result.json"
}
$root = [IO.Path]::GetFullPath($RepositoryRoot)
if ($root.StartsWith("\\", [StringComparison]::Ordinal) -or
    -not (Test-Path -LiteralPath $root -PathType Container)) {
    throw "The deployment health repository must be an existing local directory."
}
$rootItem = Get-Item -LiteralPath $root -Force
if (($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "The deployment health repository root must not be a reparse point."
}
$gitDirectory = Join-Path $root ".git"
if (-not (Test-Path -LiteralPath $gitDirectory -PathType Container)) {
    throw "The deployment health repository requires a direct .git directory."
}
$gitItem = Get-Item -LiteralPath $gitDirectory -Force
if (($gitItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "The deployment health .git directory must not be a reparse point."
}
$headPath = Join-Path $gitDirectory "HEAD"
$head = (Get-Content -LiteralPath $headPath -Raw).Trim()
$referencePath = $null
if ($head.StartsWith("ref: ", [StringComparison]::Ordinal)) {
    $reference = $head.Substring(5)
    if ($reference -notmatch '^refs/[A-Za-z0-9._/-]+$' -or
        $reference.Contains("..") -or $reference.Contains("\")) {
        throw "The deployment health Git reference is invalid."
    }
    $referencePath = Join-Path $gitDirectory ($reference.Replace('/', [IO.Path]::DirectorySeparatorChar))
}
elseif ($head -notmatch '^[a-f0-9]{40}$') {
    throw "The deployment health Git HEAD is invalid."
}
$packedRefsPath = Join-Path $gitDirectory "packed-refs"
if ($null -ne $referencePath -and
    -not (Test-Path -LiteralPath $referencePath -PathType Leaf) -and
    -not (Test-Path -LiteralPath $packedRefsPath -PathType Leaf)) {
    throw "The deployment health Git reference cannot be resolved."
}

$serviceSid = [Security.Principal.NTAccount]::new(
    "NT SERVICE\AriRuntimeBroker"
).Translate([Security.Principal.SecurityIdentifier])
$directoryRights =
    [Security.AccessControl.FileSystemRights]::Traverse -bor
    [Security.AccessControl.FileSystemRights]::ReadAttributes -bor
    [Security.AccessControl.FileSystemRights]::ReadExtendedAttributes -bor
    [Security.AccessControl.FileSystemRights]::ReadPermissions -bor
    [Security.AccessControl.FileSystemRights]::Synchronize
$fileRights =
    [Security.AccessControl.FileSystemRights]::ReadData -bor
    [Security.AccessControl.FileSystemRights]::ReadAttributes -bor
    [Security.AccessControl.FileSystemRights]::ReadExtendedAttributes -bor
    [Security.AccessControl.FileSystemRights]::ReadPermissions -bor
    [Security.AccessControl.FileSystemRights]::Synchronize

function Add-MinimalRule {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][Security.AccessControl.FileSystemRights]$Rights
    )
    $acl = Get-Acl -LiteralPath $Path
    $rule = [Security.AccessControl.FileSystemAccessRule]::new(
        $serviceSid,
        $Rights,
        [Security.AccessControl.InheritanceFlags]::None,
        [Security.AccessControl.PropagationFlags]::None,
        [Security.AccessControl.AccessControlType]::Allow
    )
    $acl.SetAccessRule($rule)
    Set-Acl -LiteralPath $Path -AclObject $acl
}

$directories = [System.Collections.Generic.List[string]]::new()
$directories.Add($root)
$directories.Add($gitDirectory)
if ($null -ne $referencePath) {
    $cursor = Split-Path -Parent $referencePath
    while ($cursor.StartsWith($gitDirectory + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
        $directories.Add($cursor)
        if ($cursor -eq $gitDirectory) { break }
        $cursor = Split-Path -Parent $cursor
    }
}
$directories = @($directories | Sort-Object -Unique)
foreach ($directory in $directories) {
    Add-MinimalRule -Path $directory -Rights $directoryRights
}
$files = [System.Collections.Generic.List[string]]::new()
$files.Add($headPath)
if ($null -ne $referencePath -and (Test-Path -LiteralPath $referencePath -PathType Leaf)) {
    $files.Add($referencePath)
}
if (Test-Path -LiteralPath $packedRefsPath -PathType Leaf) {
    $files.Add($packedRefsPath)
}
foreach ($file in @($files | Sort-Object -Unique)) {
    Add-MinimalRule -Path $file -Rights $fileRights
}

function Test-Rule {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][Security.AccessControl.FileSystemRights]$Rights
    )
    return @(
        (Get-Acl -LiteralPath $Path).Access | Where-Object {
            $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
            $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -eq $serviceSid.Value -and
            ($_.FileSystemRights -band $Rights) -eq $Rights -and
            $_.InheritanceFlags -eq [Security.AccessControl.InheritanceFlags]::None
        }
    ).Count -gt 0
}
$verified =
    @($directories | Where-Object { -not (Test-Rule -Path $_ -Rights $directoryRights) }).Count -eq 0 -and
    @($files | Where-Object { -not (Test-Rule -Path $_ -Rights $fileRights) }).Count -eq 0
if (-not $verified) {
    throw "The deployment health minimal Git ACL could not be verified."
}

$hash = [Security.Cryptography.SHA256]::Create()
try {
    $repositoryHash = (
        [BitConverter]::ToString(
            $hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($root))
        )
    ).Replace("-", "").ToLowerInvariant()
}
finally {
    $hash.Dispose()
}
$resultDirectory = Split-Path -Parent $ResultPath
New-Item -ItemType Directory -Path $resultDirectory -Force | Out-Null
[PSCustomObject]@{
    schemaVersion = 1
    serviceName = "AriRuntimeBroker"
    repositoryHash = $repositoryHash
    directoryRuleCount = $directories.Count
    fileRuleCount = $files.Count
    sourceTreeReadable = $false
    inheritable = $false
    verified = $true
    productionReady = $false
} | ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
