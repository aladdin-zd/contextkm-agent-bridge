use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

use anyhow::{Context, Result, anyhow};
use uuid::Uuid;

use crate::{
    config::AppConfig,
    models::{DiffFile, DiffSummary, TaskDiff, TaskRecord},
    paths::{assert_allowed_path, safe_path_segment},
    security::{is_secret_like_path, redact_secrets, sanitize_diff_patch},
    store::Store,
};

pub fn create_task(
    store: &Store,
    config: &AppConfig,
    workspace_id: &str,
    prompt: &str,
    base_ref: Option<&str>,
) -> Result<TaskRecord> {
    create_task_inner(store, config, workspace_id, prompt, base_ref, None)
}

fn create_task_inner(
    store: &Store,
    config: &AppConfig,
    workspace_id: &str,
    prompt: &str,
    base_ref: Option<&str>,
    parent_task_id: Option<String>,
) -> Result<TaskRecord> {
    let workspace = store.get_workspace(workspace_id)?;
    let source_root = resolve_git_source_root(&workspace.root, &config.allowed_roots)?;
    require_edit_permission(store, Path::new(&source_root))?;
    let base_ref = base_ref.unwrap_or("HEAD");
    let base_sha = git_stdout(
        Path::new(&source_root),
        &["rev-parse", "--verify", &format!("{base_ref}^{{commit}}")],
    )?;
    let dirty_source = !git_stdout(Path::new(&source_root), &["status", "--porcelain=v1"])?
        .trim()
        .is_empty();
    fs::create_dir_all(&config.worktree_root)?;
    let worktree_path = Path::new(&config.worktree_root).join(format!(
        "{}-{}",
        safe_path_segment(
            Path::new(&source_root)
                .file_name()
                .and_then(|v| v.to_str())
                .unwrap_or("workspace")
        ),
        Uuid::new_v4().to_string()[..8].to_string()
    ));
    run_git(
        Path::new(&source_root),
        &[
            "worktree",
            "add",
            "--detach",
            worktree_path.to_str().unwrap_or_default(),
            &base_sha,
        ],
        None,
    )?;
    let logs_dir = Path::new(&config.state_dir).join("logs");
    fs::create_dir_all(&logs_dir)?;
    let state = if effective_require_local_approval(store, config)? {
        "awaiting_local_approval"
    } else {
        "queued"
    };
    let task = store.create_task(TaskRecord {
        id: format!("task_{}", Uuid::new_v4()),
        workspace_id: workspace.id,
        user_id: workspace.user_id,
        device_id: workspace.device_id,
        prompt: prompt.to_string(),
        state: state.to_string(),
        source_root,
        worktree_path: worktree_path.to_string_lossy().to_string(),
        base_ref: base_ref.to_string(),
        base_sha,
        dirty_source,
        runner_kind: config.runner.clone(),
        runner_pid: None,
        runner_command: String::new(),
        log_path: logs_dir
            .join(format!(
                "{}-{}.log",
                chrono::Utc::now().timestamp_millis(),
                Uuid::new_v4()
            ))
            .to_string_lossy()
            .to_string(),
        error: None,
        created_at: String::new(),
        updated_at: String::new(),
        completed_at: None,
        parent_task_id,
    })?;
    if task.state == "queued" {
        start_task(store, config, &task.id)
    } else {
        Ok(task)
    }
}

pub fn approve_local_task(store: &Store, config: &AppConfig, task_id: &str) -> Result<TaskRecord> {
    let task = store.get_task(task_id)?;
    if task.state != "awaiting_local_approval" {
        return Err(anyhow!("Task is not awaiting local approval: {task_id}"));
    }
    store.add_audit_event(
        "task_locally_approved",
        serde_json::json!({ "taskId": task_id }),
    )?;
    start_task(store, config, task_id)
}

pub fn get_task(store: &Store, config: &AppConfig, task_id: &str) -> Result<TaskRecord> {
    let task = store.get_task(task_id)?;
    if task.state != "running" {
        return Ok(task);
    }
    if task_is_timed_out(config, &task) {
        cancel_task(store, &task.id)?;
        return store.update_task_state(&task.id, "failed", Some("Task exceeded max runtime"));
    }
    if let Some(pid) = task.runner_pid {
        if is_process_alive(pid) {
            return Ok(task);
        }
    }
    let diff = show_changes(config, &task, Some(1))?;
    if diff.files.iter().any(|file| file.r#type == "deleted") {
        let permission = store.find_folder_permission_for_path(Path::new(&task.source_root))?;
        if !permission.is_some_and(|permission| permission.can_delete) {
            return store.update_task_state(
                &task.id,
                "failed",
                Some("Task deleted files but delete permission is off"),
            );
        }
    }
    store.update_task_state(&task.id, "needs_review", None)
}

pub fn read_task_log(
    store: &Store,
    config: &AppConfig,
    task_id: &str,
    max_bytes: Option<u64>,
) -> Result<String> {
    let task = store.get_task(task_id)?;
    let max = max_bytes
        .unwrap_or(config.max_task_log_bytes)
        .min(config.max_task_log_bytes) as usize;
    let bytes = fs::read(&task.log_path).unwrap_or_default();
    let slice = if bytes.len() > max {
        &bytes[bytes.len() - max..]
    } else {
        &bytes[..]
    };
    Ok(redact_secrets(&String::from_utf8_lossy(slice)))
}

pub fn show_changes_for_task(
    store: &Store,
    config: &AppConfig,
    task_id: &str,
    max_bytes: Option<u64>,
) -> Result<TaskDiff> {
    let task = store.get_task(task_id)?;
    show_changes(config, &task, max_bytes)
}

pub fn approve_followup(
    store: &Store,
    config: &AppConfig,
    task_id: &str,
    approve: Option<bool>,
    prompt: Option<&str>,
) -> Result<TaskRecord> {
    let task = store.get_task(task_id)?;
    if let Some(prompt) = prompt.filter(|value| !value.trim().is_empty()) {
        store.update_task_state(&task.id, "followup_requested", None)?;
        return create_task_inner(
            store,
            config,
            &task.workspace_id,
            prompt,
            Some(&task.base_sha),
            Some(task.id),
        );
    }
    let state = if approve == Some(false) {
        "followup_requested"
    } else {
        "approved"
    };
    store.update_task_state(task_id, state, None)
}

pub fn cancel_task(store: &Store, task_id: &str) -> Result<TaskRecord> {
    let task = store.get_task(task_id)?;
    if let Some(pid) = task.runner_pid {
        kill_process(pid);
    }
    store.update_task_state(task_id, "cancelled", None)
}

pub fn apply_changes_to_source(
    store: &Store,
    config: &AppConfig,
    task_id: &str,
) -> Result<serde_json::Value> {
    let task = store.get_task(task_id)?;
    if task.state != "needs_review" && task.state != "approved" {
        return Err(anyhow!(
            "Task must be ready for review or approved before applying changes: {task_id}"
        ));
    }
    require_edit_permission(store, Path::new(&task.source_root))?;
    let diff = show_changes(config, &task, Some(config.max_patch_bytes))?;
    if diff.files.is_empty() {
        return Err(anyhow!("Task has no changes to apply"));
    }
    if diff.truncated {
        return Err(anyhow!(
            "Task patch is too large to apply safely from the bounded review diff"
        ));
    }
    run_git(
        Path::new(&task.source_root),
        &["apply", "--check", "--whitespace=nowarn", "-"],
        Some(diff.patch.as_bytes()),
    )?;
    run_git(
        Path::new(&task.source_root),
        &["apply", "--whitespace=nowarn", "-"],
        Some(diff.patch.as_bytes()),
    )?;
    let updated = store.update_task_state(task_id, "approved", None)?;
    Ok(serde_json::json!({
        "task": updated,
        "sourceRoot": task.source_root,
        "worktreePath": task.worktree_path,
        "summary": diff.summary,
        "files": diff.files,
    }))
}

fn start_task(store: &Store, config: &AppConfig, task_id: &str) -> Result<TaskRecord> {
    let task = store.get_task(task_id)?;
    if store.get_security_flag("runners_disabled")?.as_deref() == Some("1") {
        return store.update_task_state(
            &task.id,
            "failed",
            Some("Runner execution is disabled by the owner."),
        );
    }
    require_edit_permission(store, Path::new(&task.source_root))?;
    write_log_header(&task, &config.runner)?;
    if config.runner == "mock" {
        fs::write(
            Path::new(&task.worktree_path).join("contextkm-agent-bridge-mock-output.txt"),
            format!("{}\n", task_prompt(&task.prompt)),
        )?;
        append_log(
            &task.log_path,
            "[mock] wrote contextkm-agent-bridge-mock-output.txt\n[runner exit] code=0\n",
        )?;
        return store.update_task_state(&task.id, "needs_review", None);
    }
    let args: Vec<String> = config
        .codex_args
        .iter()
        .flat_map(|arg| {
            if arg == "{{prompt}}" {
                vec![task_prompt(&task.prompt)]
            } else {
                vec![arg.replace("{{prompt}}", &task_prompt(&task.prompt))]
            }
        })
        .collect();
    let log = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&task.log_path)?;
    let err = log.try_clone()?;
    let mut command = Command::new(&config.codex_command);
    command
        .args(&args)
        .current_dir(&task.worktree_path)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(err));
    if let Some(key) = &config.openai_api_key {
        command.env("OPENAI_API_KEY", key);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let child = command
        .spawn()
        .with_context(|| format!("start runner {}", config.codex_command))?;
    let pid = child.id() as i64;
    let redacted = redact_command(
        std::iter::once(config.codex_command.clone())
            .chain(args)
            .collect(),
    );
    store.update_task_runner(&task.id, "running", Some(pid), &redacted)
}

fn show_changes(config: &AppConfig, task: &TaskRecord, max_bytes: Option<u64>) -> Result<TaskDiff> {
    let max_bytes = max_bytes
        .unwrap_or(config.max_patch_bytes)
        .min(config.max_patch_bytes) as usize;
    let snapshot = create_worktree_snapshot(Path::new(&task.worktree_path), &task.base_sha)?;
    let patch = git_stdout(
        Path::new(&task.worktree_path),
        &["diff", "--binary", "--no-color", &task.base_sha, &snapshot],
    )?;
    let numstat = git_stdout(
        Path::new(&task.worktree_path),
        &["diff", "--numstat", "-z", &task.base_sha, &snapshot],
    )?;
    let files: Vec<DiffFile> = parse_numstat(&numstat)
        .into_iter()
        .filter(|file| {
            !is_secret_like_path(
                &Path::new(&task.worktree_path).join(&file.path),
                Path::new(&task.worktree_path),
                &config.secret_path_denylist,
            ) && !file.previous_path.as_ref().is_some_and(|previous| {
                is_secret_like_path(
                    &Path::new(&task.worktree_path).join(previous),
                    Path::new(&task.worktree_path),
                    &config.secret_path_denylist,
                )
            })
        })
        .collect();
    let summary = files
        .iter()
        .fold(DiffSummary::default(), |mut summary, file| {
            summary.files += 1;
            summary.additions += file.additions;
            summary.removals += file.removals;
            summary
        });
    let patch = sanitize_diff_patch(
        &patch,
        Path::new(&task.worktree_path),
        &config.secret_path_denylist,
    );
    let truncated = patch.as_bytes().len() > max_bytes;
    let patch = if truncated {
        format!(
            "{}\n\n[patch truncated at {max_bytes} bytes]",
            String::from_utf8_lossy(&patch.as_bytes()[..max_bytes])
        )
    } else {
        patch
    };
    Ok(TaskDiff {
        summary,
        files,
        patch,
        truncated,
    })
}

fn create_worktree_snapshot(worktree: &Path, base_sha: &str) -> Result<String> {
    let temp = tempfile::Builder::new()
        .prefix("codexbridge-review-index-")
        .tempdir()?;
    let index_path = temp.path().join("index");
    run_git_env(worktree, &["read-tree", base_sha], None, &index_path)?;
    run_git_env(worktree, &["add", "-A", "--", "."], None, &index_path)?;
    let tree = git_stdout_env(worktree, &["write-tree"], &index_path)?;
    git_stdout_env(
        worktree,
        &[
            "commit-tree",
            tree.trim(),
            "-p",
            base_sha,
            "-m",
            "ContextKM Agent Bridge review snapshot",
        ],
        &index_path,
    )
}

fn resolve_git_source_root(source_path: &str, allowed_roots: &[String]) -> Result<String> {
    let source_path = assert_allowed_path(source_path, allowed_roots)?;
    let root = git_stdout(&source_path, &["rev-parse", "--show-toplevel"])?;
    let allowed = assert_allowed_path(root.trim(), allowed_roots)?;
    Ok(allowed.to_string_lossy().to_string())
}

fn effective_require_local_approval(store: &Store, config: &AppConfig) -> Result<bool> {
    Ok(
        match store
            .get_security_flag("require_local_approval")?
            .as_deref()
        {
            Some("1") => true,
            Some("0") => false,
            _ => config.require_local_approval,
        },
    )
}

fn require_edit_permission(store: &Store, path: &Path) -> Result<()> {
    let permission = store
        .find_folder_permission_for_path(path)?
        .ok_or_else(|| anyhow!("Folder is not exposed to GPT: {}", path.display()))?;
    if !permission.can_edit {
        return Err(anyhow!(
            "Folder is not exposed for delegated edit tasks: {}",
            path.display()
        ));
    }
    Ok(())
}

fn write_log_header(task: &TaskRecord, kind: &str) -> Result<()> {
    append_log(
        &task.log_path,
        &format!(
            "[contextkm-agent-bridge] runner={kind}\n[contextkm-agent-bridge] task={}\n[contextkm-agent-bridge] source={}\n[contextkm-agent-bridge] worktree={}\n\n",
            task.id, task.source_root, task.worktree_path
        ),
    )
}

fn append_log(path: &str, text: &str) -> Result<()> {
    if let Some(parent) = Path::new(path).parent() {
        fs::create_dir_all(parent)?;
    }
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    file.write_all(text.as_bytes())?;
    Ok(())
}

fn task_prompt(prompt: &str) -> String {
    [
        "You are running inside a managed ContextKM Agent Bridge Git worktree.",
        "Implement the requested task in this worktree only.",
        "Do not modify files outside the current working directory.",
        "Run relevant tests or checks when practical, then stop.",
        "",
        prompt,
    ]
    .join("\n")
}

fn task_is_timed_out(config: &AppConfig, task: &TaskRecord) -> bool {
    chrono::DateTime::parse_from_rfc3339(&task.updated_at)
        .map(|updated| {
            chrono::Utc::now()
                .signed_duration_since(updated.with_timezone(&chrono::Utc))
                .num_milliseconds() as u64
                > config.max_task_runtime_ms
        })
        .unwrap_or(false)
}

fn is_process_alive(pid: i64) -> bool {
    #[cfg(windows)]
    {
        Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", &format!("if (Get-Process -Id {pid} -ErrorAction SilentlyContinue) {{ exit 0 }} else {{ exit 1 }}")])
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }
    #[cfg(not(windows))]
    {
        Command::new("kill")
            .args(["-0", &pid.to_string()])
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }
}

fn kill_process(pid: i64) {
    #[cfg(windows)]
    let _ = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            &format!("Stop-Process -Id {pid} -Force -ErrorAction SilentlyContinue"),
        ])
        .status();
    #[cfg(not(windows))]
    let _ = Command::new("kill")
        .args(["-TERM", &pid.to_string()])
        .status();
}

fn git_stdout(cwd: impl AsRef<Path>, args: &[&str]) -> Result<String> {
    let output = Command::new("git").args(args).current_dir(cwd).output()?;
    if !output.status.success() {
        return Err(anyhow!(
            "git {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn run_git(cwd: &Path, args: &[&str], input: Option<&[u8]>) -> Result<()> {
    let mut child = Command::new("git")
        .args(args)
        .current_dir(cwd)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()?;
    if let Some(input) = input {
        child
            .stdin
            .as_mut()
            .context("open git stdin")?
            .write_all(input)?;
    }
    let output = child.wait_with_output()?;
    if !output.status.success() {
        return Err(anyhow!(
            "git {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(())
}

fn run_git_env(cwd: &Path, args: &[&str], input: Option<&[u8]>, index_path: &Path) -> Result<()> {
    let mut command = Command::new("git");
    command
        .args(args)
        .current_dir(cwd)
        .env("GIT_INDEX_FILE", index_path);
    command.env("GIT_AUTHOR_NAME", "ContextKM Agent Bridge");
    command.env(
        "GIT_AUTHOR_EMAIL",
        "contextkm-agent-bridge@users.noreply.local",
    );
    command.env("GIT_COMMITTER_NAME", "ContextKM Agent Bridge");
    command.env(
        "GIT_COMMITTER_EMAIL",
        "contextkm-agent-bridge@users.noreply.local",
    );
    let output = if let Some(input) = input {
        let mut child = command
            .stdin(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        child
            .stdin
            .as_mut()
            .context("open git stdin")?
            .write_all(input)?;
        child.wait_with_output()?
    } else {
        command.output()?
    };
    if !output.status.success() {
        return Err(anyhow!(
            "git {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(())
}

fn git_stdout_env(cwd: &Path, args: &[&str], index_path: &Path) -> Result<String> {
    let output = Command::new("git")
        .args(args)
        .current_dir(cwd)
        .env("GIT_INDEX_FILE", index_path)
        .env("GIT_AUTHOR_NAME", "ContextKM Agent Bridge")
        .env(
            "GIT_AUTHOR_EMAIL",
            "contextkm-agent-bridge@users.noreply.local",
        )
        .env("GIT_COMMITTER_NAME", "ContextKM Agent Bridge")
        .env(
            "GIT_COMMITTER_EMAIL",
            "contextkm-agent-bridge@users.noreply.local",
        )
        .output()?;
    if !output.status.success() {
        return Err(anyhow!(
            "git {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn parse_numstat(output: &str) -> Vec<DiffFile> {
    let fields: Vec<&str> = output
        .split('\0')
        .filter(|value| !value.is_empty())
        .collect();
    let mut files = Vec::new();
    let mut index = 0;
    while index < fields.len() {
        let parts: Vec<&str> = fields[index].split('\t').collect();
        index += 1;
        let additions = parse_stat(parts.first().copied());
        let removals = parse_stat(parts.get(1).copied());
        if parts.len() >= 3 {
            let path = parts[2].to_string();
            files.push(DiffFile {
                path,
                previous_path: None,
                r#type: file_type(None, additions, removals),
                additions,
                removals,
            });
        } else if index + 1 < fields.len() {
            let previous_path = fields[index].to_string();
            let path = fields[index + 1].to_string();
            index += 2;
            files.push(DiffFile {
                path,
                previous_path: Some(previous_path),
                r#type: file_type(Some(""), additions, removals),
                additions,
                removals,
            });
        }
    }
    files
}

fn parse_stat(value: Option<&str>) -> u64 {
    value.and_then(|value| value.parse().ok()).unwrap_or(0)
}

fn file_type(previous: Option<&str>, additions: u64, removals: u64) -> String {
    if previous.is_some() {
        if additions == 0 && removals == 0 {
            "rename-pure"
        } else {
            "rename-changed"
        }
        .into()
    } else if additions > 0 && removals == 0 {
        "new".into()
    } else if additions == 0 && removals > 0 {
        "deleted".into()
    } else {
        "change".into()
    }
}

fn redact_command(parts: Vec<String>) -> String {
    parts
        .into_iter()
        .map(|part| {
            if part.to_ascii_lowercase().contains("token")
                || part.to_ascii_lowercase().contains("secret")
                || part.to_ascii_lowercase().contains("password")
                || part.to_ascii_lowercase().contains("api_key")
            {
                "[redacted]".to_string()
            } else if part.len() > 500 {
                format!("{}...", &part[..497])
            } else {
                part
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}
