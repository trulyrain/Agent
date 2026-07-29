[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$projectRoot = Split-Path -Parent $PSScriptRoot
$buildScript = Join-Path $PSScriptRoot "build-windows-conpty-job-canary.ps1"
$output = Join-Path $projectRoot ".ari-build\windows-runtime-broker\ari-windows-conpty-job-canary.exe"

$buildOutput = & $buildScript
if ($LASTEXITCODE -ne 0) {
    throw "The native ConPTY Job canary build did not complete successfully."
}
$buildReceiptLine = @($buildOutput) |
    Where-Object { $_ -is [string] -and $_.StartsWith("{") } |
    Select-Object -Last 1
if (-not $buildReceiptLine) {
    throw "The native ConPTY Job canary build receipt is missing."
}
$buildReceipt = $buildReceiptLine | ConvertFrom-Json
if (
    $buildReceipt.schemaVersion -ne 1 -or
    $buildReceipt.installed -ne $false -or
    $buildReceipt.runtimeLaunchEnabled -ne $false -or
    $buildReceipt.productionReady -ne $false
) {
    throw "The native ConPTY Job canary build receipt is invalid."
}

$canaryOutput = & $output
if ($LASTEXITCODE -ne 0) {
    throw "The native ConPTY Job canary failed with exit code $LASTEXITCODE."
}
$receipt = $canaryOutput | ConvertFrom-Json
if (
    $receipt.schemaVersion -ne 1 -or
    $receipt.conptyCreated -ne $true -or
    $receipt.creationTimeJobBindingVerified -ne $true -or
    $receipt.inputVerified -ne $true -or
    $receipt.resizeVerified -ne $true -or
    $receipt.boundedOutputVerified -ne $true -or
    $receipt.treeEmptyVerified -ne $true -or
    $receipt.fixedSyntheticChild -ne $true -or
    $receipt.isolatedTemporaryWorkspace -ne $true -or
    $receipt.runtimeLaunchEnabled -ne $false -or
    $receipt.productionReady -ne $false
) {
    throw "The native ConPTY Job canary receipt is invalid."
}

$receipt | ConvertTo-Json -Compress
