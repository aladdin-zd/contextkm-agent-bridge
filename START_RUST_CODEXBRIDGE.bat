@echo off
setlocal EnableExtensions

cd /d "%~dp0"

set "BIN=%~dp0target\release\codexbridge.exe"

if not exist "%BIN%" (
  echo Building Rust ContextKM local app...
  cargo build --release
  if errorlevel 1 exit /b %errorlevel%
)

set "CODEXBRIDGE_APP_NAME=ContextKM Agent Bridge"
set "CODEXBRIDGE_RELAY_URL=https://agent.contextkm.com"
set "CODEXBRIDGE_STATE_DIR=%USERPROFILE%\.codexbridge\state"
set "CODEXBRIDGE_WORKTREE_ROOT=%USERPROFILE%\.codexbridge\worktrees"
set "CODEXBRIDGE_RUNNER=codex"
set "CODEXBRIDGE_CODEX_ARGS_JSON=["--ask-for-approval","never","exec","--sandbox","workspace-write","{{prompt}}"]"
set "CODEXBRIDGE_AUTH_MODE=tunnel"
set "CODEXBRIDGE_PUBLIC_BASE_URL=https://agent.contextkm.com"
set "CODEXBRIDGE_PUBLIC_REVIEW_MODE=1"
set "CODEXBRIDGE_SESSION_MCP_TOOLS=0"
set "CODEXBRIDGE_DIRECT_FILE_TOOLS=1"
set "CODEXBRIDGE_SHELL_TOOL=1"
set "CODEXBRIDGE_MAX_SHELL_RUNTIME_MS=120000"
set "CODEXBRIDGE_MAX_SHELL_OUTPUT_BYTES=200000"
set "CODEXBRIDGE_REQUIRE_LOCAL_APPROVAL=1"

rem Opens the local control panel (127.0.0.1 only) in the browser and runs the agent.
"%BIN%" ui
