mod config;
mod doctor;
mod inspection;
mod models;
mod paths;
mod relay;
mod redact;
mod security;
mod store;
mod tasks;
mod tools;
mod tui;
mod ui_server;

use std::{
    fs,
    io::{self, Write},
    path::Path,
    time::Duration,
};

use anyhow::{Result, anyhow};
use clap::{Args, Parser, Subcommand};
use config::AppConfig;
use serde::Serialize;
use serde_json::{Value, json};
use store::Store;

#[derive(Parser)]
#[command(
    name = "codexbridge",
    version,
    about = "ContextKM Agent Bridge Rust local CLI/TUI"
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// Open the local control UI in the browser (127.0.0.1 only) and run the agent
    Ui(UiArgs),
    /// Open the Rust terminal cockpit.
    Tui,
    /// Guided first-run setup. Alias: init.
    Setup(SetupArgs),
    /// Compatibility alias for setup.
    Init(SetupArgs),
    /// Poll a hosted relay and execute local public tools.
    Agent(AgentArgs),
    /// Create a one-time hosted pairing code.
    Pair(PairArgs),
    /// Print local dependency/config checks.
    Doctor,
    /// Read or update config.
    Config {
        #[command(subcommand)]
        command: ConfigCommand,
    },
    /// Show or rotate the local owner password for local OAuth fallback.
    Owner {
        #[command(subcommand)]
        command: OwnerCommand,
    },
    /// Manage exposed folders and opened workspaces.
    Workspace {
        #[command(subcommand)]
        command: WorkspaceCommand,
    },
    /// Inspect and control delegated tasks.
    Task {
        #[command(subcommand)]
        command: TaskCommand,
    },
    /// Inspect local paired-device cache.
    Device {
        #[command(subcommand)]
        command: DeviceCommand,
    },
    /// Manage local owner security switches.
    Security {
        #[command(subcommand)]
        command: SecurityCommand,
    },
    /// Inspect local logs/status files.
    Logs(LogsArgs),
    /// Print public tool names exposed by the Rust agent.
    Tools,
    /// Run a temporary local proof for direct edit and shell tools.
    SelfTest,
    /// Check production relay, local agent status, and exposed edit roots.
    ProductionCheck(ProductionCheckArgs),
}

#[derive(Args, Clone)]
struct SetupArgs {
    #[arg(long)]
    force: bool,
    #[arg(long, value_delimiter = ',')]
    allowed_root: Vec<String>,
    #[arg(long, default_value = "http://127.0.0.1:7677")]
    public_base_url: String,
    #[arg(long, default_value_t = 7677)]
    port: u16,
    #[arg(long)]
    openai_api_key: Option<String>,
}

#[derive(Args)]
struct AgentArgs {
    #[arg(long, default_value = "https://agent.contextkm.com")]
    relay_url: String,
    #[arg(long)]
    token: Option<String>,
}

#[derive(Args)]
struct PairArgs {
    #[arg(long, default_value = "https://agent.contextkm.com")]
    relay_url: String,
    #[arg(long)]
    device_name: Option<String>,
}

#[derive(Subcommand)]
enum ConfigCommand {
    Get,
    Set { key: String, value: String },
    SetOpenaiKey { value: String },
}

#[derive(Subcommand)]
enum OwnerCommand {
    Show,
    Rotate,
}

#[derive(Subcommand)]
enum WorkspaceCommand {
    List,
    Open {
        path: String,
    },
    Expose {
        path: String,
        #[arg(long, default_value_t = true)]
        view: bool,
        /// Allow creating new .md/.txt files only (existing files stay unchanged).
        #[arg(long)]
        create: bool,
        #[arg(long)]
        edit: bool,
        #[arg(long)]
        delete: bool,
        /// Allow shell commands with cwd in this folder (full user rights).
        #[arg(long)]
        shell: bool,
        /// Block this folder and its subfolders, even if a parent is exposed.
        #[arg(long)]
        block: bool,
        #[arg(long)]
        label: Option<String>,
    },
    Remove {
        permission_id: String,
    },
}

#[derive(Subcommand)]
enum TaskCommand {
    List {
        #[arg(long)]
        workspace_id: Option<String>,
    },
    Get {
        task_id: String,
    },
    Create {
        workspace_id: String,
        prompt: String,
        #[arg(long)]
        base_ref: Option<String>,
    },
    ApproveLocal {
        task_id: String,
    },
    Approve {
        task_id: String,
    },
    Followup {
        task_id: String,
        prompt: String,
    },
    Cancel {
        task_id: String,
    },
    Log {
        task_id: String,
        #[arg(long)]
        max_bytes: Option<u64>,
    },
    Changes {
        task_id: String,
        #[arg(long)]
        max_bytes: Option<u64>,
    },
    Apply {
        task_id: String,
    },
}

#[derive(Subcommand)]
enum DeviceCommand {
    List,
    Pause { device_id: String },
    Resume { device_id: String },
    Revoke { device_id: String },
    Rotate { device_id: String },
}

#[derive(Subcommand)]
enum SecurityCommand {
    Status,
    Runners {
        #[command(subcommand)]
        command: RunnersCommand,
    },
    LocalApproval {
        #[command(subcommand)]
        command: LocalApprovalCommand,
    },
}

#[derive(Subcommand)]
enum RunnersCommand {
    Enable,
    Disable,
}

#[derive(Subcommand)]
enum LocalApprovalCommand {
    Manual,
    Auto,
}

#[derive(Args)]
struct UiArgs {
    /// Local port (127.0.0.1 only). Falls back to a random port if busy.
    #[arg(long, default_value_t = 7681)]
    port: u16,
    /// Do not open the browser automatically
    #[arg(long, default_value_t = false)]
    no_open: bool,
    /// Do not start the relay agent automatically
    #[arg(long, default_value_t = false)]
    no_agent: bool,
}

#[derive(Args)]
struct LogsArgs {
    #[arg(long, default_value_t = false)]
    agent_status: bool,
}

#[derive(Args)]
struct ProductionCheckArgs {
    #[arg(long, default_value = "https://agent.contextkm.com")]
    relay_url: String,
    #[arg(long, default_value_t = false)]
    strict_download: bool,
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    match cli.command.unwrap_or(Command::Ui(UiArgs { port: 7681, no_open: false, no_agent: false })) {
        Command::Ui(args) => {
            ui_server::run(ui_server::UiOptions {
                port: args.port,
                open_browser: !args.no_open,
                start_agent: !args.no_agent,
            })
            .await
        }
        Command::Tui => tui::run(load()?).await,
        Command::Setup(args) | Command::Init(args) => setup(args),
        Command::Agent(args) => {
            let mut config = load()?;
            apply_hosted_agent_defaults(&mut config, &args.relay_url);
            relay::run_agent(config, args.token, args.relay_url).await
        }
        Command::Pair(args) => {
            let config = load_relaxed()?;
            let pairing =
                relay::start_pairing(&args.relay_url, &config, args.device_name.as_deref()).await?;
            config::set_agent_token(&pairing.device_token).ok();
            relay::write_agent_status(
                &config,
                serde_json::json!({
                    "state": "waiting_for_approval",
                    "relayUrl": args.relay_url,
                    "resource": pairing.resource.clone(),
                    "deviceId": pairing.device_id.clone(),
                    "expiresAt": pairing.expires_at.clone(),
                    "pairingCode": pairing.pairing_code.clone(),
                    "generatedBy": "rust-cli-pair",
                }),
            )?;
            println!("Pair this local device with ChatGPT.");
            println!(
                "Resource: {}",
                pairing
                    .resource
                    .clone()
                    .unwrap_or_else(|| format!("{}/mcp", args.relay_url.trim_end_matches('/')))
            );
            println!("Pairing code: {}", pairing.pairing_code);
            println!("Device ID: {}", pairing.device_id);
            println!("Expires at: {}", pairing.expires_at);
            println!("Leave Owner password blank. It is only for the server admin.");
            Ok(())
        }
        Command::Doctor => {
            let config = load_relaxed()?;
            for check in doctor::run(&config) {
                println!(
                    "{} {}: {}",
                    if check.ok { "ok " } else { "bad" },
                    check.name,
                    check.detail
                );
            }
            Ok(())
        }
        Command::Config { command } => config_command(command),
        Command::Owner { command } => owner_command(command),
        Command::Workspace { command } => workspace_command(command),
        Command::Task { command } => task_command(command),
        Command::Device { command } => device_command(command),
        Command::Security { command } => security_command(command),
        Command::Logs(args) => logs_command(args),
        Command::Tools => {
            println!("{}", tools::PUBLIC_TOOL_NAMES.join("\n"));
            Ok(())
        }
        Command::SelfTest => self_test_command().await,
        Command::ProductionCheck(args) => production_check_command(args).await,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SmokeCheck {
    name: &'static str,
    ok: bool,
    required: bool,
    detail: String,
}

async fn production_check_command(args: ProductionCheckArgs) -> Result<()> {
    let relay_url = args.relay_url.trim_end_matches('/').to_string();
    let resource = format!("{relay_url}/mcp");
    let config = load_relaxed()?;
    let store = Store::open(&config.state_dir)?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()?;
    let mut checks = Vec::new();

    let local_tool_names = tools::PUBLIC_TOOL_NAMES.join(",");
    checks.push(SmokeCheck {
        name: "local_tool_surface",
        ok: ["replace_in_file", "write_file", "run_shell"]
            .into_iter()
            .all(|name| tools::PUBLIC_TOOL_NAMES.contains(&name)),
        required: true,
        detail: local_tool_names,
    });

    let editable_roots = store
        .list_folder_permissions()?
        .into_iter()
        .filter(|permission| permission.can_edit)
        .map(|permission| permission.path)
        .collect::<Vec<_>>();
    checks.push(SmokeCheck {
        name: "local_edit_permissions",
        ok: !editable_roots.is_empty(),
        required: true,
        detail: editable_roots.join(", "),
    });

    let status_path = Path::new(&config.state_dir).join("hosted-agent-status.json");
    let agent_status_text = fs::read_to_string(&status_path);
    let agent_status = agent_status_text
        .as_ref()
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(text).ok());
    let status_resource = agent_status
        .as_ref()
        .and_then(|status| status.get("resource"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    let status_state = agent_status
        .as_ref()
        .and_then(|status| status.get("state"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    checks.push(SmokeCheck {
        name: "local_agent_status",
        ok: status_resource == resource
            && matches!(status_state, "waiting_for_approval" | "paired_and_polling"),
        required: true,
        detail: match (&agent_status_text, &agent_status) {
            (Ok(_), Some(status)) => status.to_string(),
            (Ok(text), None) => format!(
                "invalid JSON in {} ({} bytes)",
                status_path.display(),
                text.len()
            ),
            (Err(_), _) => format!("missing {}", status_path.display()),
        },
    });

    match client.get(format!("{relay_url}/healthz")).send().await {
        Ok(response) if response.status().is_success() => {
            let health = response.json::<Value>().await?;
            let relay_tools = health
                .get("mcpToolNames")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            checks.push(SmokeCheck {
                name: "relay_health",
                ok: health.get("ok").and_then(Value::as_bool) == Some(true),
                required: true,
                detail: health.to_string(),
            });
            // A hardened relay hides its configuration from unauthenticated callers.
            let details_hidden = health.get("mcpToolNames").is_none();
            checks.push(SmokeCheck {
                name: "relay_direct_tools",
                ok: details_hidden || health
                    .get("directFileToolsEnabled")
                    .and_then(Value::as_bool)
                    == Some(true)
                    && health.get("shellToolEnabled").and_then(Value::as_bool) == Some(true)
                    && ["replace_in_file", "write_file", "run_shell"]
                        .into_iter()
                        .all(|name| relay_tools.iter().any(|tool| tool == name)),
                required: !details_hidden,
                detail: if details_hidden {
                    "relay hides tool details from the public (expected)".into()
                } else {
                    relay_tools.join(",")
                },
            });
        }
        Ok(response) => checks.push(SmokeCheck {
            name: "relay_health",
            ok: false,
            required: true,
            detail: format!("HTTP {}", response.status()),
        }),
        Err(error) => checks.push(SmokeCheck {
            name: "relay_health",
            ok: false,
            required: true,
            detail: error.to_string(),
        }),
    }

    let initialize = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": { "name": "codexbridge-production-check", "version": "0.0.0" }
        }
    });
    match client
        .post(&resource)
        .header("accept", "application/json, text/event-stream")
        .json(&initialize)
        .send()
        .await
    {
        Ok(response) => checks.push(SmokeCheck {
            name: "mcp_requires_oauth",
            ok: response.status().as_u16() == 401,
            required: true,
            detail: format!("HTTP {}", response.status()),
        }),
        Err(error) => checks.push(SmokeCheck {
            name: "mcp_requires_oauth",
            ok: false,
            required: true,
            detail: error.to_string(),
        }),
    }

    match client.get(format!("{relay_url}/download")).send().await {
        Ok(response) if response.status().is_success() => {
            let html = response.text().await?;
            let rust_command = "target\\release\\codexbridge.exe ui".to_string();
            checks.push(SmokeCheck {
                name: "download_page_rust_command",
                ok: html.contains(&rust_command),
                required: args.strict_download,
                detail: if html.contains(&rust_command) {
                    rust_command
                } else {
                    "download page still appears to advertise the legacy Node command".into()
                },
            });
        }
        Ok(response) => checks.push(SmokeCheck {
            name: "download_page_rust_command",
            ok: false,
            required: args.strict_download,
            detail: format!("HTTP {}", response.status()),
        }),
        Err(error) => checks.push(SmokeCheck {
            name: "download_page_rust_command",
            ok: false,
            required: args.strict_download,
            detail: error.to_string(),
        }),
    }

    let ok = checks.iter().all(|check| check.ok || !check.required);
    print_json(&json!({
        "ok": ok,
        "relayUrl": relay_url,
        "resource": resource,
        "checks": checks,
    }))?;
    if ok {
        Ok(())
    } else {
        Err(anyhow!("production-check found failing required checks"))
    }
}

async fn self_test_command() -> Result<()> {
    let temp = tempfile::Builder::new()
        .prefix("codexbridge-selftest-")
        .tempdir()?;
    let root = temp.path().to_path_buf();
    fs::write(root.join("sample.txt"), "hello\n")?;

    let mut config = load_relaxed()?;
    config.allowed_roots = vec![paths::normalize_path(&root)];
    config.state_dir = paths::normalize_path(root.join("state"));
    config.worktree_root = paths::normalize_path(root.join("worktrees"));
    config.runner = "mock".into();
    config.direct_file_tools_enabled = true;
    config.shell_tool_enabled = true;

    let store = Store::open(&config.state_dir)?;
    store.upsert_folder_permission(
        &paths::normalize_path(&root),
        Some("self-test"),
        models::PermissionFlags { view: true, create: true, edit: true, delete: false, shell: true },
    )?;

    let opened = tools::open_workspace(&config, &store, paths::normalize_path(&root))?;
    let workspace_id = json_string(&opened, "workspaceId")?;
    let mut checks = Vec::new();

    let read = tools::execute(
        "read",
        json!({ "workspaceId": workspace_id, "path": "sample.txt", "limit": 20 }),
        &config,
        &store,
    )
    .await?;
    expect_contains(&read, "content", "hello", "read sample.txt")?;
    checks.push("read");

    let replaced = tools::execute(
        "replace_in_file",
        json!({
            "workspaceId": workspace_id,
            "path": "sample.txt",
            "oldText": "hello\n",
            "newText": "hello rust\n",
            "expectedReplacements": 1
        }),
        &config,
        &store,
    )
    .await?;
    expect_u64(&replaced, "replacements", 1, "replace_in_file sample.txt")?;
    checks.push("replace_in_file");

    let reread = tools::execute(
        "read",
        json!({ "workspaceId": workspace_id, "path": "sample.txt", "limit": 40 }),
        &config,
        &store,
    )
    .await?;
    expect_contains(&reread, "content", "hello rust", "read replaced sample.txt")?;

    let written = tools::execute(
        "write_file",
        json!({
            "workspaceId": workspace_id,
            "path": "nested/out.txt",
            "content": "ok\n",
            "createDirs": true
        }),
        &config,
        &store,
    )
    .await?;
    expect_u64(&written, "bytes", 3, "write_file nested/out.txt")?;
    checks.push("write_file");

    let shell_command = if cfg!(windows) {
        "Get-Content -Raw .\\nested\\out.txt"
    } else {
        "cat ./nested/out.txt"
    };
    let shell = tools::execute(
        "run_shell",
        json!({
            "workspaceId": workspace_id,
            "cwd": ".",
            "command": shell_command,
            "timeoutMs": 10_000,
            "maxOutputBytes": 4_000
        }),
        &config,
        &store,
    )
    .await?;
    expect_contains(&shell, "stdout", "ok", "run_shell reads written file")?;
    checks.push("run_shell");

    let delete_command = if cfg!(windows) {
        "Remove-Item .\\sample.txt"
    } else {
        "rm ./sample.txt"
    };
    match tools::execute(
        "run_shell",
        json!({
            "workspaceId": workspace_id,
            "cwd": ".",
            "command": delete_command,
            "timeoutMs": 10_000,
            "maxOutputBytes": 4_000
        }),
        &config,
        &store,
    )
    .await
    {
        Ok(_) => {
            return Err(anyhow!(
                "run_shell destructive command unexpectedly succeeded without delete permission"
            ));
        }
        Err(error) if error.to_string().contains("delete access") => {
            if !root.join("sample.txt").is_file() {
                return Err(anyhow!(
                    "run_shell delete guard rejected the command after file deletion"
                ));
            }
            checks.push("run_shell_delete_guard");
        }
        Err(error) => return Err(anyhow!("unexpected run_shell delete guard error: {error}")),
    }

    print_json(&json!({
        "ok": true,
        "workspaceId": workspace_id,
        "root": paths::normalize_path(&root),
        "checks": checks,
        "note": "temporary workspace removed after process exit"
    }))
}

fn json_string(value: &Value, field: &str) -> Result<String> {
    value
        .get(field)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| anyhow!("{field} missing from tool response"))
}

fn expect_contains(value: &Value, field: &str, needle: &str, label: &str) -> Result<()> {
    let text = value
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("{label}: {field} missing"))?;
    if text.contains(needle) {
        Ok(())
    } else {
        Err(anyhow!("{label}: expected {field} to contain {needle:?}"))
    }
}

fn expect_u64(value: &Value, field: &str, expected: u64, label: &str) -> Result<()> {
    let actual = value
        .get(field)
        .and_then(Value::as_u64)
        .ok_or_else(|| anyhow!("{label}: {field} missing"))?;
    if actual == expected {
        Ok(())
    } else {
        Err(anyhow!(
            "{label}: expected {field}={expected}, got {actual}"
        ))
    }
}

fn setup(args: SetupArgs) -> Result<()> {
    let roots = if args.allowed_root.is_empty() {
        let answer = prompt(&format!(
            "Allowed project roots (comma-separated) [{}]: ",
            std::env::current_dir()?.display()
        ))?;
        if answer.trim().is_empty() {
            vec![std::env::current_dir()?.display().to_string()]
        } else {
            paths::split_path_list(&answer)
        }
    } else {
        args.allowed_root
    };
    let (config_file, auth_file, owner) =
        config::setup_config(roots.clone(), args.public_base_url, args.port, args.force)?;
    if let Some(key) = args.openai_api_key {
        config::set_openai_api_key(&key)?;
    }
    let config = load_relaxed()?;
    let store = Store::open(&config.state_dir)?;
    for root in roots {
        store.upsert_folder_permission(
            &paths::normalize_path(root),
            Some("setup root"),
            // View only: edit/delete/shell are granted per folder from the local UI.
            models::PermissionFlags { view: true, ..Default::default() },
        )?;
    }
    println!("Config written: {}", config_file.display());
    println!("Auth written: {}", auth_file.display());
    println!("Owner password: {owner}");
    println!("OpenAI API key is optional and stored in OS keyring when provided.");
    Ok(())
}

fn config_command(command: ConfigCommand) -> Result<()> {
    match command {
        ConfigCommand::Get => {
            println!(
                "{}",
                serde_json::to_string_pretty(&config::read_persisted_config()?)?
            );
            Ok(())
        }
        ConfigCommand::Set { key, value } => {
            config::set_config_value(&key, &value)?;
            println!("set {key}");
            Ok(())
        }
        ConfigCommand::SetOpenaiKey { value } => {
            config::set_openai_api_key(&value)?;
            println!("OpenAI API key stored in OS keyring.");
            Ok(())
        }
    }
}

fn owner_command(command: OwnerCommand) -> Result<()> {
    match command {
        OwnerCommand::Show => println!("{}", config::show_owner_token()?),
        OwnerCommand::Rotate => println!("New owner password: {}", config::rotate_owner_token()?),
    }
    Ok(())
}

fn workspace_command(command: WorkspaceCommand) -> Result<()> {
    let config = load()?;
    let store = Store::open(&config.state_dir)?;
    match command {
        WorkspaceCommand::List => print_json(&serde_json::json!({
            "permissions": store.list_folder_permissions()?,
            "workspaces": store.list_workspaces()?,
        })),
        WorkspaceCommand::Open { path } => {
            let value = tools::open_workspace(&config, &store, path)?;
            print_json(&value)
        }
        WorkspaceCommand::Expose {
            path,
            view,
            create,
            edit,
            delete,
            shell,
            block,
            label,
        } => {
            let permission = store.upsert_folder_permission(
                &paths::normalize_path(path),
                label.as_deref(),
                if block {
                    models::PermissionFlags::default()
                } else {
                    models::PermissionFlags { view, create, edit, delete, shell }
                },
            )?;
            print_json(&permission)
        }
        WorkspaceCommand::Remove { permission_id } => print_json(
            &serde_json::json!({ "removed": store.delete_folder_permission(&permission_id)? }),
        ),
    }
}

fn task_command(command: TaskCommand) -> Result<()> {
    let config = load()?;
    let store = Store::open(&config.state_dir)?;
    match command {
        TaskCommand::List { workspace_id } => {
            print_json(&serde_json::json!({ "tasks": store.list_tasks(workspace_id.as_deref())? }))
        }
        TaskCommand::Get { task_id } => print_json(&tasks::get_task(&store, &config, &task_id)?),
        TaskCommand::Create {
            workspace_id,
            prompt,
            base_ref,
        } => print_json(&tasks::create_task(
            &store,
            &config,
            &workspace_id,
            &prompt,
            base_ref.as_deref(),
        )?),
        TaskCommand::ApproveLocal { task_id } => {
            print_json(&tasks::approve_local_task(&store, &config, &task_id)?)
        }
        TaskCommand::Approve { task_id } => print_json(&tasks::approve_followup(
            &store,
            &config,
            &task_id,
            Some(true),
            None,
        )?),
        TaskCommand::Followup { task_id, prompt } => print_json(&tasks::approve_followup(
            &store,
            &config,
            &task_id,
            None,
            Some(&prompt),
        )?),
        TaskCommand::Cancel { task_id } => print_json(&tasks::cancel_task(&store, &task_id)?),
        TaskCommand::Log { task_id, max_bytes } => {
            println!(
                "{}",
                tasks::read_task_log(&store, &config, &task_id, max_bytes)?
            );
            Ok(())
        }
        TaskCommand::Changes { task_id, max_bytes } => print_json(&tasks::show_changes_for_task(
            &store, &config, &task_id, max_bytes,
        )?),
        TaskCommand::Apply { task_id } => {
            print_json(&tasks::apply_changes_to_source(&store, &config, &task_id)?)
        }
    }
}

fn device_command(command: DeviceCommand) -> Result<()> {
    let config = load_relaxed()?;
    let store = Store::open(&config.state_dir)?;
    match command {
        DeviceCommand::List => print_json(&serde_json::json!({ "devices": store.list_devices()? })),
        DeviceCommand::Pause { device_id } => {
            print_json(&store.update_device_status(&device_id, "paused")?)
        }
        DeviceCommand::Resume { device_id } => {
            print_json(&store.update_device_status(&device_id, "active")?)
        }
        DeviceCommand::Revoke { device_id } => {
            print_json(&store.update_device_status(&device_id, "revoked")?)
        }
        DeviceCommand::Rotate { device_id } => {
            let (device, token) = store.rotate_device_token(&device_id)?;
            print_json(&serde_json::json!({ "device": device, "deviceToken": token }))
        }
    }
}

fn security_command(command: SecurityCommand) -> Result<()> {
    let config = load_relaxed()?;
    let store = Store::open(&config.state_dir)?;
    match command {
        SecurityCommand::Status => print_json(&serde_json::json!({
            "runnersDisabled": store.get_security_flag("runners_disabled")?.as_deref() == Some("1"),
            "requireLocalApproval": match store.get_security_flag("require_local_approval")?.as_deref() {
                Some("1") => true,
                Some("0") => false,
                _ => config.require_local_approval,
            },
        })),
        SecurityCommand::Runners {
            command: RunnersCommand::Enable,
        } => {
            store.set_security_flag("runners_disabled", "0")?;
            store.add_audit_event("runners_enabled", serde_json::json!({}))?;
            print_json(&serde_json::json!({ "ok": true, "runnersDisabled": false }))
        }
        SecurityCommand::Runners {
            command: RunnersCommand::Disable,
        } => {
            store.set_security_flag("runners_disabled", "1")?;
            store.add_audit_event("runners_disabled", serde_json::json!({}))?;
            print_json(&serde_json::json!({ "ok": true, "runnersDisabled": true }))
        }
        SecurityCommand::LocalApproval {
            command: LocalApprovalCommand::Manual,
        } => {
            store.set_security_flag("require_local_approval", "1")?;
            store.add_audit_event("local_approval_manual", serde_json::json!({}))?;
            print_json(&serde_json::json!({ "ok": true, "requireLocalApproval": true }))
        }
        SecurityCommand::LocalApproval {
            command: LocalApprovalCommand::Auto,
        } => {
            store.set_security_flag("require_local_approval", "0")?;
            store.add_audit_event("local_approval_auto", serde_json::json!({}))?;
            print_json(&serde_json::json!({ "ok": true, "requireLocalApproval": false }))
        }
    }
}

fn logs_command(args: LogsArgs) -> Result<()> {
    let config = load_relaxed()?;
    let path = if args.agent_status {
        Path::new(&config.state_dir).join("hosted-agent-status.json")
    } else {
        Path::new(&config.state_dir).join("hosted-agent-status.json")
    };
    println!(
        "{}",
        std::fs::read_to_string(path).unwrap_or_else(|_| "No log/status file found.".into())
    );
    Ok(())
}

fn load() -> Result<AppConfig> {
    config::load_config()
}

fn load_relaxed() -> Result<AppConfig> {
    config::load_config()
}

pub(crate) fn apply_hosted_agent_defaults(config: &mut AppConfig, relay_url: &str) {
    config.relay_url = Some(relay_url.trim_end_matches('/').to_string());
    config.public_base_url = relay_url.trim_end_matches('/').to_string();
    config.auth_mode = "tunnel".into();
    config.public_review_mode = true;
    config.session_mcp_enabled = false;
    config.direct_file_tools_enabled = true;
    config.shell_tool_enabled = true;
    config.require_local_approval = true;
    if config.codex_args.is_empty() {
        config.codex_args = vec![
            "--ask-for-approval".into(),
            "never".into(),
            "exec".into(),
            "--sandbox".into(),
            "workspace-write".into(),
            "{{prompt}}".into(),
        ];
    }
}

fn print_json(value: &impl serde::Serialize) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(value)?);
    Ok(())
}

fn prompt(label: &str) -> Result<String> {
    print!("{label}");
    io::stdout().flush()?;
    let mut value = String::new();
    io::stdin().read_line(&mut value)?;
    Ok(value.trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosted_agent_defaults_enable_required_tools() {
        let mut config = AppConfig {
            app_name: "ContextKM Agent Bridge".into(),
            host: "127.0.0.1".into(),
            port: 7677,
            public_base_url: "http://127.0.0.1:7677".into(),
            allowed_hosts: vec![],
            allowed_roots: vec![r"C:\Users\you\projects".into()],
            config_dir: r"C:\Users\you\.codexbridge".into(),
            state_dir: r"C:\Users\you\.codexbridge\state".into(),
            worktree_root: r"C:\Users\you\.codexbridge\worktrees".into(),
            auth_mode: "oauth".into(),
            owner_token: None,
            openai_api_key: None,
            runner: "codex".into(),
            codex_command: "codex".into(),
            codex_args: vec![],
            public_review_mode: false,
            session_mcp_enabled: true,
            direct_file_tools_enabled: false,
            shell_tool_enabled: false,
            bridge_mode: "local".into(),
            agent_token: None,
            relay_url: None,
            relay_poll_timeout_ms: 25_000,
            max_relay_job_age_ms: 300_000,
            require_local_approval: false,
            secret_path_denylist: vec![],
            max_task_runtime_ms: 1,
            max_task_log_bytes: 1,
            max_patch_bytes: 1,
            max_shell_runtime_ms: 1,
            max_shell_output_bytes: 1,
            max_followup_rounds: 1,
            allow_administrator_agent: false,
            cloudflare_access_client_id: None,
            cloudflare_access_client_secret: None,
            log_requests: true,
        };

        apply_hosted_agent_defaults(&mut config, "https://agent.contextkm.com/");

        assert_eq!(
            config.relay_url.as_deref(),
            Some("https://agent.contextkm.com")
        );
        assert_eq!(config.public_base_url, "https://agent.contextkm.com");
        assert_eq!(config.auth_mode, "tunnel");
        assert!(config.public_review_mode);
        assert!(!config.session_mcp_enabled);
        assert!(config.direct_file_tools_enabled);
        assert!(config.shell_tool_enabled);
        assert!(config.require_local_approval);
        assert!(config.codex_args.contains(&"{{prompt}}".to_string()));
    }
}
