[CmdletBinding()]
param(
    [string]$OutputDirectory
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
    throw "The Windows Runtime Broker Node addon can only be built on Windows."
}

$projectRoot = Split-Path -Parent $PSScriptRoot
if (-not $OutputDirectory) {
    $OutputDirectory = Join-Path $projectRoot ".ari-build\windows-runtime-broker"
}
$source = Join-Path $projectRoot "native\windows-runtime-broker\ari_windows_pipe_client_addon.cpp"
$output = Join-Path $OutputDirectory "ari-windows-pipe-client.node"
$object = Join-Path $OutputDirectory "ari-windows-pipe-client.obj"
$importLibrary = Join-Path $OutputDirectory "ari-windows-pipe-client.lib"
$programDatabase = Join-Path $OutputDirectory "ari-windows-pipe-client.pdb"
$manifestPath = Join-Path $OutputDirectory "ari-windows-pipe-client.manifest.json"
$vswhere = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"
$nodeVersion = (& node -p "process.versions.node").Trim()
$nodeAbi = (& node -p "process.versions.modules").Trim()
$napiVersion = (& node -p "process.versions.napi").Trim()
$nodeRoot = Join-Path $env:LOCALAPPDATA "node-gyp\Cache\$nodeVersion"
$nodeInclude = Join-Path $nodeRoot "include\node"
$nodeLibrary = Join-Path $nodeRoot "x64\node.lib"

foreach ($required in @($source, $vswhere, (Join-Path $nodeInclude "node_api.h"), $nodeLibrary)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
        throw "The native Node addon build prerequisite is unavailable."
    }
}
$visualStudio = & $vswhere -latest -products * `
    -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 `
    -property installationPath | Select-Object -First 1
if (-not $visualStudio) { throw "Visual Studio C++ build tools are unavailable." }
$vcvars = Join-Path $visualStudio "VC\Auxiliary\Build\vcvars64.bat"
if (-not (Test-Path -LiteralPath $vcvars -PathType Leaf)) {
    throw "The Visual Studio x64 build environment is unavailable."
}

New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$compile = @(
    "call `"$vcvars`" amd64 >nul",
    "cl.exe /nologo /std:c++20 /W4 /WX /EHsc /sdl /guard:cf /O2 /MD /DNAPI_VERSION=$napiVersion /DUNICODE /D_UNICODE /D_WIN32_WINNT=0x0A00 /I`"$nodeInclude`" /Fo`"$object`" /LD `"$source`" /link /OUT:`"$output`" /IMPLIB:`"$importLibrary`" /PDB:`"$programDatabase`" /DYNAMICBASE /NXCOMPAT /CETCOMPAT `"$nodeLibrary`""
) -join " && "
& $env:ComSpec /d /s /c $compile
if ($LASTEXITCODE -ne 0) {
    throw "The native Node addon build failed with exit code $LASTEXITCODE."
}
if (-not (Test-Path -LiteralPath $output -PathType Leaf)) {
    throw "The native Node addon build did not produce its expected output."
}

$hash = (Get-FileHash -LiteralPath $output -Algorithm SHA256).Hash.ToLowerInvariant()
$manifest = [ordered]@{
    schemaVersion = 1
    filename = [System.IO.Path]::GetFileName($output)
    sha256 = $hash
    architecture = "x64"
    nodeAbi = $nodeAbi
    napiVersion = [int]$napiVersion
    runtimeLaunchEnabled = $false
    productionReady = $false
}
$temporaryManifest = "$manifestPath.$([Guid]::NewGuid().ToString('N')).tmp"
try {
    $manifestJson = $manifest | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText(
        $temporaryManifest,
        $manifestJson,
        [System.Text.UTF8Encoding]::new($false)
    )
    Move-Item -LiteralPath $temporaryManifest -Destination $manifestPath -Force
}
finally {
    Remove-Item -LiteralPath $temporaryManifest -Force -ErrorAction SilentlyContinue
}
$manifest | ConvertTo-Json -Compress
