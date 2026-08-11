$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

& powershell.exe `
    -NoProfile `
    -ExecutionPolicy Bypass `
    -File (Join-Path $PSScriptRoot "stop-installed-user-agent-cloud-tasks.ps1")
if ($LASTEXITCODE -ne 0) {
    throw "The Ari CurrentUser tasks did not stop safely. Restart was not attempted."
}

& powershell.exe `
    -NoProfile `
    -ExecutionPolicy Bypass `
    -File (Join-Path $PSScriptRoot "start-installed-user-agent-cloud-tasks.ps1")
if ($LASTEXITCODE -ne 0) {
    try {
        & powershell.exe `
            -NoProfile `
            -ExecutionPolicy Bypass `
            -File (Join-Path $PSScriptRoot "stop-installed-user-agent-cloud-tasks.ps1")
    }
    catch { }
    throw "The Ari CurrentUser tasks did not restart safely. A bounded safe stop was attempted."
}
