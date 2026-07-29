[CmdletBinding()]
param(
    [ValidateRange(0, 23)]
    [int]$ActiveHoursStart = 7,

    [ValidateRange(0, 23)]
    [int]$ActiveHoursEnd = 1,

    [switch]$RestoreDefault,

    [string]$ResultPath = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Assert-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if (-not $principal.IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator
    )) {
        throw "Administrator approval is required to configure Windows Update restart policy."
    }
}

function Remove-PolicyValue {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path,

        [Parameter(Mandatory = $true)]
        [string]$Name
    )

    if (Test-Path -LiteralPath $Path) {
        Remove-ItemProperty `
            -LiteralPath $Path `
            -Name $Name `
            -ErrorAction SilentlyContinue
    }
}

function Read-PolicyValue {
    param(
        [AllowNull()]
        [psobject]$Item,

        [Parameter(Mandatory = $true)]
        [string]$Name
    )

    if ($null -eq $Item) {
        return $null
    }
    $property = $Item.PSObject.Properties[$Name]
    if ($null -eq $property) {
        return $null
    }
    return $property.Value
}

Assert-Administrator

$windowsUpdatePath =
    "HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate"
$automaticUpdatePath = Join-Path $windowsUpdatePath "AU"

if ($RestoreDefault) {
    foreach ($name in @(
        "AUOptions",
        "NoAutoRebootWithLoggedOnUsers",
        "AlwaysAutoRebootAtScheduledTime"
    )) {
        Remove-PolicyValue -Path $automaticUpdatePath -Name $name
    }
    foreach ($name in @(
        "SetActiveHours",
        "ActiveHoursStart",
        "ActiveHoursEnd"
    )) {
        Remove-PolicyValue -Path $windowsUpdatePath -Name $name
    }
}
else {
    New-Item -Path $automaticUpdatePath -Force | Out-Null
    New-ItemProperty `
        -Path $automaticUpdatePath `
        -Name "AUOptions" `
        -PropertyType DWord `
        -Value 4 `
        -Force | Out-Null
    New-ItemProperty `
        -Path $automaticUpdatePath `
        -Name "NoAutoRebootWithLoggedOnUsers" `
        -PropertyType DWord `
        -Value 1 `
        -Force | Out-Null
    New-ItemProperty `
        -Path $automaticUpdatePath `
        -Name "AlwaysAutoRebootAtScheduledTime" `
        -PropertyType DWord `
        -Value 0 `
        -Force | Out-Null
    New-ItemProperty `
        -Path $windowsUpdatePath `
        -Name "SetActiveHours" `
        -PropertyType DWord `
        -Value 1 `
        -Force | Out-Null
    New-ItemProperty `
        -Path $windowsUpdatePath `
        -Name "ActiveHoursStart" `
        -PropertyType DWord `
        -Value $ActiveHoursStart `
        -Force | Out-Null
    New-ItemProperty `
        -Path $windowsUpdatePath `
        -Name "ActiveHoursEnd" `
        -PropertyType DWord `
        -Value $ActiveHoursEnd `
        -Force | Out-Null
}

& "$env:SystemRoot\System32\shutdown.exe" /a 2>$null
$abortExitCode = $LASTEXITCODE

$automaticUpdate = if (Test-Path -LiteralPath $automaticUpdatePath) {
    Get-ItemProperty -LiteralPath $automaticUpdatePath
}
else {
    $null
}
$windowsUpdate = if (Test-Path -LiteralPath $windowsUpdatePath) {
    Get-ItemProperty -LiteralPath $windowsUpdatePath
}
else {
    $null
}

$result = [ordered]@{
    schemaVersion = 1
    configured = -not $RestoreDefault
    auOptions = Read-PolicyValue `
        -Item $automaticUpdate `
        -Name "AUOptions"
    noAutoRebootWithLoggedOnUsers =
        Read-PolicyValue `
            -Item $automaticUpdate `
            -Name "NoAutoRebootWithLoggedOnUsers"
    alwaysAutoRebootAtScheduledTime =
        Read-PolicyValue `
            -Item $automaticUpdate `
            -Name "AlwaysAutoRebootAtScheduledTime"
    setActiveHours = Read-PolicyValue `
        -Item $windowsUpdate `
        -Name "SetActiveHours"
    activeHoursStart = Read-PolicyValue `
        -Item $windowsUpdate `
        -Name "ActiveHoursStart"
    activeHoursEnd = Read-PolicyValue `
        -Item $windowsUpdate `
        -Name "ActiveHoursEnd"
    pendingShutdownAbortExitCode = $abortExitCode
}
$json = $result | ConvertTo-Json -Compress

if (-not [string]::IsNullOrWhiteSpace($ResultPath)) {
    $resolvedResultPath = [System.IO.Path]::GetFullPath($ResultPath)
    $resultDirectory = Split-Path -Parent $resolvedResultPath
    New-Item -ItemType Directory -Path $resultDirectory -Force | Out-Null
    Set-Content `
        -LiteralPath $resolvedResultPath `
        -Value $json `
        -Encoding UTF8
}

Write-Output $json
