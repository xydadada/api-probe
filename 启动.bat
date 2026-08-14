@echo off
where pwsh >nul 2>nul
if errorlevel 1 (
  echo PowerShell 7 is required to start API Probe.
  echo Install it with: winget install Microsoft.PowerShell
  pause
  exit /b 1
)
pwsh -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0启动.ps1"
