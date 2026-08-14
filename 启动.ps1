param(
    [switch]$ValidateOnly
)

$ErrorActionPreference = 'Stop'
$utf8 = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8

try {
    $Host.UI.RawUI.WindowTitle = 'API Probe - 多协议 API 测活工具'
} catch {
    # 非交互终端可能不支持修改标题，不影响启动。
}

Set-Location -LiteralPath $PSScriptRoot

$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
    Write-Host '未找到 Node.js。请先安装 Node.js 18 或更高版本。' -ForegroundColor Red
    if (-not $ValidateOnly) { Read-Host '按 Enter 键关闭窗口' }
    exit 1
}

$entryFile = Join-Path $PSScriptRoot 'api-probe.mjs'
if (-not (Test-Path -LiteralPath $entryFile -PathType Leaf)) {
    Write-Host '未找到 api-probe.mjs，请确认启动器位于项目根目录。' -ForegroundColor Red
    if (-not $ValidateOnly) { Read-Host '按 Enter 键关闭窗口' }
    exit 1
}

if ($ValidateOnly) {
    Write-Host '启动器验证通过：中文编码、Node.js 和项目入口均正常。' -ForegroundColor Green
    exit 0
}

$url = 'http://127.0.0.1:8765/'
$existingListener = Get-NetTCPConnection -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue
if ($existingListener) {
    try {
        $existingPage = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 2
        if ($existingPage.StatusCode -eq 200 -and $existingPage.Content -match '<title>API Probe') {
            Write-Host 'API Probe 已在运行，正在打开页面…' -ForegroundColor Yellow
            Start-Process $url
            exit 0
        }
    } catch {
        # 端口存在监听器，但不是可访问的 API Probe 页面。
    }
    Write-Host '8765 端口已被其他程序占用，API Probe 未启动。' -ForegroundColor Red
    Write-Host '请关闭占用该端口的程序后重试。'
    Read-Host '按 Enter 键关闭窗口'
    exit 1
}

Write-Host 'API Probe 正在启动…' -ForegroundColor Cyan
Write-Host "访问地址：$url"
Write-Host '请保持此窗口运行；关闭窗口即停止服务。'
Write-Host ''

$browserJob = Start-Job -ScriptBlock {
    param($TargetUrl)
    for ($attempt = 0; $attempt -lt 40; $attempt++) {
        try {
            Invoke-WebRequest -Uri $TargetUrl -UseBasicParsing -TimeoutSec 1 | Out-Null
            Start-Process $TargetUrl
            return
        } catch {
            Start-Sleep -Milliseconds 250
        }
    }
} -ArgumentList $url

try {
    & $nodeCommand.Source $entryFile --serve --port 8765
} finally {
    if ($browserJob) {
        Stop-Job -Job $browserJob -ErrorAction SilentlyContinue
        Remove-Job -Job $browserJob -Force -ErrorAction SilentlyContinue
    }
}

if ($LASTEXITCODE -ne 0) {
    Write-Host "API Probe 已停止，退出代码：$LASTEXITCODE" -ForegroundColor Red
    Read-Host '按 Enter 键关闭窗口'
}
