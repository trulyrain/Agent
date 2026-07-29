[CmdletBinding()]
param(
    [string]$WorkspaceRoot = ""
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

if ([string]::IsNullOrWhiteSpace($WorkspaceRoot)) {
    $userProfile = [System.Environment]::GetFolderPath(
        [System.Environment+SpecialFolder]::UserProfile
    )
    if ([string]::IsNullOrWhiteSpace($userProfile)) {
        throw "The Ari workspace root could not be resolved."
    }
    $WorkspaceRoot = Join-Path $userProfile ".ari\workspaces"
}
$resolvedWorkspace = (Resolve-Path -LiteralPath $WorkspaceRoot).Path
$brokerServiceSid = [Security.Principal.NTAccount]::new(
    "NT SERVICE\AriRuntimeBroker"
).Translate([Security.Principal.SecurityIdentifier])
$acl = Get-Acl -LiteralPath $resolvedWorkspace
$verified = @(
    $acl.Access | Where-Object {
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
    throw "The Runtime Broker workspace ACL is not installed."
}

[PSCustomObject]@{
    schemaVersion = 1
    serviceName = "AriRuntimeBroker"
    access = "read-execute"
    containerInherit = $true
    objectInherit = $true
    verified = $true
    runtimeLaunchEnabled = $false
    productionReady = $false
} | ConvertTo-Json -Compress
