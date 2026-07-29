param(
    [Parameter(Mandatory = $true)]
    [ValidateRange(1, 2147483647)]
    [int]$ExpectedAgentHostPid
)

$ErrorActionPreference = "Stop"
$serviceName = "AriRuntimeBroker"
$expectedEntryPoint = [System.IO.Path]::GetFullPath(
    (Join-Path $PSScriptRoot "..\.ari-build\agent-host\main.js")
)
$serviceStopped = $false

try {
    $service = Get-Service -Name $serviceName
    Stop-Service -Name $serviceName -Force
    $service.WaitForStatus(
        [System.ServiceProcess.ServiceControllerStatus]::Stopped,
        [TimeSpan]::FromSeconds(20)
    )
    $serviceStopped = $true

    $hostProcess = Get-CimInstance Win32_Process -Filter "ProcessId=$ExpectedAgentHostPid"
    if ($null -eq $hostProcess) {
        throw "The expected Agent Host process is no longer present."
    }
    $absoluteEntryPointMatched = (
        -not [string]::IsNullOrWhiteSpace($hostProcess.CommandLine) -and
        $hostProcess.CommandLine.IndexOf(
            $expectedEntryPoint,
            [System.StringComparison]::OrdinalIgnoreCase
        ) -ge 0
    )
    $launcherRelativeEntryPointMatched = (
        -not [string]::IsNullOrWhiteSpace($hostProcess.CommandLine) -and
        $hostProcess.CommandLine -match
            '^\s*"[^"]*\\node\.exe"\s+\.ari-build[\\/]agent-host[\\/]main\.js\s*$'
    )
    if (-not ($absoluteEntryPointMatched -or $launcherRelativeEntryPointMatched)) {
        throw "The expected PID does not match the Ari Agent Host entry point."
    }
    $listenerOwners = @(
        Get-NetTCPConnection -LocalPort 3210 -State Listen -ErrorAction SilentlyContinue |
            Select-Object -ExpandProperty OwningProcess
    )
    if ($listenerOwners.Count -ne 1 -or $listenerOwners[0] -ne $ExpectedAgentHostPid) {
        throw "The expected Agent Host does not exclusively own the private port."
    }

    Stop-Process -Id $ExpectedAgentHostPid -Force
    Wait-Process -Id $ExpectedAgentHostPid -Timeout 10 -ErrorAction SilentlyContinue
}
finally {
    if ($serviceStopped) {
        Start-Service -Name $serviceName
        (Get-Service -Name $serviceName).WaitForStatus(
            [System.ServiceProcess.ServiceControllerStatus]::Running,
            [TimeSpan]::FromSeconds(20)
        )
    }
}

$runningService = Get-CimInstance Win32_Service -Filter "Name='$serviceName'"
if ($runningService.State -ne "Running" -or $runningService.ProcessId -le 0) {
    throw "Ari Runtime Broker did not establish a new running process."
}

[pscustomobject]@{
    schemaVersion = 1
    brokerRunning = $true
    brokerProcessId = [int]$runningService.ProcessId
    retiredAgentHostPid = $ExpectedAgentHostPid
    retiredAgentHostAbsent = $null -eq (
        Get-Process -Id $ExpectedAgentHostPid -ErrorAction SilentlyContinue
    )
} | ConvertTo-Json -Compress
