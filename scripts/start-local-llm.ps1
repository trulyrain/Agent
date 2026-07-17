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
  [switch] $DisableAntigravity,
  [string] $WorkspaceRoot = './storage/workspaces'
)

$ErrorActionPreference = 'Stop'

if ($DisableAntigravity) { $EnableAntigravity = $false }

function Get-PersistedValue([string] $Name) {
  # User-scoped ARI_* values are the single-user installation source of truth.
  # A stale parent shell must not silently override the saved provider endpoint.
  $value = [Environment]::GetEnvironmentVariable($Name, 'User')
  if ([string]::IsNullOrWhiteSpace($value)) { $value = [Environment]::GetEnvironmentVariable($Name, 'Machine') }
  if ([string]::IsNullOrWhiteSpace($value)) { $value = [Environment]::GetEnvironmentVariable($Name, 'Process') }
  return $value
}

function Join-ProviderUrl([string] $Base, [string] $Path) {
  return "$($Base.TrimEnd('/'))/$($Path.TrimStart('/'))"
}

function Get-CodexApplication {
  $candidate = Get-Command codex -CommandType Application -All -ErrorAction SilentlyContinue |
    Where-Object { $_.Source -match '\.(?:cmd|exe)$' } |
    Select-Object -First 1
  return $candidate.Source
}

$WorkspaceRoot = (New-Item -ItemType Directory -Path $WorkspaceRoot -Force).FullName
$env:ARI_WORKSPACE_ROOT = $WorkspaceRoot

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
    $codexExecutable = Get-CodexApplication
    if ([string]::IsNullOrWhiteSpace($codexExecutable)) {
      throw "Codex CLI를 찾을 수 없습니다. -EnableCodex `$false로 실행하거나 Codex CLI를 설치하세요."
    }
    $previousPreference = $ErrorActionPreference
    try {
      $ErrorActionPreference = 'Continue'
      $status = & $codexExecutable login status 2>&1 | Out-String
      $codexExitCode = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $previousPreference
    }
    if ($codexExitCode -ne 0 -or $status -notmatch 'Logged in') {
      throw "Codex CLI 로그인 상태를 확인하지 못했습니다. 'codex login' 후 다시 실행하세요."
    }
    $env:CODEX_WORKER_ENABLED = 'true'
    $env:CODEX_EXECUTABLE = $codexExecutable
    $env:CODEX_WORKSPACE_ROOT = $WorkspaceRoot
    # Current account-visible Codex model IDs; update this list after selecting models in `codex /model`.
    $env:CODEX_WORKER_MODELS = 'gpt-5.6-sol,gpt-5.6-terra,gpt-5.6-luna,gpt-5.5,gpt-5.4,gpt-5.4-mini'
    $env:CODEX_WORKER_MODEL = 'gpt-5.6-sol'
    # Explicitly authorized by this single-user installation: internal projects
    # may use the ChatGPT-authenticated Codex CLI worker. Confidential stays blocked.
    $env:CODEX_MAX_SENSITIVITY = 'internal'
  } else {
    $env:CODEX_WORKER_ENABLED = 'false'
  }

  if ($EnableAntigravity) {
    $agyPath = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'
    $agyModels = @()
    $agyExitCode = 1
    if (Test-Path $agyPath) {
      $agyModels = @(& $agyPath models 2>$null | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
      $agyExitCode = $LASTEXITCODE
    }
    if ((Test-Path $agyPath) -and $agyExitCode -eq 0 -and $agyModels.Count -gt 0 -and -not ($agyModels -join ' ' -match 'fetching|sign in|login|error')) {
      $env:ANTIGRAVITY_WORKER_ENABLED = 'true'
      $env:ANTIGRAVITY_EXECUTABLE = $agyPath
      $env:ANTIGRAVITY_WORKSPACE_ROOT = $WorkspaceRoot
      $env:ANTIGRAVITY_WORKER_MODEL = $agyModels[0].Trim()
    } else {
      $EnableAntigravity = $false
      $env:ANTIGRAVITY_WORKER_ENABLED = 'false'
      Remove-Item Env:ANTIGRAVITY_EXECUTABLE -ErrorAction SilentlyContinue
      Remove-Item Env:ANTIGRAVITY_WORKER_MODEL -ErrorAction SilentlyContinue
      Write-Warning 'Antigravity CLI가 없거나 로그인되지 않아 비활성화했습니다. agy에 로그인한 뒤 서버를 다시 시작하면 자동 등록됩니다.'
    }
  } else {
    # Override stale inherited/.env values so a disabled optional adapter never
    # appears selectable from an earlier successful diagnostic.
    $env:ANTIGRAVITY_WORKER_ENABLED = 'false'
    Remove-Item Env:ANTIGRAVITY_EXECUTABLE -ErrorAction SilentlyContinue
    Remove-Item Env:ANTIGRAVITY_WORKER_MODEL -ErrorAction SilentlyContinue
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
