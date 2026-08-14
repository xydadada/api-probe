@echo off
chcp 65001 >nul
title API Probe - 多协议 API 测活工具
echo.
echo  ==========================================
echo    API Probe - 多协议 API 测活工具
echo  ==========================================
echo.
cd /d "%~dp0"

where node >nul 2>nul
if %errorlevel% neq 0 (
  echo  [错误] 未检测到 Node.js，请先安装: https://nodejs.org
  echo  安装后重新双击本文件。
  pause
  exit /b 1
)

echo  正在启动本地服务 ...
echo  启动后会自动打开浏览器，按 Ctrl+C 可停止
echo.
rem 等待本地服务真正可访问后再打开浏览器，避免首次打开时连接失败
start "" /b powershell.exe -NoProfile -WindowStyle Hidden -Command "$url='http://127.0.0.1:8765'; for ($i=0; $i -lt 40; $i++) { try { Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec 1 | Out-Null; Start-Process $url; break } catch { Start-Sleep -Milliseconds 250 } }"
node api-probe.mjs --serve --port 8765

pause
