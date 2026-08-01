[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$Fqdn,

    [Parameter(Mandatory = $true)]
    [switch]$ConfirmDnsControl,

    [string]$OutputDirectory,

    [string]$OpenSslPath
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Test-ControlledFqdn {
    param([string]$Value)

    if (
        [string]::IsNullOrWhiteSpace($Value) -or
        $Value.Length -gt 253 -or
        -not $Value.Contains(".") -or
        $Value -match "^\d{1,3}(?:\.\d{1,3}){3}$"
    ) {
        return $false
    }

    foreach ($label in $Value.Split(".")) {
        if (
            $label.Length -lt 1 -or
            $label.Length -gt 63 -or
            $label -notmatch "^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$"
        ) {
            return $false
        }
    }
    return $true
}

function Resolve-OpenSsl {
    param([string]$RequestedPath)

    if (-not [string]::IsNullOrWhiteSpace($RequestedPath)) {
        $resolved = (Resolve-Path -LiteralPath $RequestedPath -ErrorAction Stop).Path
        if (-not (Test-Path -LiteralPath $resolved -PathType Leaf)) {
            throw "The requested OpenSSL executable is not a file."
        }
        return $resolved
    }

    $command = Get-Command openssl.exe -ErrorAction SilentlyContinue
    if ($null -ne $command) {
        return $command.Source
    }

    $knownPath = "C:\Program Files\GDAL\openssl.exe"
    if (Test-Path -LiteralPath $knownPath -PathType Leaf) {
        return $knownPath
    }

    throw "OpenSSL was not found. Supply -OpenSslPath with an existing executable."
}

function Invoke-OpenSsl {
    param(
        [string]$Executable,
        [string[]]$Arguments
    )

    $previousErrorPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = "Continue"
        & $Executable @Arguments 2>$null | Out-Null
        $exitCode = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $previousErrorPreference
    }
    if ($exitCode -ne 0) {
        throw "OpenSSL failed while preparing the AC-07 canary certificate."
    }
}

function Set-PrivateAcl {
    param([string]$LiteralPath)

    $acl = Get-Acl -LiteralPath $LiteralPath
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($rule in @($acl.Access)) {
        [void]$acl.RemoveAccessRuleAll($rule)
    }

    $rights = [System.Security.AccessControl.FileSystemRights]::FullControl
    $inheritance = [System.Security.AccessControl.InheritanceFlags]::None
    if (Test-Path -LiteralPath $LiteralPath -PathType Container) {
        $inheritance = (
            [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor
            [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
        )
    }
    $propagation = [System.Security.AccessControl.PropagationFlags]::None
    $allow = [System.Security.AccessControl.AccessControlType]::Allow
    $principals = @(
        [System.Security.Principal.WindowsIdentity]::GetCurrent().User,
        [System.Security.Principal.SecurityIdentifier]::new("S-1-5-18"),
        [System.Security.Principal.SecurityIdentifier]::new("S-1-5-32-544")
    )
    foreach ($principal in $principals) {
        $rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
            $principal,
            $rights,
            $inheritance,
            $propagation,
            $allow
        )
        $acl.AddAccessRule($rule)
    }
    Set-Acl -LiteralPath $LiteralPath -AclObject $acl
}

if (-not $ConfirmDnsControl.IsPresent) {
    throw "-ConfirmDnsControl is required. Use only a private FQDN whose DNS zone you control."
}

$normalizedFqdn = $Fqdn.Trim().TrimEnd(".").ToLowerInvariant()
if (-not (Test-ControlledFqdn -Value $normalizedFqdn)) {
    throw "Fqdn must be a valid multi-label DNS name. IP literals and single-label hostnames are not allowed."
}

if ([string]::IsNullOrWhiteSpace($OutputDirectory)) {
    $stamp = [DateTime]::UtcNow.ToString("yyyyMMdd-HHmmss")
    $OutputDirectory = Join-Path $env:LOCALAPPDATA "Ari\remote-canary\tls\$stamp"
}
$outputPath = [System.IO.Path]::GetFullPath($OutputDirectory)
if (Test-Path -LiteralPath $outputPath) {
    throw "The output directory already exists. Choose a new empty path."
}

$created = $false
$caKeyPath = Join-Path $outputPath "ari-canary-root-ca.key"
$caCertPath = Join-Path $outputPath "ari-canary-root-ca.crt"
$serverKeyPath = Join-Path $outputPath "ari-canary-server.key"
$serverCsrPath = Join-Path $outputPath "ari-canary-server.csr"
$serverCertPath = Join-Path $outputPath "ari-canary-server.crt"
$extensionPath = Join-Path $outputPath "ari-canary-server.ext"
$openSslConfigPath = Join-Path $outputPath "ari-canary-openssl.cnf"
$serialPath = Join-Path $outputPath "ari-canary-root-ca.srl"

try {
    $openssl = Resolve-OpenSsl -RequestedPath $OpenSslPath
    [void][System.IO.Directory]::CreateDirectory($outputPath)
    $created = $true
    Set-PrivateAcl -LiteralPath $outputPath

    [System.IO.File]::WriteAllText(
        $extensionPath,
        "basicConstraints=critical,CA:FALSE`nkeyUsage=critical,digitalSignature,keyEncipherment`nextendedKeyUsage=serverAuth`nsubjectAltName=DNS:$normalizedFqdn`n"
    )
    [System.IO.File]::WriteAllText(
        $openSslConfigPath,
        "[req]`ndistinguished_name=dn`nprompt=no`n[dn]`nCN=ari-canary`n[v3_ca]`nbasicConstraints=critical,CA:TRUE,pathlen:0`nkeyUsage=critical,keyCertSign,cRLSign`nsubjectKeyIdentifier=hash`nauthorityKeyIdentifier=keyid:always,issuer`n"
    )

    Invoke-OpenSsl -Executable $openssl -Arguments @(
        "req", "-x509", "-newkey", "rsa:3072", "-sha256", "-nodes",
        "-config", $openSslConfigPath,
        "-extensions", "v3_ca",
        "-keyout", $caKeyPath,
        "-out", $caCertPath,
        "-days", "8",
        "-subj", "/CN=Ari AC-07 Temporary Canary Root"
    )
    Invoke-OpenSsl -Executable $openssl -Arguments @(
        "req", "-new", "-newkey", "rsa:3072", "-sha256", "-nodes",
        "-config", $openSslConfigPath,
        "-keyout", $serverKeyPath,
        "-out", $serverCsrPath,
        "-subj", "/CN=$normalizedFqdn"
    )
    Invoke-OpenSsl -Executable $openssl -Arguments @(
        "x509", "-req",
        "-in", $serverCsrPath,
        "-CA", $caCertPath,
        "-CAkey", $caKeyPath,
        "-CAcreateserial",
        "-out", $serverCertPath,
        "-days", "2",
        "-sha256",
        "-extfile", $extensionPath
    )

    Remove-Item -LiteralPath $caKeyPath -Force
    Remove-Item -LiteralPath $serverCsrPath -Force
    Remove-Item -LiteralPath $extensionPath -Force
    Remove-Item -LiteralPath $openSslConfigPath -Force
    if (Test-Path -LiteralPath $serialPath) {
        Remove-Item -LiteralPath $serialPath -Force
    }

    $certificateHash = (Get-FileHash -LiteralPath $serverCertPath -Algorithm SHA256).Hash.ToLowerInvariant()
    Write-Output (@{
        schemaVersion = 1
        prepared = $true
        fqdn = $normalizedFqdn
        outputDirectory = $outputPath
        rootCertificate = [System.IO.Path]::GetFileName($caCertPath)
        serverCertificate = [System.IO.Path]::GetFileName($serverCertPath)
        serverPrivateKey = [System.IO.Path]::GetFileName($serverKeyPath)
        serverCertificateFileSha256 = $certificateHash
        caPrivateKeyRetained = $false
        trustInstalled = $false
        dnsConfigured = $false
        listenerStarted = $false
    } | ConvertTo-Json -Compress)
}
catch {
    if ($created -and (Test-Path -LiteralPath $outputPath)) {
        Remove-Item -LiteralPath $outputPath -Recurse -Force
    }
    throw
}
