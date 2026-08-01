$ErrorActionPreference = "Stop"

function Deny-KeyAcl {
    [Console]::Error.WriteLine(
        '{"schemaVersion":1,"aclRestricted":false}'
    )
    exit 1
}

$keyPath = $env:ARI_REMOTE_TLS_KEY_PATH
if ([string]::IsNullOrWhiteSpace($keyPath)) {
    Deny-KeyAcl
}

try {
    if (-not (Test-Path -LiteralPath $keyPath -PathType Leaf)) {
        Deny-KeyAcl
    }
    $acl = Get-Acl -LiteralPath $keyPath
    $forbiddenSids = [System.Collections.Generic.HashSet[string]]::new(
        [System.StringComparer]::Ordinal
    )
    @(
        "S-1-1-0",
        "S-1-5-7",
        "S-1-5-11",
        "S-1-5-32-545",
        "S-1-5-32-546"
    ) | ForEach-Object { [void]$forbiddenSids.Add($_) }
    foreach ($rule in $acl.Access) {
        if (
            $rule.AccessControlType -ne
                [System.Security.AccessControl.AccessControlType]::Allow
        ) {
            continue
        }
        try {
            $sid = $rule.IdentityReference.Translate(
                [System.Security.Principal.SecurityIdentifier]
            ).Value
        }
        catch {
            Deny-KeyAcl
        }
        $canRead = (
            $rule.FileSystemRights -band
                [System.Security.AccessControl.FileSystemRights]::ReadData
        ) -ne 0
        if ($canRead -and $forbiddenSids.Contains($sid)) {
            Deny-KeyAcl
        }
    }
}
catch {
    Deny-KeyAcl
}

[Console]::Out.WriteLine(
    '{"schemaVersion":1,"aclRestricted":true}'
)
