# Command line and terminal UI

The Windows app is one program, `codexbridge.exe`. ChatGPT and Gemini reach it
through the relay at:

```text
https://agent.contextkm.com/mcp
```

## Build

```powershell
cargo build --release
```

The binary is:

```text
target\release\codexbridge.exe
```

## Local Control Panel (recommended)

```powershell
target\release\codexbridge.exe ui
```

Or run `START_CODEXBRIDGE.bat`. It opens a control panel in your browser and runs
the relay agent in the same process. Closing the window stops both.

- Reachable only from this PC: it binds `127.0.0.1`, checks the `Host` header,
  needs the per-run login link printed in the console (session cookie), and every
  change needs a CSRF header and a JSON body.
- **Folders**: browse the allowed roots and set access per folder or subfolder:
  view, **create** (new `.md`/`.txt` files only; never changes an existing file,
  never creates folders, never writes in hidden folders like `.git`), edit,
  delete, shell, or **block**. The nearest rule wins, so a subfolder
  rule overrides its parent and a block rule hides a subfolder of a shared folder.
- **Shell** is its own permission. A shell command runs with your full Windows user
  rights and can reach files outside its folder; edit permission does not grant it.
  Rules saved before this version have shell off.
- Links/junctions cannot be exposed, and paths that leave a workspace through a
  link are refused.
- **Allowed roots**: `+ Add folder` opens a folder picker (drives → folders, or
  type a path). Added roots are saved as `extraAllowedRoots` in
  `~/.codexbridge/config.json`, next to any roots set with `CODEXBRIDGE_ALLOWED_ROOTS`,
  and the running agent picks them up without a restart. Adding a root exposes
  nothing; set access per folder as usual. Whole drives, links, folders already
  inside a root and the bridge's own `.codexbridge` folders are refused, and
  `.codexbridge` is never readable through a wider root. A root can be removed
  only after the access rules inside it are removed.
- Options: `--port 7681` (default), `--no-open`, `--no-agent`.

The first start after upgrading adds the `can_shell` column to the local database
and first writes a backup next to it: `codexbridge.sqlite.bak-<time>-add-can-shell`.

CLI equivalent: `codexbridge workspace expose <path> [--create] [--edit] [--delete] [--shell] [--block]`.

Gemini sessions (`CODEXBRIDGE_GOOGLE_CLIENTS=create`, the default) get the read
tools plus `create_file`. Rules that had edit before this version keep the
ability to create files; the first start writes a backup before adding the
`can_create` column.

## Terminal Cockpit

```powershell
target\release\codexbridge.exe tui
```

The TUI includes:

- Pairing card with the exact hosted Resource URL.
- Live status and doctor checks.
- Exposed folder permissions.
- Recent tasks and local approval.
- Paired-device cache.
- Hosted-agent status/log view.

Hotkeys:

```text
q / Esc  quit
p        create hosted pairing code
o        expose configured allowed roots from Workspaces tab
e        toggle edit permission for selected folder in Workspaces tab
x        toggle delete permission for selected folder in Workspaces tab
R        revoke selected folder exposure in Workspaces tab
a        approve selected task, or first task awaiting local approval outside Tasks tab
c        cancel selected task in Tasks tab
l        show selected task log in Logs tab
g        summarize selected task diff
Y        apply selected reviewed task to source
d        turn the Codex task runner on or off
m        toggle local approval manual/auto
s        pause/resume selected device in Devices tab
r        rotate selected device token in Devices tab
v        revoke selected device in Devices tab
1-6      switch tabs
left/right switch tabs
up/down  select workspace/task/device rows
```

## Hosted Agent

```powershell
target\release\codexbridge.exe agent --relay-url https://agent.contextkm.com
```

Or run:

```powershell
START_HOSTED_AGENT.bat
```

Stop it with:

```powershell
STOP_HOSTED_AGENT.bat
```

The background launcher writes the generated pairing code and polling output to:

```text
codexbridge-rust-agent.log
```

The Rust hosted agent:

- Requests a one-time hosted pairing code when no device token is available.
- Stores the device token in the OS keyring.
- Polls the hosted relay.
- Executes local public tools with allowed-root and folder-permission checks.
- Posts results back to the existing hosted relay.

## Commands

```powershell
codexbridge setup
codexbridge pair --relay-url https://agent.contextkm.com
codexbridge agent --relay-url https://agent.contextkm.com
codexbridge doctor
codexbridge self-test
codexbridge production-check --relay-url https://agent.contextkm.com
codexbridge config get
codexbridge workspace expose C:\Users\you\projects --edit
codexbridge workspace list
codexbridge task list
codexbridge task followup <task-id> "Please adjust the implementation"
codexbridge task log <task-id>
codexbridge task changes <task-id>
codexbridge task apply <task-id>
codexbridge device list
codexbridge device pause <device-id>
codexbridge device resume <device-id>
codexbridge device revoke <device-id>
codexbridge device rotate <device-id>
codexbridge security runners disable
codexbridge security runners enable
codexbridge security local-approval manual
codexbridge security local-approval auto
codexbridge tools
```

`codexbridge self-test` creates a temporary workspace, exposes it locally, and proves
`read`, `replace_in_file`, `write_file`, and `run_shell` work end-to-end without touching
your real project files.

`codexbridge production-check` verifies the hosted relay health, production MCP
tool surface, OAuth protection, local agent status, and local exposed edit roots.
Use `--strict-download` after the VPS `/download` page is redeployed so stale
download-page copy becomes a failing check instead of a warning.

## Compatibility Notes

- Existing `~\.codexbridge\config.json` and `auth.json` are still read.
- Existing SQLite state under `CODEXBRIDGE_STATE_DIR` is reused.
- New OpenAI API keys and hosted device tokens are stored in the OS keyring.
- OpenAI API key is optional for ChatGPT pairing; it only matters if the local Codex runner needs it.
- The older Node dashboard is still in `src/` but is no longer the main interface.
