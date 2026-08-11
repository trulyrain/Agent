[CmdletBinding()]
param([string]$WebOrigin = "http://127.0.0.1:3100")

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
$origin = [Uri]$WebOrigin
if ($origin.Scheme -cne "http" -or $origin.Host -notin @("127.0.0.1", "localhost", "::1") -or
    -not [string]::IsNullOrEmpty($origin.AbsolutePath.Trim('/'))) {
    throw "Deployment health activation requires an exact loopback HTTP origin."
}
$headers = @{ Origin = $origin.GetLeftPart([UriPartial]::Authority) }
$contentType = "application/json"
$toolId = "mcp:deployment-health"
$commandRef = "server-command:mcp:deployment-health"
$operation = "deployment.health.run"
$now = [DateTime]::UtcNow.ToString(
    "yyyy-MM-dd'T'HH:mm:ss.fff'Z'",
    [Globalization.CultureInfo]::InvariantCulture
)

function Get-OptionalProperty {
    param(
        [Parameter(Mandatory = $true)]$InputObject,
        [Parameter(Mandatory = $true)][string]$Name
    )
    $property = $InputObject.PSObject.Properties[$Name]
    if ($null -eq $property) { return $null }
    return $property.Value
}

$capabilityResponse = Invoke-RestMethod -Method Get -Uri "$WebOrigin/api/agent-studio/capabilities" -Headers $headers
$capabilityRegistry = Get-OptionalProperty -InputObject $capabilityResponse -Name "registry"
$expectedCapabilityRevision = if ($null -eq $capabilityRegistry) { 0 } else { [int]$capabilityRegistry.revision }
$existingTool = if ($null -eq $capabilityRegistry) { $null } else {
    @($capabilityRegistry.tools | Where-Object { $_.toolId -ceq $toolId }) | Select-Object -First 1
}
$toolBody = @{
    idempotencyKey = "deployment-health-capability:$([Guid]::NewGuid())"
    expectedRevision = $expectedCapabilityRevision
    tool = @{
        toolId = $toolId
        displayName = "Deployment Health Runner"
        kind = "mcp"
        commandRef = $commandRef
        networkOrigins = @()
        risk = "R2"
        enabled = $true
        createdAt = if ($null -eq $existingTool) { $now } else { [string]$existingTool.createdAt }
        updatedAt = $now
    }
} | ConvertTo-Json -Depth 6 -Compress
$capabilityMutation = Invoke-RestMethod -Method Post -Uri "$WebOrigin/api/agent-studio/capabilities/tools" -Headers $headers -ContentType $contentType -Body $toolBody
$capabilityRegistry = $capabilityMutation.registry
if ($null -eq $capabilityRegistry -or
    @($capabilityRegistry.tools | Where-Object { $_.toolId -ceq $toolId -and $_.risk -ceq "R2" -and $_.commandRef -ceq $commandRef }).Count -ne 1) {
    throw "Deployment health capability registration did not settle exactly."
}

$runtimeResponse = Invoke-RestMethod -Method Get -Uri "$WebOrigin/api/agent-studio/tool-runtimes" -Headers $headers
$runtimeRegistry = Get-OptionalProperty -InputObject $runtimeResponse -Name "registry"
$expectedRuntimeRegistryRevision = if ($null -eq $runtimeRegistry) { 0 } else { [int]$runtimeRegistry.revision }
$runtimeBody = @{
    idempotencyKey = "deployment-health-runtime:$([Guid]::NewGuid())"
    expectedRevision = $expectedRuntimeRegistryRevision
    profile = @{
        toolId = $toolId
        capabilityRegistryRevision = [int]$capabilityRegistry.revision
        adapterKind = "mcp-stdio"
        commandRef = $commandRef
        credentialSlotIds = @()
        operationAllowlist = @($operation)
        workspaceAccess = "read"
        approvalPolicy = "always"
        enabled = $true
    }
    updatedAt = $now
} | ConvertTo-Json -Depth 6 -Compress
$runtimeMutation = Invoke-RestMethod -Method Post -Uri "$WebOrigin/api/agent-studio/tool-runtimes" -Headers $headers -ContentType $contentType -Body $runtimeBody
$runtimeRegistry = $runtimeMutation.registry
$runtime = @($runtimeRegistry.runtimes | Where-Object { $_.toolId -ceq $toolId }) | Select-Object -First 1
if ($null -eq $runtime -or $runtime.approvalPolicy -cne "always" -or
    $runtime.workspaceAccess -cne "read" -or
    @($runtime.operationAllowlist).Count -ne 1 -or
    $runtime.operationAllowlist[0] -cne $operation) {
    throw "Deployment health runtime registration did not settle exactly."
}

$probeBody = @{
    idempotencyKey = "deployment-health-probe:$([Guid]::NewGuid())"
    toolId = $toolId
    expectedRegistryRevision = [int]$runtimeRegistry.revision
    expectedRuntimeRevision = [int]$runtime.runtimeRevision
    timestamp = [DateTime]::UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [Globalization.CultureInfo]::InvariantCulture)
} | ConvertTo-Json -Depth 4 -Compress
$probeMutation = Invoke-RestMethod -Method Post -Uri "$WebOrigin/api/agent-studio/tool-runtimes/probe" -Headers $headers -ContentType $contentType -Body $probeBody
$runtimeRegistry = $probeMutation.registry
$runtime = @($runtimeRegistry.runtimes | Where-Object { $_.toolId -ceq $toolId }) | Select-Object -First 1
if ($null -eq $runtime -or $runtime.state -cne "probed" -or $runtime.stateCode -cne "probe_succeeded") {
    throw "Deployment health runtime probe did not pass."
}

$activateBody = @{
    idempotencyKey = "deployment-health-activate:$([Guid]::NewGuid())"
    toolId = $toolId
    expectedRegistryRevision = [int]$runtimeRegistry.revision
    expectedRuntimeRevision = [int]$runtime.runtimeRevision
    timestamp = [DateTime]::UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [Globalization.CultureInfo]::InvariantCulture)
} | ConvertTo-Json -Depth 4 -Compress
$activateMutation = Invoke-RestMethod -Method Post -Uri "$WebOrigin/api/agent-studio/tool-runtimes/activate" -Headers $headers -ContentType $contentType -Body $activateBody
$runtime = @($activateMutation.registry.runtimes | Where-Object { $_.toolId -ceq $toolId }) | Select-Object -First 1
if ($null -eq $runtime -or $runtime.state -cne "ready" -or $runtime.dispatchReady -ne $true) {
    throw "Deployment health runtime activation did not become dispatch-ready."
}

[PSCustomObject]@{
    schemaVersion = 1
    toolId = $toolId
    risk = "R2"
    approvalPolicy = "always"
    workspaceAccess = "read"
    operation = $operation
    capabilityRegistryRevision = [int]$capabilityRegistry.revision
    runtimeRegistryRevision = [int]$activateMutation.registry.revision
    runtimeRevision = [int]$runtime.runtimeRevision
    probe = "passed"
    dispatchReady = $true
    externalProviderCalls = 0
    externalForgeMutations = 0
} | ConvertTo-Json -Compress
