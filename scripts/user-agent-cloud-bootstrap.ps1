Set-StrictMode -Version Latest
Add-Type -AssemblyName System.Security

function Get-AriUserAgentCloudBootstrapPath {
    if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        throw "The local application data directory is unavailable."
    }
    return Join-Path $env:LOCALAPPDATA "Ari\agent-cloud-service\bootstrap.json"
}

function Import-AriUserAgentCloudBootstrap {
    $path = Get-AriUserAgentCloudBootstrapPath
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
        throw "The Ari user-bound service bootstrap is not installed."
    }
    $document = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
    if (
        $document.schemaVersion -ne 1 -or
        [string]::IsNullOrWhiteSpace($document.repositoryRoot) -or
        [string]::IsNullOrWhiteSpace($document.agentHostTokenProtected) -or
        [string]::IsNullOrWhiteSpace($document.desktopStatusKeyProtected)
    ) {
        throw "The Ari user-bound service bootstrap is invalid."
    }
    $repositoryRoot = [IO.Path]::GetFullPath([string]$document.repositoryRoot)
    if (-not (Test-Path -LiteralPath $repositoryRoot -PathType Container)) {
        throw "The Ari repository root in the service bootstrap is unavailable."
    }
    $entropy = [Text.Encoding]::UTF8.GetBytes("Ari.UserAgentCloud.v1")
    try {
        $tokenBytes = [System.Security.Cryptography.ProtectedData]::Unprotect(
            [Convert]::FromBase64String([string]$document.agentHostTokenProtected),
            $entropy,
            [System.Security.Cryptography.DataProtectionScope]::CurrentUser
        )
        $statusBytes = [System.Security.Cryptography.ProtectedData]::Unprotect(
            [Convert]::FromBase64String([string]$document.desktopStatusKeyProtected),
            $entropy,
            [System.Security.Cryptography.DataProtectionScope]::CurrentUser
        )
        $token = [Text.Encoding]::UTF8.GetString($tokenBytes)
        $statusKey = [Text.Encoding]::UTF8.GetString($statusBytes)
        if ($token.Length -lt 32 -or $statusKey.Length -lt 32) {
            throw "The Ari user-bound service bootstrap could not be authenticated."
        }
        return [PSCustomObject]@{
            RepositoryRoot = $repositoryRoot
            AgentHostToken = $token
            DesktopStatusKey = $statusKey
        }
    }
    finally {
        if ($null -ne $tokenBytes) { [Array]::Clear($tokenBytes, 0, $tokenBytes.Length) }
        if ($null -ne $statusBytes) { [Array]::Clear($statusBytes, 0, $statusBytes.Length) }
        [Array]::Clear($entropy, 0, $entropy.Length)
    }
}
