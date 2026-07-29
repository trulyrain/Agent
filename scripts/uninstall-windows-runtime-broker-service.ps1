[CmdletBinding()]
param(
    [string]$InstallDirectory = "$env:ProgramFiles\Ari Runtime Broker"
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
$serviceName = "AriRuntimeBroker"
$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "Administrator elevation is required to uninstall the Runtime Broker service."
}
$service = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
if ($service) {
    if ($service.Status -ne [ServiceProcess.ServiceControllerStatus]::Stopped) {
        Stop-Service -Name $serviceName -Force
        $service.WaitForStatus([ServiceProcess.ServiceControllerStatus]::Stopped, [TimeSpan]::FromSeconds(15))
    }
    & sc.exe delete $serviceName | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "The Runtime Broker service could not be deleted." }
}
if (Test-Path -LiteralPath $InstallDirectory -PathType Container) {
    $resolved = (Resolve-Path -LiteralPath $InstallDirectory).Path
    $programFilesRoot = (Resolve-Path -LiteralPath $env:ProgramFiles).Path
    if ($resolved -ne (Join-Path $programFilesRoot "Ari Runtime Broker")) {
        throw "Refusing to remove an unexpected install directory."
    }
    $binary = Join-Path $resolved "ari-windows-runtime-broker-service.exe"
    if (Test-Path -LiteralPath $binary -PathType Leaf) { Remove-Item -LiteralPath $binary -Force }
    if (-not (Get-ChildItem -LiteralPath $resolved -Force | Select-Object -First 1)) {
        Remove-Item -LiteralPath $resolved -Force
    }
}

