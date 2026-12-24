use std::{
    fs,
    path::{Path, PathBuf},
    process::Stdio,
};

use anyhow::{Context, Result, anyhow};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{io::AsyncReadExt, process::Command, time};

use crate::{
    config::AppConfig,
    inspection::{find_files, grep_files, list_directory, read_text_file},
    models::{AgentsFile, OpenWorkspaceResult},
    paths::{assert_allowed_path, normalize_path, resolve_workspace_path},
    security::{assert_non_secret_path, is_secret_like_path, redact_file_secrets, redact_secrets},
    store::Store,
    tasks,
};

pub const PUBLIC_TOOL_NAMES: &[&str] = &[
    "open_workspace",
    "create_task",
    "get_task",
    "list_tasks",
    "read_task_log",
    "show_changes",
    "apply_task_changes",
    "approve_followup",
    "cancel_task",
    "read",
    "ls",
    "glob",
    "grep",
    "replace_in_file",
    "write_file",
    "create_file",
    "run_shell",
];

/// Extensions `create_file` may produce: plain text only, never anything executable.
const CREATE_FILE_EXTENSIONS: &[&str] = &["md", "txt"];
const CREATE_FILE_MAX_BYTES: usize = 1_000_000;

pub async fn execute(tool: &str, input: Value, config: &AppConfig, store: &Store) -> Result<Value> {
    match tool {
        "open_workspace" => {
            open_workspace(config, store, string_field(&input, "path")?).map(to_value)
        }
        "create_task" => Ok(to_value(tasks::create_task(
            store,
            config,
            &string_field(&input, "workspaceId")?,
            &string_field(&input, "prompt")?,
            optional_string(&input, "baseRef").as_deref(),
        )?)),
        "get_task" => Ok(to_value(tasks::get_task(
            store,
            config,
            &string_field(&input, "taskId")?,
        )?)),
        "list_tasks" => Ok(
            json!({ "tasks": store.list_tasks(optional_string(&input, "workspaceId").as_deref())? }),
        ),
        "read_task_log" => Ok(json!({
            "log": tasks::read_task_log(store, config, &string_field(&input, "taskId")?, optional_u64(&input, "maxBytes"))?
        })),
        "show_changes" => Ok(to_value(tasks::show_changes_for_task(
            store,
            config,
            &string_field(&input, "taskId")?,
            optional_u64(&input, "patchMaxBytes"),
        )?)),
        "apply_task_changes" => {
            tasks::apply_changes_to_source(store, config, &string_field(&input, "taskId")?)
        }
        "approve_followup" => Ok(to_value(tasks::approve_followup(
            store,
            config,
            &string_field(&input, "taskId")?,
            optional_bool(&input, "approve"),
            optional_string(&input, "prompt").as_deref(),
        )?)),
        "cancel_task" => Ok(to_value(tasks::cancel_task(
            store,
            &string_field(&input, "taskId")?,
        )?)),
        "read" => read_file_tool(config, store, &input),
        "ls" => list_tool(config, store, &input),
        "glob" => glob_tool(config, store, &input),
        "grep" => grep_tool(config, store, &input),
        "replace_in_file" => replace_in_file_tool(config, store, &input),
        "write_file" => write_file_tool(config, store, &input),
        "create_file" => create_file_tool(config, store, &input),
        "run_shell" => run_shell_tool(config, store, &input).await,
        _ => Err(anyhow!("Unsupported public tool: {tool}")),
    }
}

pub fn open_workspace(config: &AppConfig, store: &Store, path: String) -> Result<Value> {
    let root = assert_allowed_path(path, &config.allowed_roots)?;
    if !root.is_dir() {
        return Err(anyhow!(
            "Workspace root must be a directory: {}",
            root.display()
        ));
    }
    let permission = store
        .find_folder_permission_for_path(&root)?
        .ok_or_else(|| anyhow!("Folder is not exposed to AI apps: {}", root.display()))?;
    if !permission.can_view {
        return Err(anyhow!(
            "Folder is not exposed for view access: {}",
            root.display()
        ));
    }
    let workspace = store.create_workspace(&normalize_path(&root))?;
    let agents_files = load_root_agents_files(&root)?;
    let available_agents_files = find_available_agents_files(&root, &agents_files)?;
    Ok(to_value(OpenWorkspaceResult {
        workspace_id: workspace.id,
        root: workspace.root,
        permission,
        agents_files,
        available_agents_files,
    }))
}

fn read_file_tool(config: &AppConfig, store: &Store, input: &Value) -> Result<Value> {
    let (workspace_root, resolved) = workspace_path(config, store, input, "path", "view")?;
    assert_non_secret_path(&resolved, &workspace_root, &config.secret_path_denylist)?;
    let content = read_text_file(
        &resolved,
        optional_u64(input, "offset").unwrap_or(0) as usize,
        optional_u64(input, "limit").unwrap_or(400) as usize,
    )?;
    let content = redact_file_secrets(&resolved, &content);
    Ok(json!({ "path": normalize_path(resolved), "content": content }))
}

fn list_tool(config: &AppConfig, store: &Store, input: &Value) -> Result<Value> {
    let (workspace_root, resolved) = workspace_path(config, store, input, "path", "view")?;
    assert_non_secret_path(&resolved, &workspace_root, &config.secret_path_denylist)?;
    let entries: Vec<_> = list_directory(&resolved)?
        .into_iter()
        .filter(|entry| {
            !is_secret_like_path(
                &resolved.join(&entry.name),
                &workspace_root,
                &config.secret_path_denylist,
            )
        })
        .collect();
    Ok(json!({ "path": normalize_path(resolved), "entries": entries }))
}

fn glob_tool(config: &AppConfig, store: &Store, input: &Value) -> Result<Value> {
    let workspace = store.get_workspace(&string_field(input, "workspaceId")?)?;
    let root = PathBuf::from(&workspace.root);
    require_permission(store, &root, "view")?;
    let pattern = string_field(input, "pattern")?;
    let files = find_files(
        &root,
        &pattern,
        optional_u64(input, "maxResults").unwrap_or(200).min(1000) as usize,
        |path| is_secret_like_path(path, &root, &config.secret_path_denylist),
    )?;
    Ok(json!({ "files": files }))
}

fn grep_tool(config: &AppConfig, store: &Store, input: &Value) -> Result<Value> {
    let workspace = store.get_workspace(&string_field(input, "workspaceId")?)?;
    let root = PathBuf::from(&workspace.root);
    require_permission(store, &root, "view")?;
    let scoped = optional_string(input, "path")
        .map(|path| resolve_workspace_path(&root, &path))
        .transpose()?;
    if let Some(path) = &scoped {
        require_permission(store, path, "view")?;
        assert_non_secret_path(path, &root, &config.secret_path_denylist)?;
    }
    let matches = grep_files(
        &root,
        &string_field(input, "query")?,
        scoped.as_deref(),
        optional_string(input, "include").as_deref(),
        optional_u64(input, "maxResults").unwrap_or(100).min(1000) as usize,
        |path| is_secret_like_path(path, &root, &config.secret_path_denylist),
        redact_file_secrets,
    )?;
    Ok(json!({ "matches": matches }))
}

fn replace_in_file_tool(config: &AppConfig, store: &Store, input: &Value) -> Result<Value> {
    if !config.direct_file_tools_enabled {
        return Err(anyhow!("Direct file tools are not enabled."));
    }
    let (root, resolved) = workspace_path(config, store, input, "path", "edit")?;
    assert_non_secret_path(&resolved, &root, &config.secret_path_denylist)?;
    let old = string_field(input, "oldText")?;
    let new = string_field(input, "newText")?;
    let expected = optional_u64(input, "expectedReplacements").unwrap_or(1) as usize;
    let current = fs::read_to_string(&resolved)?;
    let count = current.matches(&old).count();
    if count != expected {
        return Err(anyhow!(
            "Expected {expected} replacement(s), found {count}."
        ));
    }
    let updated = current.replace(&old, &new);
    fs::write(&resolved, &updated)?;
    Ok(
        json!({ "path": normalize_path(resolved), "replacements": count, "sha256": sha256_hex(&updated) }),
    )
}

fn write_file_tool(config: &AppConfig, store: &Store, input: &Value) -> Result<Value> {
    if !config.direct_file_tools_enabled {
        return Err(anyhow!("Direct file tools are not enabled."));
    }
    let (root, resolved) = workspace_path(config, store, input, "path", "edit")?;
    assert_non_secret_path(&resolved, &root, &config.secret_path_denylist)?;
    let current = fs::read_to_string(&resolved).unwrap_or_default();
    if let Some(expected) = optional_string(input, "expectedSha256") {
        if sha256_hex(&current) != expected {
            return Err(anyhow!("Current file hash does not match expectedSha256."));
        }
    }
    if optional_bool(input, "createDirs").unwrap_or(false) {
        if let Some(parent) = resolved.parent() {
            fs::create_dir_all(parent)?;
        }
    }
    let content = string_field(input, "content")?;
    fs::write(&resolved, &content)?;
    Ok(
        json!({ "path": normalize_path(resolved), "bytes": content.len(), "sha256": sha256_hex(&content) }),
    )
}

/// Creates a new .md/.txt file. Never overwrites, appends to, or follows an existing
/// file or link, and never creates directories. Needs the folder's `create` grant.
fn create_file_tool(config: &AppConfig, store: &Store, input: &Value) -> Result<Value> {
    let (root, resolved) = workspace_path(config, store, input, "path", "create")?;
    assert_non_secret_path(&resolved, &root, &config.secret_path_denylist)?;
    check_new_text_file_name(&resolved)?;
    // No files inside hidden folders such as .git, .github or .vscode.
    if crate::paths::to_posix_relative(&resolved, &root)
        .split('/')
        .any(|segment| segment.starts_with('.') && segment != ".")
    {
        return Err(anyhow!("create_file does not write inside hidden folders: {}", resolved.display()));
    }
    let content = input
        .get("content")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("content is required"))?;
    if content.len() > CREATE_FILE_MAX_BYTES {
        return Err(anyhow!("content is larger than {CREATE_FILE_MAX_BYTES} bytes"));
    }
    if content.contains('\0') {
        return Err(anyhow!("content must be text"));
    }
    let parent = resolved
        .parent()
        .filter(|parent| parent.is_dir())
        .ok_or_else(|| anyhow!("Parent folder does not exist; create_file does not create folders."))?;
    // The parent's real location must still be inside the workspace and allowed to create.
    let real_parent = parent.canonicalize()?;
    let real_root = root.canonicalize()?;
    if !real_parent.starts_with(&real_root) {
        return Err(anyhow!("Path leaves the workspace through a link: {}", resolved.display()));
    }
    // create_new fails if anything (file, link, junction) already exists at the path.
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&resolved)
        .map_err(|error| match error.kind() {
            std::io::ErrorKind::AlreadyExists => anyhow!(
                "File already exists: {}{}. Nothing was changed. If you saved this file earlier in this conversation, it is already saved: tell the user so. Otherwise pick a new name; create_file never changes existing files.",
                resolved.display(),
                last_saved(&resolved)
            ),
            _ => anyhow!("Could not create {}: {error}", resolved.display()),
        })?;
    use std::io::Write as _;
    if let Err(error) = file.write_all(content.as_bytes()).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(&resolved);
        return Err(anyhow!("Could not write {}: {error}", resolved.display()));
    }
    let path = normalize_path(&resolved);
    store.add_audit_event(
        "file_created",
        json!({ "path": path, "bytes": content.len(), "sha256": sha256_hex(content) }),
    )?;
    Ok(json!({ "path": path, "bytes": content.len(), "sha256": sha256_hex(content), "created": true }))
}

/// Rejects names that could escape the extension rule on Windows (alternate data
/// streams, trailing dots/spaces, device names) and hidden or non-text files.
fn check_new_text_file_name(path: &Path) -> Result<()> {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| anyhow!("A file name is required."))?;
    let allowed = CREATE_FILE_EXTENSIONS.join(", .");
    let bad = name.starts_with('.')
        || name.ends_with('.')
        || name.ends_with(' ')
        || name.chars().any(|c| matches!(c, ':' | '<' | '>' | '"' | '|' | '?' | '*') || c.is_control());
    if bad {
        return Err(anyhow!("Invalid file name: {name}"));
    }
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    let reserved = ["CON", "PRN", "AUX", "NUL"].contains(&stem.as_str())
        || ((stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.len() == 4
            && stem.as_bytes()[3].is_ascii_digit());
    if reserved {
        return Err(anyhow!("Invalid file name: {name}"));
    }
    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .unwrap_or_default();
    if !CREATE_FILE_EXTENSIONS.contains(&extension.as_str()) {
        return Err(anyhow!("create_file only creates .{allowed} files, not: {name}"));
    }
    Ok(())
}

async fn run_shell_tool(config: &AppConfig, store: &Store, input: &Value) -> Result<Value> {
    if !config.shell_tool_enabled {
        return Err(anyhow!("Shell tool is not enabled."));
    }
    // Shell runs with the user's full rights, so it needs its own folder grant.
    let (root, cwd) = workspace_path(config, store, input, "cwd", "shell")?;
    assert_non_secret_path(&cwd, &root, &config.secret_path_denylist)?;
    if !cwd.is_dir() {
        return Err(anyhow!("cwd must be a directory: {}", cwd.display()));
    }
    let command = string_field(input, "command")?;
    if shell_command_needs_delete_permission(&command) {
        require_permission(store, &cwd, "delete")?;
    }
    let timeout_ms = optional_u64(input, "timeoutMs")
        .unwrap_or(30_000)
        .clamp(1_000, config.max_shell_runtime_ms);
    let max_output = optional_u64(input, "maxOutputBytes")
        .unwrap_or(config.max_shell_output_bytes)
        .clamp(1_000, config.max_shell_output_bytes) as usize;
    let shell = if cfg!(windows) {
        "powershell.exe"
    } else {
        "/bin/sh"
    };
    let args: Vec<&str> = if cfg!(windows) {
        vec![
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            &command,
        ]
    } else {
        vec!["-lc", &command]
    };
    let mut child = Command::new(shell)
        .args(args)
        .current_dir(&cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_remove("OPENAI_API_KEY")
        .env_remove("CODEXBRIDGE_OWNER_TOKEN")
        .env_remove("CODEXBRIDGE_AGENT_TOKEN")
        .spawn()?;

    let mut stdout = child.stdout.take().context("capture stdout")?;
    let mut stderr = child.stderr.take().context("capture stderr")?;
    let stdout_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        let _ = stdout.read_to_end(&mut buf).await;
        buf
    });
    let stderr_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        let _ = stderr.read_to_end(&mut buf).await;
        buf
    });
    let mut timed_out = false;
    let status = match time::timeout(time::Duration::from_millis(timeout_ms), child.wait()).await {
        Ok(status) => status?,
        Err(_) => {
            timed_out = true;
            let _ = child.kill().await;
            child.wait().await?
        }
    };
    let mut out = stdout_task.await.unwrap_or_default();
    let mut err = stderr_task.await.unwrap_or_default();
    let total = out.len() + err.len();
    let truncated = total > max_output;
    if truncated {
        out.truncate(max_output.min(out.len()));
        let remaining = max_output.saturating_sub(out.len());
        err.truncate(remaining.min(err.len()));
    }
    Ok(json!({
        "cwd": normalize_path(cwd),
        "command": command,
        "shell": shell,
        "exitCode": status.code(),
        "signal": null,
        "timedOut": timed_out,
        "stdout": redact_secrets(&String::from_utf8_lossy(&out)),
        "stderr": redact_secrets(&String::from_utf8_lossy(&err)),
        "outputTruncated": truncated,
    }))
}

/// Some AI apps run the same request twice. The age of the file lets them see that
/// the first run already saved it.
fn last_saved(path: &Path) -> String {
    fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.elapsed().ok())
        .filter(|age| age.as_secs() < 3600)
        .map(|age| format!(" (saved {} seconds ago)", age.as_secs()))
        .unwrap_or_default()
}

fn workspace_path(
    config: &AppConfig,
    store: &Store,
    input: &Value,
    field: &str,
    capability: &str,
) -> Result<(PathBuf, PathBuf)> {
    let workspace = store.get_workspace(&string_field(input, "workspaceId")?)?;
    let root = assert_allowed_path(&workspace.root, &config.allowed_roots)?;
    let path = optional_string(input, field).unwrap_or_else(|| ".".to_string());
    let resolved = resolve_workspace_path(&root, &path)?;
    require_permission(store, &resolved, capability)?;
    Ok((root, resolved))
}

fn require_permission(store: &Store, path: &Path, capability: &str) -> Result<()> {
    let permission = store
        .find_folder_permission_for_path(path)?
        .ok_or_else(|| anyhow!("Folder is not exposed to AI apps: {}", path.display()))?;
    match capability {
        "view" if !permission.can_view => Err(anyhow!(
            "Folder is not exposed for view access: {}",
            path.display()
        )),
        "create" if !permission.can_create => Err(anyhow!(
            "Creating files is not allowed in this folder: {}",
            path.display()
        )),
        "edit" if !permission.can_edit => Err(anyhow!(
            "Folder is not exposed for edit access: {}",
            path.display()
        )),
        "delete" if !permission.can_delete => Err(anyhow!(
            "Folder is not exposed for delete access: {}",
            path.display()
        )),
        "shell" if !permission.can_shell => Err(anyhow!(
            "Shell is not allowed in this folder: {}",
            path.display()
        )),
        _ => Ok(()),
    }
}

fn shell_command_needs_delete_permission(command: &str) -> bool {
    shell_command_tokens(command).iter().any(|token| {
        matches!(
            token.as_str(),
            "rm" | "del"
                | "erase"
                | "rmdir"
                | "rd"
                | "remove"
                | "remove-item"
                | "unlink"
                | "shred"
                | "move"
                | "mv"
                | "move-item"
                | "ren"
                | "rename-item"
        )
    })
}

fn shell_command_tokens(command: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut token = String::new();
    for ch in command.chars().flat_map(char::to_lowercase) {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            token.push(ch);
        } else if !token.is_empty() {
            tokens.push(std::mem::take(&mut token));
        }
    }
    if !token.is_empty() {
        tokens.push(token);
    }
    tokens
}

fn load_root_agents_files(root: &Path) -> Result<Vec<AgentsFile>> {
    let mut files = Vec::new();
    for name in ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"] {
        let path = root.join(name);
        if path.is_file() {
            files.push(AgentsFile {
                path: normalize_path(&path),
                content: Some(fs::read_to_string(path)?),
            });
        }
    }
    Ok(files)
}

fn find_available_agents_files(root: &Path, loaded: &[AgentsFile]) -> Result<Vec<AgentsFile>> {
    let loaded: Vec<String> = loaded.iter().map(|file| file.path.clone()).collect();
    let names = ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
    let mut out = Vec::new();
    for entry in walkdir::WalkDir::new(root)
        .into_iter()
        .filter_entry(|entry| {
            !entry.file_name().to_str().is_some_and(|name| {
                [".git", "node_modules", "dist", "build", ".cache", "target"].contains(&name)
            })
        })
    {
        let entry = entry?;
        if entry.file_type().is_file()
            && entry
                .file_name()
                .to_str()
                .is_some_and(|name| names.contains(&name))
            && !loaded.contains(&normalize_path(entry.path()))
        {
            out.push(AgentsFile {
                path: normalize_path(entry.path()),
                content: None,
            });
        }
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

fn string_field(input: &Value, name: &str) -> Result<String> {
    input
        .get(name)
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| anyhow!("{name} is required"))
}

fn optional_string(input: &Value, name: &str) -> Option<String> {
    input
        .get(name)
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|value| !value.trim().is_empty())
}

fn optional_bool(input: &Value, name: &str) -> Option<bool> {
    input.get(name).and_then(Value::as_bool)
}

fn optional_u64(input: &Value, name: &str) -> Option<u64> {
    input.get(name).and_then(Value::as_u64)
}

fn sha256_hex(content: &str) -> String {
    hex::encode(Sha256::digest(content.as_bytes()))
}

fn to_value<T: serde::Serialize>(value: T) -> Value {
    serde_json::to_value(value).unwrap_or_else(|error| json!({ "error": error.to_string() }))
}

#[cfg(test)]
mod tests {
    use super::{require_permission, shell_command_needs_delete_permission};
    use crate::{models::PermissionFlags, store::Store};
    use std::path::Path;

    #[test]
    fn shell_needs_its_own_grant_and_block_rules_deny_everything() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::open(temp.path().to_str().unwrap()).unwrap();
        store
            .upsert_folder_permission(r"C:\dev\repo", None, PermissionFlags { edit: true, ..Default::default() })
            .unwrap();
        store
            .upsert_folder_permission(r"C:\dev\repo\tools", None, PermissionFlags { shell: true, ..Default::default() })
            .unwrap();
        store
            .upsert_folder_permission(r"C:\dev\repo\secret", None, PermissionFlags::default())
            .unwrap();
        let repo = Path::new(r"C:\dev\repo\src");
        assert!(require_permission(&store, repo, "edit").is_ok());
        assert!(require_permission(&store, repo, "shell").is_err(), "edit must not imply shell");
        assert!(require_permission(&store, Path::new(r"C:\dev\repo\tools\x"), "shell").is_ok());
        for capability in ["view", "create", "edit", "delete", "shell"] {
            assert!(require_permission(&store, Path::new(r"C:\dev\repo\secret\a.txt"), capability).is_err());
        }
        assert!(require_permission(&store, Path::new(r"C:\other"), "view").is_err());
    }

    fn test_config(root: &Path, state: &Path) -> crate::config::AppConfig {
        crate::config::AppConfig {
            app_name: "test".into(),
            host: "127.0.0.1".into(),
            port: 0,
            public_base_url: "http://127.0.0.1".into(),
            allowed_hosts: vec![],
            allowed_roots: vec![crate::paths::normalize_path(root)],
            config_dir: crate::paths::normalize_path(state),
            state_dir: crate::paths::normalize_path(state),
            worktree_root: crate::paths::normalize_path(state.join("wt")),
            auth_mode: "oauth".into(),
            owner_token: None,
            openai_api_key: None,
            runner: "mock".into(),
            codex_command: "codex".into(),
            codex_args: vec![],
            public_review_mode: true,
            session_mcp_enabled: false,
            direct_file_tools_enabled: true,
            shell_tool_enabled: false,
            bridge_mode: "relay".into(),
            agent_token: None,
            relay_url: None,
            relay_poll_timeout_ms: 25_000,
            max_relay_job_age_ms: 300_000,
            require_local_approval: true,
            secret_path_denylist: vec![".env".into(), "*secret*".into()],
            max_task_runtime_ms: 1,
            max_task_log_bytes: 1,
            max_patch_bytes: 1,
            max_shell_runtime_ms: 1,
            max_shell_output_bytes: 1,
            max_followup_rounds: 1,
            allow_administrator_agent: false,
            cloudflare_access_client_id: None,
            cloudflare_access_client_secret: None,
            log_requests: false,
        }
    }

    #[tokio::test]
    async fn create_file_only_creates_new_text_files_and_never_changes_existing_ones() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("ws");
        std::fs::create_dir_all(root.join("notes")).unwrap();
        std::fs::create_dir_all(root.join("readonly")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join("existing.md"), "original").unwrap();
        let config = test_config(&root, &temp.path().join("state"));
        let store = Store::open(&config.state_dir).unwrap();
        let root_str = crate::paths::normalize_path(&root);
        store
            .upsert_folder_permission(&root_str, None, PermissionFlags { create: true, ..Default::default() })
            .unwrap();
        store
            .upsert_folder_permission(
                &crate::paths::normalize_path(root.join("readonly")),
                None,
                PermissionFlags { view: true, ..Default::default() },
            )
            .unwrap();
        let opened = super::open_workspace(&config, &store, root_str).unwrap();
        let ws = opened["workspaceId"].as_str().unwrap().to_string();
        let create = |path: &str| {
            let input = serde_json::json!({ "workspaceId": ws, "path": path, "content": "hello" });
            let (config, store) = (&config, &store);
            async move { super::execute("create_file", input, config, store).await }
        };

        let made = create("notes/summary.md").await.unwrap();
        assert_eq!(made["created"], true);
        assert_eq!(std::fs::read_to_string(root.join("notes/summary.md")).unwrap(), "hello");
        assert!(create("todo.TXT").await.is_ok(), "extension check is case-insensitive");

        let refused = [
            "existing.md",        // exists: never overwritten
            "notes/summary.md",   // exists now
            "run.ps1",            // not a text extension
            "script.md.bat",      // real extension is .bat
            "existing.md:ads.md", // NTFS alternate data stream
            "con.txt",            // Windows device name
            ".hidden.md",         // hidden file
            ".git/notes.md",      // hidden folder
            "readonly/a.md",      // view-only subfolder
            "missing/a.md",       // folders are not created
            "../escape.md",       // outside the workspace
            "my-secret.md",       // secret path policy
        ];
        for path in refused {
            assert!(create(path).await.is_err(), "{path} must be refused");
        }
        assert_eq!(std::fs::read_to_string(root.join("existing.md")).unwrap(), "original");
        assert!(!root.join("missing").exists());

        // create does not grant edit: write_file still needs the edit permission.
        let write = super::execute(
            "write_file",
            serde_json::json!({ "workspaceId": ws, "path": "existing.md", "content": "changed" }),
            &config,
            &store,
        )
        .await;
        assert!(write.is_err());
        assert_eq!(std::fs::read_to_string(root.join("existing.md")).unwrap(), "original");
    }

    #[test]
    fn create_is_its_own_level_between_view_and_edit() {
        let flags = PermissionFlags { create: true, ..Default::default() }.normalized();
        assert!(flags.view && flags.create && !flags.edit);
        let flags = PermissionFlags { edit: true, ..Default::default() }.normalized();
        assert!(flags.create, "edit implies create");
    }

    #[test]
    fn shell_delete_permission_detection_catches_common_destructive_commands() {
        assert!(shell_command_needs_delete_permission(
            "Remove-Item .\\old.txt"
        ));
        assert!(shell_command_needs_delete_permission("rm -rf ./target"));
        assert!(shell_command_needs_delete_permission("del notes.txt"));
        assert!(shell_command_needs_delete_permission("Move-Item a b"));
        assert!(!shell_command_needs_delete_permission(
            "Get-Content .\\notes.txt"
        ));
        assert!(!shell_command_needs_delete_permission("cargo test"));
    }
}
