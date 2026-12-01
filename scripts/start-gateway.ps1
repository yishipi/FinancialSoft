param(
  [string]$BindHost = "127.0.0.1",
  [ValidateRange(1,65535)][int]$Port = 43229,
  [AllowEmptyString()][string]$Token = $env:MARKET_GATEWAY_TOKEN
)

$ErrorActionPreference = "Stop"
$gatewayDir = Join-Path $PSScriptRoot "..\services\market-gateway"
$venvPython = Join-Path $gatewayDir ".venv\Scripts\python.exe"
$python = if (Test-Path -LiteralPath $venvPython) { (Resolve-Path -LiteralPath $venvPython).Path } else { (Get-Command python -CommandType Application | Select-Object -First 1).Source }

$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = $python
$start.Arguments = '-m app.server'
$start.WorkingDirectory = (Resolve-Path -LiteralPath $gatewayDir).Path
$start.UseShellExecute = $false
$start.EnvironmentVariables['MARKET_GATEWAY_HOST'] = $BindHost
$start.EnvironmentVariables['MARKET_GATEWAY_PORT'] = [string]$Port
$start.EnvironmentVariables['MARKET_GATEWAY_TOKEN'] = [string]$Token
[void]$start.EnvironmentVariables.Remove('MARKET_GATEWAY_INSTANCE')

Write-Host "Starting FinancialSoft Market Gateway at http://${BindHost}:${Port} ..."
$process = [System.Diagnostics.Process]::Start($start)
try {
  $process.WaitForExit()
  if ($process.ExitCode -ne 0) { throw "行情网关启动失败，退出码 $($process.ExitCode)" }
} finally {
  $process.Dispose()
}
