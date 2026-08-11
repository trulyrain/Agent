[CmdletBinding()]
param(
    [string]$BundleId = "codex-0.146.1-win32-x64",
    [string]$InstallRoot = "$env:ProgramFiles\Ari Runtime Broker\bundles"
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
$bundleRoot = Join-Path $InstallRoot $BundleId
$manifestPath = Join-Path $bundleRoot "bundle-manifest.json"
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) { throw "The installed bundle manifest is unavailable." }
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
foreach ($file in $manifest.files) {
    $candidate = Join-Path $bundleRoot ($file.relativePath.Replace('/', [IO.Path]::DirectorySeparatorChar))
    if (-not (Test-Path -LiteralPath $candidate -PathType Leaf) -or
        (Get-Item -LiteralPath $candidate).Length -ne [long]$file.byteCount -or
        (Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash.ToLowerInvariant() -ne $file.sha256) {
        throw "An installed runtime bundle file failed verification."
    }
}
$acl = Get-Acl -LiteralPath $bundleRoot
$rules = $acl.Access
$writeMask = `
    [Security.AccessControl.FileSystemRights]::WriteData -bor `
    [Security.AccessControl.FileSystemRights]::AppendData -bor `
    [Security.AccessControl.FileSystemRights]::WriteExtendedAttributes -bor `
    [Security.AccessControl.FileSystemRights]::WriteAttributes -bor `
    [Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor `
    [Security.AccessControl.FileSystemRights]::Delete -bor `
    [Security.AccessControl.FileSystemRights]::ChangePermissions -bor `
    [Security.AccessControl.FileSystemRights]::TakeOwnership
$writePrincipals = @($rules | Where-Object {
    $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
    ($_.FileSystemRights -band $writeMask) -ne 0
} | ForEach-Object { $_.IdentityReference.Value })
$expectedWriteSids = @(
    [Security.Principal.NTAccount]::new("BUILTIN\Administrators").Translate([Security.Principal.SecurityIdentifier]).Value,
    [Security.Principal.NTAccount]::new("NT AUTHORITY\SYSTEM").Translate([Security.Principal.SecurityIdentifier]).Value
)
$expectedReadOnlySids = @(
    [Security.Principal.NTAccount]::new("NT AUTHORITY\LOCAL SERVICE").Translate([Security.Principal.SecurityIdentifier]).Value,
    [Security.Principal.NTAccount]::new("NT SERVICE\AriRuntimeBroker").Translate([Security.Principal.SecurityIdentifier]).Value,
    [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
)
$writeSids = @($rules | Where-Object {
    $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
    ($_.FileSystemRights -band $writeMask) -ne 0
} | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } | Sort-Object -Unique)
$readOnlySids = @($rules | Where-Object {
    $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
    ($_.FileSystemRights -band $writeMask) -eq 0 -and
    ($_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::ReadAndExecute) -eq [Security.AccessControl.FileSystemRights]::ReadAndExecute
} | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } | Sort-Object -Unique)
if (-not $acl.AreAccessRulesProtected -or
    @($rules | Where-Object { $_.IsInherited -or $_.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow }).Count -ne 0 -or
    (Compare-Object ($expectedWriteSids | Sort-Object) $writeSids) -or
    (Compare-Object ($expectedReadOnlySids | Sort-Object) $readOnlySids)) {
    throw "The installed runtime bundle ACL is not immutable."
}
[PSCustomObject]@{
    schemaVersion = 1
    bundleId = $manifest.bundleId
    manifestHash = $manifest.manifestHash
    fileCount = $manifest.files.Count
    aclProtected = $acl.AreAccessRulesProtected
    writePrincipals = $writePrincipals
    readExecutePrincipals = @($rules | Where-Object {
        $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
        ($_.FileSystemRights -band $writeMask) -eq 0
    } | ForEach-Object { $_.IdentityReference.Value })
    verified = $true
    runtimeLaunchEnabled = $false
    productionReady = $false
} | ConvertTo-Json -Compress
