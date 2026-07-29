[CmdletBinding()]
param(
    [string]$WorkspaceRoot = "",
    [string]$ResultPath = ""
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$projectRoot = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($WorkspaceRoot)) {
    $userProfile = [System.Environment]::GetFolderPath(
        [System.Environment+SpecialFolder]::UserProfile
    )
    if ([string]::IsNullOrWhiteSpace($userProfile)) {
        throw "The Ari workspace root could not be resolved."
    }
    $WorkspaceRoot = Join-Path $userProfile ".ari\workspaces"
}
if ([string]::IsNullOrWhiteSpace($ResultPath)) {
    $ResultPath = Join-Path $projectRoot ".ari-build\windows-runtime-broker\workspace-acl-install-result.json"
}

$workspaceFullPath = [IO.Path]::GetFullPath($WorkspaceRoot)
$workspaceDrive = [IO.Path]::GetPathRoot($workspaceFullPath)
if (
    [string]::IsNullOrWhiteSpace($workspaceDrive) -or
    $workspaceFullPath.StartsWith("\\", [StringComparison]::Ordinal)
) {
    throw "The Runtime Broker workspace must use a local absolute path."
}

New-Item -ItemType Directory -Path $workspaceFullPath -Force | Out-Null
$resolvedWorkspace = (Resolve-Path -LiteralPath $workspaceFullPath).Path
$workspaceItem = Get-Item -LiteralPath $resolvedWorkspace -Force
if (
    ($workspaceItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq
    [IO.FileAttributes]::ReparsePoint
) {
    throw "The Runtime Broker workspace root must not be a reparse point."
}

$brokerServiceSid = [Security.Principal.NTAccount]::new(
    "NT SERVICE\AriRuntimeBroker"
).Translate([Security.Principal.SecurityIdentifier])
$inherit =
    [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor
    [Security.AccessControl.InheritanceFlags]::ObjectInherit
$rule = [Security.AccessControl.FileSystemAccessRule]::new(
    $brokerServiceSid,
    [Security.AccessControl.FileSystemRights]::ReadAndExecute,
    $inherit,
    [Security.AccessControl.PropagationFlags]::None,
    [Security.AccessControl.AccessControlType]::Allow
)
$acl = Get-Acl -LiteralPath $resolvedWorkspace
$acl.SetAccessRule($rule)
Set-Acl -LiteralPath $resolvedWorkspace -AclObject $acl

$verifiedAcl = Get-Acl -LiteralPath $resolvedWorkspace
$verified = @(
    $verifiedAcl.Access | Where-Object {
        $_.AccessControlType -eq
            [Security.AccessControl.AccessControlType]::Allow -and
        $_.IdentityReference.Translate(
            [Security.Principal.SecurityIdentifier]
        ).Value -eq $brokerServiceSid.Value -and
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
if (-not $verified) {
    throw "The Runtime Broker workspace ACL could not be verified."
}

$resultDirectory = Split-Path -Parent $ResultPath
New-Item -ItemType Directory -Path $resultDirectory -Force | Out-Null
$sha256 = [Security.Cryptography.SHA256]::Create()
try {
    $workspaceHash = (
        [BitConverter]::ToString(
            $sha256.ComputeHash(
                [Text.Encoding]::UTF8.GetBytes($resolvedWorkspace)
            )
        )
    ).Replace("-", "").ToLowerInvariant()
}
finally {
    $sha256.Dispose()
}
[PSCustomObject]@{
    schemaVersion = 1
    serviceName = "AriRuntimeBroker"
    workspaceHash = $workspaceHash
    access = "read-execute"
    containerInherit = $true
    objectInherit = $true
    verified = $true
    runtimeLaunchEnabled = $false
    productionReady = $false
} | ConvertTo-Json -Compress | Set-Content -LiteralPath $ResultPath -Encoding utf8
