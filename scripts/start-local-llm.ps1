[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidatePattern('^https://')]
  [string] $BaseUrl,
  [string] $Model,
  [ValidateRange(1024, 65535)]
  [int] $Port = 3100,
  [string] $ChatPath = '/v1/chat/completions',
  [string] $ModelsPath = '/v1/models'
)

$ErrorActionPreference = 'Stop'

function Join-ProviderUrl([string] $Base, [string] $Path) {
  return "$($Base.TrimEnd('/'))/$($Path.TrimStart('/'))"
}

$secureKey = Read-Host -Prompt 'Local LLM API key (not displayed or saved)' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureKey)
try {
  $apiKey = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  if ([string]::IsNullOrWhiteSpace($apiKey)) { throw 'A non-empty API key is required.' }

  $headers = @{ Authorization = "Bearer $apiKey" }
  $modelsResponse = Invoke-RestMethod -Method Get -Uri (Join-ProviderUrl $BaseUrl $ModelsPath) -Headers $headers -TimeoutSec 10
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

  Write-Host "Local LLM model '$Model' verified. Open http://127.0.0.1:$Port after startup."
  & .\node_modules\.bin\next.cmd dev -H 127.0.0.1 -p $Port
} finally {
  if ($bstr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
  Remove-Variable apiKey -ErrorAction SilentlyContinue
  Remove-Item Env:LOCAL_LLM_API_KEY -ErrorAction SilentlyContinue
}
