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
$acl.PurgeAccessRules($brokerServiceSid)
Set-Acl -LiteralPath $resolvedWorkspace -AclObject $acl

$remaining = @(
    (Get-Acl -LiteralPath $resolvedWorkspace).Access | Where-Object {
        $_.IdentityReference.Translate(
            [Security.Principal.SecurityIdentifier]
        ).Value -eq $brokerServiceSid.Value
    }
).Count
if ($remaining -ne 0) {
    throw "The Runtime Broker workspace ACL could not be removed."
}

[PSCustomObject]@{
    schemaVersion = 1
    serviceName = "AriRuntimeBroker"
    removed = $true
    remainingRules = 0
    runtimeLaunchEnabled = $false
    productionReady = $false
} | ConvertTo-Json -Compress
