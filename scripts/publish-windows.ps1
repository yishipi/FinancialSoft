param(
    [ValidatePattern('^windows-x64(?:-[a-zA-Z0-9][a-zA-Z0-9-]{0,40})?$')]
    [string]$OutputName = 'windows-x64'
)

$ErrorActionPreference = 'Stop'
$projectDirectory = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$artifactRoot = Join-Path $projectDirectory 'artifacts'
$publishDirectory = Join-Path $artifactRoot $OutputName
$buildId = [guid]::NewGuid().ToString('N')
$staging = Join-Path $artifactRoot ".windows-x64-build-$buildId"
$backup = Join-Path $artifactRoot ".windows-x64-previous-$buildId"
$appDirectory = Join-Path $staging 'app'
$runtimeDirectory = Join-Path $staging 'runtime'

# 只清理本次构建在 artifacts 下创建的临时目录。
function Remove-BuildDirectory([string]$directory) {
    if (-not (Test-Path -LiteralPath $directory)) { return }
    $resolved = (Resolve-Path -LiteralPath $directory).Path
    if ([IO.Path]::GetDirectoryName($resolved) -ne (Resolve-Path -LiteralPath $artifactRoot).Path -or
        [IO.Path]::GetFileName($resolved) -notmatch '^\.windows-x64-(build|previous)-[0-9a-f]{32}$') {
        throw "拒绝清理构建目录之外的路径 $resolved"
    }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}

# 将 CPython 与网关依赖放入待发布目录，并从 staged runtime 验证实际入口。
function Install-GatewayRuntime([string]$target, [string]$gatewayDirectory) {
    if (Test-Path -LiteralPath 'runtime\python\python.exe' -PathType Leaf) {
        Copy-Item -LiteralPath 'runtime\python' -Destination $target -Recurse
    } else {
        $venvPython = 'services\market-gateway\.venv\Scripts\python.exe'
        $builder = if (Test-Path -LiteralPath $venvPython -PathType Leaf) {
            (Resolve-Path -LiteralPath $venvPython).Path
        } else {
            (Get-Command python.exe -CommandType Application | Select-Object -First 1).Source
        }
        $details = & $builder -I -c 'import json,sys,sysconfig; print(json.dumps(dict(base=sys.base_prefix, platform=sysconfig.get_platform(), version=sys.winver, minor=sys.version_info.minor)))'
        if ($LASTEXITCODE -ne 0) { throw '无法定位用于打包的 CPython。' }
        $pythonInfo = ConvertFrom-Json -InputObject $details
        if ($pythonInfo.platform -ne 'win-amd64' -or $pythonInfo.minor -lt 11) { throw '请使用 Windows x64 CPython 3.11 或更新版本构建。' }
        $base = $pythonInfo.base
        $winver = $pythonInfo.version
        $lib = Join-Path $target 'Lib'
        New-Item -ItemType Directory -Path $target,$lib | Out-Null
        Get-ChildItem -LiteralPath $base -File | Where-Object {
            $_.Name -in @('python.exe', 'python3.dll', ('python' + $winver.Replace('.', '') + '.dll'), 'LICENSE.txt') -or $_.Name -like 'vcruntime*.dll'
        } | Copy-Item -Destination $target
        Copy-Item -LiteralPath (Join-Path $base 'DLLs') -Destination $target -Recurse
        Get-ChildItem -LiteralPath (Join-Path $base 'Lib') | Where-Object {
            $_.Name -notin @('site-packages', '__pycache__', 'test')
        } | Copy-Item -Destination $lib -Recurse

        $requirements = @'
from pathlib import Path
import tomllib
project = tomllib.loads(Path('services/market-gateway/pyproject.toml').read_text(encoding='utf-8'))
print(*project['project']['dependencies'], sep='\n')
'@ | & $builder -I -
        if ($LASTEXITCODE -ne 0 -or -not $requirements) { throw '无法读取行情网关依赖。' }
        & $builder -m pip --disable-pip-version-check install --no-compile --target (Join-Path $lib 'site-packages') @requirements
        if ($LASTEXITCODE -ne 0) { throw '行情网关依赖安装失败。' }
        @('.', 'DLLs', 'Lib', 'Lib\site-packages', '..\..\services\market-gateway') |
            Set-Content -LiteralPath (Join-Path $target 'python._pth') -Encoding Ascii
    }

    Push-Location -LiteralPath $gatewayDirectory
    try {
        & (Join-Path $target 'python.exe') -B -c 'import app.server,ssl'
        if ($LASTEXITCODE -ne 0) { throw '发布包内的 Python 无法加载行情网关。' }
    } finally {
        Pop-Location
    }
}

$nodeLauncher = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$nodeHost = & $nodeLauncher -p '[process.arch, process.version].join(String.fromCharCode(32))'
if ($LASTEXITCODE -ne 0 -or $nodeHost -notmatch '^x64 (v24\.\d+\.\d+)$') {
    throw '请使用 Windows x64 版 Node.js 24 构建。'
}
$nodePath = & $nodeLauncher -p 'process.execPath'
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $nodePath -PathType Leaf)) {
    throw '无法定位 Node.js 实际运行文件。'
}

Push-Location -LiteralPath $projectDirectory
try {
    & $nodeLauncher 'scripts/sync-gateway-market-rules.js' '--check'
    if ($LASTEXITCODE -ne 0) { throw '行情网关交易规则与 Node 来源定义不一致。' }

    # Windows PowerShell 5.1 会把 npm 的 stderr 当作错误流，依赖探测由退出码决定结果。
    $previousErrorActionPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        npm ls --omit=dev --all --silent *> $null
        $dependenciesValid = $LASTEXITCODE -eq 0
    } finally {
        $ErrorActionPreference = $previousErrorActionPreference
    }
    @'
const { readFileSync } = require('node:fs');
const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
try {
  const locked = readJson('package-lock.json').packages;
  for (const name of Object.keys(readJson('package.json').dependencies)) {
    const dir = `node_modules/${name}`;
    if (readJson(`${dir}/package.json`).version !== locked[dir]?.version) process.exitCode = 1;
  }
} catch { process.exitCode = 1; }
'@ | & $nodeLauncher --input-type=commonjs -
    $dependenciesValid = $dependenciesValid -and $LASTEXITCODE -eq 0
    if (-not $dependenciesValid) {
        npm ci --omit=dev --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw '安装项目依赖失败。' }
    }

    New-Item -ItemType Directory -Force -Path $staging | Out-Null
    dotnet publish 'desktop/FinancialSoft.Desktop.csproj' -c Release -r win-x64 --self-contained true `
        -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:DebugType=None -o $staging
    if ($LASTEXITCODE -ne 0) { throw 'Windows 桌面托盘程序构建失败。' }

    $appModules = Join-Path $appDirectory 'node_modules'
    $gatewayTarget = Join-Path $staging 'services\market-gateway'
    New-Item -ItemType Directory -Force -Path $appModules, $runtimeDirectory, $gatewayTarget | Out-Null
    Copy-Item -LiteralPath 'src', 'public', 'package.json' -Destination $appDirectory -Recurse -Force
    Get-ChildItem -LiteralPath 'node_modules' | Where-Object { $_.Name -notin @('.bin', '.package-lock.json') } | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination $appModules -Recurse -Force
    }
    Copy-Item -LiteralPath $nodePath -Destination (Join-Path $runtimeDirectory 'node.exe') -Force
    Copy-Item -LiteralPath 'services\market-gateway\pyproject.toml', 'services\market-gateway\README.md' -Destination $gatewayTarget -Force
    $gatewayApp = Join-Path $gatewayTarget 'app'
    New-Item -ItemType Directory -Path $gatewayApp | Out-Null
    Get-ChildItem -LiteralPath 'services\market-gateway\app' -File | Where-Object { $_.Extension -in @('.py', '.json') } | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination $gatewayApp -Force
    }
    Install-GatewayRuntime (Join-Path $runtimeDirectory 'python') $gatewayTarget

# 刚完成自检的临时目录可能被安全软件短暂占用，目录切换做有限次退避重试。
function Move-BuildDirectory([string]$source, [string]$destination) {
    for ($attempt = 1; $attempt -le 12; $attempt++) {
        try {
            [IO.Directory]::Move($source, $destination)
            return
        } catch [IO.IOException], [UnauthorizedAccessException] {
            if ($attempt -eq 12) { throw }
            Start-Sleep -Milliseconds 500
        }
    }
}

# 所有文件复制成功后才切换产物。切换失败时恢复旧包。
    if (Test-Path -LiteralPath $publishDirectory) { Move-BuildDirectory $publishDirectory $backup }
    try {
        Move-BuildDirectory $staging $publishDirectory
    } catch {
        if (Test-Path -LiteralPath $backup) { Move-BuildDirectory $backup $publishDirectory }
        throw
    }
    try { Remove-BuildDirectory $backup }
    catch { Write-Warning "新包已就绪，旧备份暂未删除 $backup。$($_.Exception.Message)" }
    Write-Output (Join-Path $publishDirectory 'FinancialSoft.exe')
} finally {
    Pop-Location
    Remove-BuildDirectory $staging
}
