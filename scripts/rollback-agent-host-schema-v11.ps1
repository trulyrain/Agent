[CmdletBinding()]
param([string]$AgentHostDb = "")

$ErrorActionPreference = "Stop"
$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
if ([string]::IsNullOrWhiteSpace($AgentHostDb)) { $AgentHostDb = $env:ARI_AGENT_HOST_DB }
if ([string]::IsNullOrWhiteSpace($AgentHostDb)) {
    if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) { throw "The Agent Host database path is unavailable." }
    $AgentHostDb = Join-Path $env:LOCALAPPDATA "Ari\agent-host\ari-agent-host.db"
}
if (-not [System.IO.Path]::IsPathRooted($AgentHostDb)) { $AgentHostDb = Join-Path $repositoryRoot $AgentHostDb }
$AgentHostDb = [System.IO.Path]::GetFullPath($AgentHostDb)
if (-not (Test-Path -LiteralPath $AgentHostDb -PathType Leaf)) { throw "The Agent Host database does not exist." }
$previous = $env:ARI_AGENT_HOST_DB
try {
    Push-Location $repositoryRoot
    $env:ARI_AGENT_HOST_DB = $AgentHostDb
    & npm.cmd run build:agent-host
    if ($LASTEXITCODE -ne 0) { throw "Agent Host build failed." }
    & node ".ari-build/agent-host/schema-upgrade/host-database-v11-rollback-main.js"
    if ($LASTEXITCODE -ne 0) { throw "The offline Agent Host schema v11 rollback failed safely." }
}
finally {
    Pop-Location
    $env:ARI_AGENT_HOST_DB = $previous
}
