@echo off
setlocal EnableExtensions EnableDelayedExpansion

cd /d "%~dp0"

set "BIN=%~dp0target\release\codexbridge.exe"
set "PID_FILE=%~dp0.runtime\codexbridge-rust-agent.pid"

if not exist "%~dp0.runtime" mkdir "%~dp0.runtime"

if not exist "%BIN%" (
  echo Building Rust ContextKM hosted agent...
  cargo build --release
  if errorlevel 1 exit /b %errorlevel%
)

if exist "%PID_FILE%" (
  set /p EXISTING_PID=<"%PID_FILE%"
  powershell -NoProfile -ExecutionPolicy Bypass -Command "if (Get-Process -Id !EXISTING_PID! -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }"
  if not errorlevel 1 (
    echo ContextKM Rust hosted agent is already running. PID: !EXISTING_PID!
    exit /b 0
  )
  del "%PID_FILE%" >nul 2>nul
)

powershell -NoProfile -ExecutionPolicy Bypass -Command "$p = Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','%~dp0run-rust-hosted-agent.ps1' -WorkingDirectory '%~dp0' -WindowStyle Hidden -PassThru; Set-Content -LiteralPath '%PID_FILE%' -Value $p.Id; Write-Host ('ContextKM Rust hosted agent started. PID: ' + $p.Id)"

echo Status: "%USERPROFILE%\.codexbridge\state\hosted-agent-status.json"
echo Log: "%~dp0codexbridge-rust-agent.log"
echo Use STOP_RUST_HOSTED_AGENT.bat to stop it.
