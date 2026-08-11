[CmdletBinding()]
param([string]$OutputDirectory)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
$projectRoot = Split-Path -Parent $PSScriptRoot
$bundleId = "deployment-health-1.0.1-win32-x64"
if (-not $OutputDirectory) {
    $OutputDirectory = Join-Path $projectRoot ".ari-build\managed-tools\$bundleId\bin"
}
$source = Join-Path $projectRoot "native\windows-runtime-broker\ari_deployment_health_runner.cpp"
$output = Join-Path $OutputDirectory "mcp-server.exe"
$object = Join-Path $OutputDirectory "ari_deployment_health_runner.obj"
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null

$vswhere = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"
if (-not (Test-Path -LiteralPath $vswhere -PathType Leaf)) {
    throw "Visual Studio build tools are unavailable."
}
$installation = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $installation) { throw "MSVC C++ tools are unavailable." }
$developer = Join-Path $installation "Common7\Tools\VsDevCmd.bat"
$command = "call `"$developer`" -no_logo -arch=x64 -host_arch=x64 && cl.exe /nologo /std:c++20 /W4 /WX /EHsc /sdl /guard:cf /O2 /MT /DUNICODE /D_UNICODE /D_WIN32_WINNT=0x0A00 /Fo`"$object`" `"$source`" /link /OUT:`"$output`" /DYNAMICBASE /NXCOMPAT /CETCOMPAT winhttp.lib"
& $env:ComSpec /d /s /c $command
if ($LASTEXITCODE -ne 0) {
    throw "The deployment health runner build failed with exit code $LASTEXITCODE."
}
Remove-Item -LiteralPath $object -Force -ErrorAction SilentlyContinue
$hash = (Get-FileHash -LiteralPath $output -Algorithm SHA256).Hash.ToLowerInvariant()
[PSCustomObject]@{
    schemaVersion = 1
    bundleId = $bundleId
    output = $output
    sha256 = $hash
    installed = $false
    productionReady = $false
} | ConvertTo-Json -Compress
