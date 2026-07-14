[CmdletBinding()]
param(
  [string] $BaseUrl,
  [string] $Model,
  [ValidateRange(1024, 65535)]
  [int] $Port = 3100,
  [string] $ChatPath = '/v1/chat/completions',
  [string] $ModelsPath = '/v1/models',
  [bool] $EnableCodex = $true,
  [bool] $EnableAntigravity = $true,
  [string] $WorkspaceRoot = './storage/workspaces'
)

$ErrorActionPreference = 'Stop'

function Get-PersistedValue([string] $Name) {
  $value = [Environment]::GetEnvironmentVariable($Name, 'Process')
  if ([string]::IsNullOrWhiteSpace($value)) { $value = [Environment]::GetEnvironmentVariable($Name, 'User') }
  if ([string]::IsNullOrWhiteSpace($value)) { $value = [Environment]::GetEnvironmentVariable($Name, 'Machine') }
  return $value
}

function Join-ProviderUrl([string] $Base, [string] $Path) {
  return "$($Base.TrimEnd('/'))/$($Path.TrimStart('/'))"
}

$apiKey = Get-PersistedValue 'ARI_LOCAL_LLM_API_KEY'
if ([string]::IsNullOrWhiteSpace($BaseUrl)) { $BaseUrl = Get-PersistedValue 'ARI_LOCAL_LLM_BASE_URL' }
if ([string]::IsNullOrWhiteSpace($Model)) { $Model = Get-PersistedValue 'ARI_LOCAL_LLM_MODEL' }
if ($ChatPath -eq '/v1/chat/completions') {
  $configuredChatPath = Get-PersistedValue 'ARI_LOCAL_LLM_CHAT_PATH'
  if (-not [string]::IsNullOrWhiteSpace($configuredChatPath)) { $ChatPath = $configuredChatPath }
}
if ($ModelsPath -eq '/v1/models') {
  $configuredModelsPath = Get-PersistedValue 'ARI_LOCAL_LLM_MODELS_PATH'
  if (-not [string]::IsNullOrWhiteSpace($configuredModelsPath)) { $ModelsPath = $configuredModelsPath }
}
if ([string]::IsNullOrWhiteSpace($BaseUrl) -or $BaseUrl -notmatch '^https://') { throw 'Set ARI_LOCAL_LLM_BASE_URL or pass -BaseUrl with an HTTPS URL.' }
$bstr = [IntPtr]::Zero
try {
  if ([string]::IsNullOrWhiteSpace($apiKey)) {
    $secureKey = Read-Host -Prompt 'Local LLM API key (not displayed or saved)' -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureKey)
    $apiKey = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  }
  if ([string]::IsNullOrWhiteSpace($apiKey)) { throw 'A non-empty API key is required.' }

  $headers = @{ Authorization = "Bearer $apiKey" }
  $modelPaths = @($ModelsPath)
  if ($ModelsPath -eq '/v1/models') { $modelPaths += '/models' }
  $modelsResponse = $null
  foreach ($candidatePath in $modelPaths | Select-Object -Unique) {
    try {
      $modelsResponse = Invoke-RestMethod -Method Get -Uri (Join-ProviderUrl $BaseUrl $candidatePath) -Headers $headers -TimeoutSec 10
      $ModelsPath = $candidatePath
      break
    } catch {
      continue
    }
  }
  if ($null -eq $modelsResponse) { throw '모델 목록 endpoint를 찾지 못했습니다. ARI_LOCAL_LLM_MODELS_PATH를 서버의 실제 경로로 설정하세요.' }
  $modelIds = @($modelsResponse.data | ForEach-Object { $_.id } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
  if ($modelIds.Count -eq 0) { throw 'The provider returned no model IDs. Confirm the models endpoint path.' }
  if ([string]::IsNullOrWhiteSpace($Model)) {
    Write-Host 'Available model IDs:'
    $modelIds | ForEach-Object { Write-Host " - $_" }
    $Model = Read-Host -Prompt 'Model ID to use'
  }
  if ($modelIds -notcontains $Model) { throw 'The selected model ID was not listed by the provider.' }

  $env:ARI_DEMO_MODE = 'false'
  $env:LOCAL_LLM_ENABLED = 'true'
  $env:LOCAL_LLM_BASE_URL = $BaseUrl.TrimEnd('/')
  $env:LOCAL_LLM_CHAT_PATH = $ChatPath
  $env:LOCAL_LLM_MODELS_PATH = $ModelsPath
  $env:LOCAL_LLM_API_KEY = $apiKey
  $env:LOCAL_LLM_MODEL = $Model

  if ($EnableCodex) {
    if (-not (Get-Command codex -ErrorAction SilentlyContinue)) {
      throw "Codex CLI를 찾을 수 없습니다. -EnableCodex `$false로 실행하거나 Codex CLI를 설치하세요."
    }
    $previousPreference = $ErrorActionPreference
    try {
      $ErrorActionPreference = 'Continue'
      $status = & codex login status 2>&1 | Out-String
      $codexExitCode = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $previousPreference
    }
    if ($codexExitCode -ne 0 -or $status -notmatch 'Logged in') {
      throw "Codex CLI 로그인 상태를 확인하지 못했습니다. 'codex login' 후 다시 실행하세요."
    }
    $env:CODEX_WORKER_ENABLED = 'true'
    $env:CODEX_EXECUTABLE = (Get-Command codex).Source
    $env:CODEX_WORKSPACE_ROOT = (Resolve-Path $WorkspaceRoot).Path
    # Current account-visible Codex model IDs; update this list after selecting models in `codex /model`.
    $env:CODEX_WORKER_MODELS = 'gpt-5.6-sol,gpt-5.6-terra,gpt-5.6-luna,gpt-5.5,gpt-5.4,gpt-5.4-mini'
    $env:CODEX_WORKER_MODEL = 'gpt-5.6-sol'
    # Explicitly authorized by this single-user installation: internal projects
    # may use the ChatGPT-authenticated Codex CLI worker. Confidential stays blocked.
    $env:CODEX_MAX_SENSITIVITY = 'internal'
  }

  if ($EnableAntigravity) {
    $agyPath = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'
    if (-not (Test-Path $agyPath)) { throw "Antigravity CLI를 찾을 수 없습니다. -EnableAntigravity `$false로 실행하거나 설치하세요." }
    $agyModels = @(& $agyPath models 2>$null | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    if ($agyModels.Count -eq 0) { throw 'Antigravity CLI 모델 목록을 확인하지 못했습니다. 먼저 agy에 로그인하세요.' }
    $env:ANTIGRAVITY_WORKER_ENABLED = 'true'
    $env:ANTIGRAVITY_EXECUTABLE = $agyPath
    $env:ANTIGRAVITY_WORKSPACE_ROOT = (Resolve-Path $WorkspaceRoot).Path
    $env:ANTIGRAVITY_WORKER_MODEL = $agyModels[0].Trim()
  }

  $workers = 'Local LLM'
  if ($EnableCodex) { $workers += ' + Codex CLI' }
  if ($EnableAntigravity) { $workers += ' + Antigravity CLI' }
  Write-Host "$workers verified. Open http://127.0.0.1:$Port after startup."
  & .\node_modules\.bin\next.cmd dev -H 127.0.0.1 -p $Port
} finally {
  if ($bstr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
  Remove-Variable apiKey -ErrorAction SilentlyContinue
  Remove-Item Env:LOCAL_LLM_API_KEY -ErrorAction SilentlyContinue
}
