param(
  [int] $Port = 3200,
  [string] $WorkspaceRoot = "./storage/workspaces"
)

$ErrorActionPreference = "Stop"

function Get-CodexApplication {
  $candidate = Get-Command codex -CommandType Application -All -ErrorAction SilentlyContinue |
    Where-Object { $_.Source -match '\.(?:cmd|exe)$' } |
    Select-Object -First 1
  return $candidate.Source
}

$codexExecutable = Get-CodexApplication
if ([string]::IsNullOrWhiteSpace($codexExecutable)) {
  throw "Codex CLI를 찾을 수 없습니다. Codex Desktop 또는 Codex CLI를 설치한 뒤 다시 실행하세요."
}

$status = & $codexExecutable login status 2>&1 | Out-String
if ($LASTEXITCODE -ne 0 -or $status -notmatch "Logged in") {
  throw "Codex CLI 로그인 상태를 확인하지 못했습니다. 'codex login'으로 ChatGPT 계정에 로그인한 뒤 다시 실행하세요."
}

$env:ARI_DEMO_MODE = "false"
$env:CODEX_WORKER_ENABLED = "true"
$env:CODEX_EXECUTABLE = $codexExecutable
$env:CODEX_WORKSPACE_ROOT = (Resolve-Path $WorkspaceRoot).Path

npm run dev -- -H 127.0.0.1 -p $Port
