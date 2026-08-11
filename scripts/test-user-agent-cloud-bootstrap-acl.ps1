$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot "user-agent-cloud-bootstrap.ps1")

$path = Get-AriUserAgentCloudBootstrapPath
$directory = Split-Path -Parent $path
if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { exit 2 }
$currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$allowed = @(
    $currentSid,
    [Security.Principal.SecurityIdentifier]::new("S-1-5-18").Value,
    [Security.Principal.SecurityIdentifier]::new("S-1-5-32-544").Value
)
foreach ($target in @($directory, $path)) {
    $acl = Get-Acl -LiteralPath $target
    if (-not $acl.AreAccessRulesProtected) { exit 2 }
    foreach ($rule in $acl.Access) {
        $sid = $rule.IdentityReference.Translate(
            [Security.Principal.SecurityIdentifier]
        ).Value
        if (
            $rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
            $allowed -notcontains $sid
        ) { exit 2 }
    }
}
$bootstrap = Import-AriUserAgentCloudBootstrap
try {
    if ($bootstrap.AgentHostToken.Length -lt 32 -or $bootstrap.DesktopStatusKey.Length -lt 32) {
        exit 2
    }
}
finally {
    $bootstrap.AgentHostToken = $null
    $bootstrap.DesktopStatusKey = $null
}
[PSCustomObject]@{
    schemaVersion = 1
    dpapiScope = "CurrentUser"
    aclProtected = $true
    verified = $true
    secretsProjected = $false
} | ConvertTo-Json -Compress
