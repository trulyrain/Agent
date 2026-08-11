[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$json = [Console]::In.ReadToEnd()
if ([Text.Encoding]::UTF8.GetByteCount($json) -gt 2048) {
    throw "The desktop notification envelope is too large."
}
$message = $json | ConvertFrom-Json
$allowedTitle = @(
    "Ari 업무 완료",
    "Ari 승인 필요",
    "Ari 업무 확인 필요"
)
$allowedBody = @(
    "Ari에서 완료 결과를 확인하세요.",
    "Ari에서 승인 요청을 확인하세요.",
    "Ari에서 실행 상태를 확인하세요."
)
if (
    [int]$message.schemaVersion -ne 1 -or
    [string]$message.deliveryId -notmatch '^sha256:[a-f0-9]{64}$' -or
    $allowedTitle -cnotcontains [string]$message.title -or
    $allowedBody -cnotcontains [string]$message.body
) {
    throw "The desktop notification envelope is invalid."
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$icon = [System.Windows.Forms.NotifyIcon]::new()
try {
    $icon.Icon = [System.Drawing.SystemIcons]::Information
    $icon.Visible = $true
    $icon.Text = "Ari"
    $icon.BalloonTipIcon = if ([string]$message.kind -eq "completed") {
        [System.Windows.Forms.ToolTipIcon]::Info
    }
    else {
        [System.Windows.Forms.ToolTipIcon]::Warning
    }
    $icon.BalloonTipTitle = [string]$message.title
    $icon.BalloonTipText = [string]$message.body
    $icon.ShowBalloonTip(5000)
    Start-Sleep -Milliseconds 1500
    [Console]::Out.WriteLine((@{
        schemaVersion = 1
        displayed = $true
        deliveryId = [string]$message.deliveryId
    } | ConvertTo-Json -Compress))
}
finally {
    $icon.Visible = $false
    $icon.Dispose()
}
