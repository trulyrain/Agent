$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot "user-agent-cloud-bootstrap.ps1")

$bootstrap = Import-AriUserAgentCloudBootstrap
try {
    $env:ARI_AGENT_HOST_TOKEN = $bootstrap.AgentHostToken
    $env:ARI_DESKTOP_NOTIFICATION_STATUS_KEY = $bootstrap.DesktopStatusKey
    $launch = @{
        ExternalDesktopNotification = $true
        EnableCodexRuntime = $true
        EnableTerminalRuntime = $true
        EnableGitRuntime = $true
        EnableForgeRuntime = $true
        EnableForgeGitPush = $true
        ProductionWeb = $true
    }
    $healthReceiptPath = Join-Path $bootstrap.RepositoryRoot ".ari-build\windows-runtime-broker\deployment-health-install-result.json"
    if (Test-Path -LiteralPath $healthReceiptPath -PathType Leaf) {
        $healthReceipt = Get-Content -LiteralPath $healthReceiptPath -Raw | ConvertFrom-Json
        $catalogPath = [IO.Path]::GetFullPath([string]$healthReceipt.catalogPath)
        $catalogRoot = [IO.Path]::GetFullPath((Join-Path $env:ProgramFiles "Ari Runtime Broker\tool-catalogs"))
        if ($healthReceipt.schemaVersion -ne 1 -or $healthReceipt.installed -ne $true -or
            $healthReceipt.bundleId -cne "deployment-health-1.0.1-win32-x64" -or
            [string]$healthReceipt.catalogSha256 -notmatch '^[a-f0-9]{64}$' -or
            -not $catalogPath.StartsWith($catalogRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -or
            -not (Test-Path -LiteralPath $catalogPath -PathType Leaf) -or
            (Get-FileHash -LiteralPath $catalogPath -Algorithm SHA256).Hash.ToLowerInvariant() -cne [string]$healthReceipt.catalogSha256) {
            throw "The installed deployment health catalog receipt is invalid."
        }
        $catalog = Get-Content -LiteralPath $catalogPath -Raw | ConvertFrom-Json
        if ($catalog.schemaVersion -ne 1 -or $catalog.catalogId -cne "catalog:deployment-health" -or
            $catalog.commands.Count -ne 1 -or
            $catalog.commands[0].commandRef -cne "server-command:mcp:deployment-health" -or
            $catalog.commands[0].bundleId -cne $healthReceipt.bundleId -or
            $catalog.commands[0].bundleManifestHash -cne $healthReceipt.manifestHash -or
            $catalog.commands[0].enabled -ne $true) {
            throw "The installed deployment health catalog binding is invalid."
        }
        $launch.EnableManagedMcpStdio = $true
        $launch.ManagedMcpCatalogPath = $catalogPath
        $launch.ManagedMcpCatalogSha256 = [string]$healthReceipt.catalogSha256
        $launch.DeploymentHealthWorkspaceRoot = $bootstrap.RepositoryRoot
    }
    & (Join-Path $PSScriptRoot "start-agent-cloud.ps1") @launch
    if ($LASTEXITCODE -ne 0) {
        throw "The user-bound Ari Agent Cloud task exited unexpectedly."
    }
}
finally {
    $env:ARI_AGENT_HOST_TOKEN = $null
    $env:ARI_DESKTOP_NOTIFICATION_STATUS_KEY = $null
    $bootstrap.AgentHostToken = $null
    $bootstrap.DesktopStatusKey = $null
}
