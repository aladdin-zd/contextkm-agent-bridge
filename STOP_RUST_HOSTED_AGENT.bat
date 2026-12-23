@echo off
setlocal EnableExtensions EnableDelayedExpansion

cd /d "%~dp0"

set "PID_FILE=%~dp0.runtime\codexbridge-rust-agent.pid"

if not exist "%PID_FILE%" (
  echo No Rust hosted agent PID file found.
  exit /b 0
)

set /p PID=<"%PID_FILE%"
powershell -NoProfile -ExecutionPolicy Bypass -Command "Stop-Process -Id !PID! -Force -ErrorAction SilentlyContinue"
del "%PID_FILE%" >nul 2>nul

echo ContextKM Rust hosted agent stopped. PID: !PID!
