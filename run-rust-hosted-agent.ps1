$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

$bin = Join-Path $root "target\release\codexbridge.exe"
$logFile = Join-Path $root "codexbridge-rust-agent.log"

if (!(Test-Path -LiteralPath $bin)) {
  cargo build --release
}

$env:CODEXBRIDGE_APP_NAME = "ContextKM Agent Bridge"
$env:CODEXBRIDGE_RELAY_URL = "https://agent.contextkm.com"
$env:CODEXBRIDGE_STATE_DIR = "$env:USERPROFILE\.codexbridge\state"
$env:CODEXBRIDGE_WORKTREE_ROOT = "$env:USERPROFILE\.codexbridge\worktrees"
$env:CODEXBRIDGE_RUNNER = "codex"
$env:CODEXBRIDGE_CODEX_ARGS_JSON = '["--ask-for-approval","never","exec","--sandbox","workspace-write","{{prompt}}"]'
$env:CODEXBRIDGE_AUTH_MODE = "tunnel"
$env:CODEXBRIDGE_PUBLIC_BASE_URL = "https://agent.contextkm.com"
$env:CODEXBRIDGE_PUBLIC_REVIEW_MODE = "1"
$env:CODEXBRIDGE_SESSION_MCP_TOOLS = "0"
$env:CODEXBRIDGE_DIRECT_FILE_TOOLS = "1"
$env:CODEXBRIDGE_SHELL_TOOL = "1"
$env:CODEXBRIDGE_MAX_SHELL_RUNTIME_MS = "120000"
$env:CODEXBRIDGE_MAX_SHELL_OUTPUT_BYTES = "200000"
$env:CODEXBRIDGE_REQUIRE_LOCAL_APPROVAL = "1"

& $bin agent --relay-url https://agent.contextkm.com *> $logFile
