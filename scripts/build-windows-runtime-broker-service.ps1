[CmdletBinding()]
param(
    [string]$OutputDirectory
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
    throw "The Windows Runtime Broker service can only be built on Windows."
}

$projectRoot = Split-Path -Parent $PSScriptRoot
if (-not $OutputDirectory) {
    $OutputDirectory = Join-Path $projectRoot ".ari-build\windows-runtime-broker"
}
$source = Join-Path $projectRoot "native\windows-runtime-broker\ari_windows_runtime_broker_service.cpp"
$output = Join-Path $OutputDirectory "ari-windows-runtime-broker-service.exe"
$object = Join-Path $OutputDirectory "ari-windows-runtime-broker-service.obj"
$vswhere = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"

if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "The native service source is missing." }
if (-not (Test-Path -LiteralPath $vswhere -PathType Leaf)) { throw "Visual Studio discovery is unavailable." }
$visualStudio = & $vswhere -latest -products * `
    -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 `
    -property installationPath | Select-Object -First 1
if (-not $visualStudio) { throw "Visual Studio C++ build tools are unavailable." }
$vcvars = Join-Path $visualStudio "VC\Auxiliary\Build\vcvars64.bat"
if (-not (Test-Path -LiteralPath $vcvars -PathType Leaf)) { throw "The Visual Studio x64 build environment is unavailable." }

New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$compile = @(
    "call `"$vcvars`" amd64 >nul",
    "cl.exe /nologo /std:c++20 /W4 /WX /EHsc /sdl /guard:cf /O2 /MT /DUNICODE /D_UNICODE /D_WIN32_WINNT=0x0A00 /Fo`"$object`" `"$source`" /link /OUT:`"$output`" /DYNAMICBASE /NXCOMPAT /CETCOMPAT Advapi32.lib Bcrypt.lib Userenv.lib"
) -join " && "
& $env:ComSpec /d /s /c $compile
if ($LASTEXITCODE -ne 0) { throw "The native service build failed with exit code $LASTEXITCODE." }
if (-not (Test-Path -LiteralPath $output -PathType Leaf)) { throw "The native service build did not produce its expected output." }

$hash = (Get-FileHash -LiteralPath $output -Algorithm SHA256).Hash.ToLowerInvariant()
[PSCustomObject]@{
    schemaVersion = 1
    output = $output
    sha256 = $hash
    installed = $false
    runtimeLaunchEnabled = $false
    productionReady = $false
} | ConvertTo-Json -Compress
