[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateRange(1, 2147483647)]
    [int]$ParentProcessId,

    [Parameter(Mandatory = $true)]
    [string]$StopFile,

    [ValidateRange(1, 60)]
    [int]$PollSeconds = 5,

    [switch]$RunOnce
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class AriWorkSessionNative {
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint SetThreadExecutionState(uint executionState);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool AbortSystemShutdown(string machineName);
}
"@

$executionStateContinuous = [Convert]::ToUInt32("80000000", 16)
$executionStateSystemRequired = [uint32]0x00000001
$activeExecutionState =
    $executionStateContinuous -bor $executionStateSystemRequired
$resolvedStopFile = [System.IO.Path]::GetFullPath($StopFile)

function Invoke-GuardPulse {
    $state = [AriWorkSessionNative]::SetThreadExecutionState(
        $activeExecutionState
    )
    if ($state -eq 0) {
        throw "The work-session guard could not prevent automatic sleep."
    }

    # A pending local shutdown normally requires shutdown privilege to abort.
    # Failure means there is no cancellable shutdown or the current user does
    # not own that privilege; neither condition should terminate Ari.
    [void][AriWorkSessionNative]::AbortSystemShutdown($null)
}

try {
    do {
        Invoke-GuardPulse
        if ($RunOnce) {
            break
        }
        if (Test-Path -LiteralPath $resolvedStopFile -PathType Leaf) {
            break
        }
        $parent = Get-Process `
            -Id $ParentProcessId `
            -ErrorAction SilentlyContinue
        if ($null -eq $parent) {
            break
        }
        Start-Sleep -Seconds $PollSeconds
    } while ($true)
}
finally {
    [void][AriWorkSessionNative]::SetThreadExecutionState(
        $executionStateContinuous
    )
}
