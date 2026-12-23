use std::{
    env, fs,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, anyhow};
use keyring::Entry;
use rand::RngCore;
use serde::{Deserialize, Serialize};

use crate::paths::{normalize_path, split_path_list};

const SERVICE: &str = "contextkm-agent-bridge";
const OPENAI_KEY_USER: &str = "openai-api-key";
const AGENT_TOKEN_USER: &str = "agent-token";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    pub app_name: String,
    pub host: String,
    pub port: u16,
    pub public_base_url: String,
    pub allowed_hosts: Vec<String>,
    pub allowed_roots: Vec<String>,
    pub config_dir: String,
    pub state_dir: String,
    pub worktree_root: String,
    pub auth_mode: String,
    pub owner_token: Option<String>,
    pub openai_api_key: Option<String>,
    pub runner: String,
    pub codex_command: String,
    pub codex_args: Vec<String>,
    pub public_review_mode: bool,
    pub session_mcp_enabled: bool,
    pub direct_file_tools_enabled: bool,
    pub shell_tool_enabled: bool,
    pub bridge_mode: String,
    pub agent_token: Option<String>,
    pub relay_url: Option<String>,
    pub relay_poll_timeout_ms: u64,
    pub max_relay_job_age_ms: u64,
    pub require_local_approval: bool,
    pub secret_path_denylist: Vec<String>,
    pub max_task_runtime_ms: u64,
    pub max_task_log_bytes: u64,
    pub max_patch_bytes: u64,
    pub max_shell_runtime_ms: u64,
    pub max_shell_output_bytes: u64,
    pub max_followup_rounds: u64,
    pub allow_administrator_agent: bool,
    pub cloudflare_access_client_id: Option<String>,
    pub cloudflare_access_client_secret: Option<String>,
    pub log_requests: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigFile {
    pub host: Option<String>,
    pub port: Option<u16>,
    pub public_base_url: Option<String>,
    pub allowed_hosts: Option<Vec<String>>,
    pub allowed_roots: Option<Vec<String>>,
    /// Roots added from the local control panel; kept apart from the launcher's
    /// CODEXBRIDGE_ALLOWED_ROOTS so the panel can add/remove only its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra_allowed_roots: Option<Vec<String>>,
    pub state_dir: Option<String>,
    pub worktree_root: Option<String>,
    pub auth_mode: Option<String>,
    pub runner: Option<String>,
    pub codex_command: Option<String>,
    pub codex_args: Option<Vec<String>>,
    pub public_review_mode: Option<bool>,
    pub session_mcp_enabled: Option<bool>,
    pub direct_file_tools_enabled: Option<bool>,
    pub shell_tool_enabled: Option<bool>,
    pub bridge_mode: Option<String>,
    pub agent_token: Option<String>,
    pub relay_url: Option<String>,
    pub require_local_approval: Option<bool>,
    pub secret_path_denylist: Option<Vec<String>>,
    pub max_task_runtime_ms: Option<u64>,
    pub max_task_log_bytes: Option<u64>,
    pub max_patch_bytes: Option<u64>,
    pub max_shell_runtime_ms: Option<u64>,
    pub max_shell_output_bytes: Option<u64>,
    pub max_followup_rounds: Option<u64>,
    pub allow_administrator_agent: Option<bool>,
    /// Keys this version does not know; kept so writing config.json never drops them.
    #[serde(flatten)]
    pub other: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthFile {
    owner_token: Option<String>,
    openai_api_key: Option<String>,
}

pub fn load_config() -> Result<AppConfig> {
    let config_dir = default_config_dir();
    let file_config: ConfigFile = read_json(&config_path_in(&config_dir)).unwrap_or_default();
    let auth: AuthFile = read_json(&auth_path_in(&config_dir)).unwrap_or_default();
    let allowed_roots = allowed_roots_from(&file_config);
    let host = env_string("HOST")
        .or(file_config.host)
        .unwrap_or_else(|| "127.0.0.1".to_string());
    let port = env_u16("PORT").or(file_config.port).unwrap_or(7677);
    let public_base_url = env_string("CODEXBRIDGE_PUBLIC_BASE_URL")
        .or(file_config.public_base_url)
        .unwrap_or_else(|| {
            format!(
                "http://{}:{port}",
                if host == "0.0.0.0" {
                    "127.0.0.1"
                } else {
                    &host
                }
            )
        });
    let state_dir = env_string("CODEXBRIDGE_STATE_DIR")
        .or(file_config.state_dir)
        .map(normalize_path)
        .unwrap_or_else(|| {
            normalize_path(home_dir().join(".codexbridge").join("state"))
        });
    let worktree_root = env_string("CODEXBRIDGE_WORKTREE_ROOT")
        .or(file_config.worktree_root)
        .map(normalize_path)
        .unwrap_or_else(|| normalize_path(home_dir().join(".codexbridge").join("worktrees")));
    let public_review_mode = env_bool("CODEXBRIDGE_PUBLIC_REVIEW_MODE")
        .or(file_config.public_review_mode)
        .unwrap_or(false);

    Ok(AppConfig {
        app_name: env_string("CODEXBRIDGE_APP_NAME")
            .unwrap_or_else(|| "ContextKM Agent Bridge".to_string()),
        host: host.clone(),
        port,
        public_base_url: normalize_base_url(&public_base_url),
        allowed_hosts: env_list("CODEXBRIDGE_ALLOWED_HOSTS")
            .or(file_config.allowed_hosts)
            .unwrap_or_else(|| vec!["localhost".into(), "127.0.0.1".into(), "::1".into(), host]),
        allowed_roots,
        config_dir: normalize_path(&config_dir),
        state_dir,
        worktree_root,
        auth_mode: env_string("CODEXBRIDGE_AUTH_MODE")
            .or(file_config.auth_mode)
            .unwrap_or_else(|| "oauth".to_string()),
        owner_token: env_string("CODEXBRIDGE_OWNER_TOKEN").or(auth.owner_token),
        openai_api_key: env_string("OPENAI_API_KEY")
            .or_else(|| env_string("CODEXBRIDGE_OPENAI_API_KEY"))
            .or_else(|| get_secret(OPENAI_KEY_USER).ok().flatten())
            .or(auth.openai_api_key),
        runner: env_string("CODEXBRIDGE_RUNNER")
            .or(file_config.runner)
            .unwrap_or_else(|| "codex".to_string()),
        codex_command: env_string("CODEXBRIDGE_CODEX_COMMAND")
            .or(file_config.codex_command)
            .unwrap_or_else(default_codex_command),
        codex_args: env_json_vec("CODEXBRIDGE_CODEX_ARGS_JSON")
            .or(file_config.codex_args)
            .unwrap_or_else(|| {
                vec![
                    "--ask-for-approval".into(),
                    "never".into(),
                    "exec".into(),
                    "--sandbox".into(),
                    "workspace-write".into(),
                    "{{prompt}}".into(),
                ]
            }),
        public_review_mode,
        session_mcp_enabled: env_bool("CODEXBRIDGE_SESSION_MCP_TOOLS")
            .or(file_config.session_mcp_enabled)
            .unwrap_or(!public_review_mode),
        direct_file_tools_enabled: env_bool("CODEXBRIDGE_DIRECT_FILE_TOOLS")
            .or(file_config.direct_file_tools_enabled)
            .unwrap_or(false),
        shell_tool_enabled: env_bool("CODEXBRIDGE_SHELL_TOOL")
            .or(file_config.shell_tool_enabled)
            .unwrap_or(false),
        bridge_mode: env_string("CODEXBRIDGE_BRIDGE_MODE")
            .or(file_config.bridge_mode)
            .unwrap_or_else(|| "local".to_string()),
        agent_token: env_string("CODEXBRIDGE_AGENT_TOKEN")
            .or(file_config.agent_token)
            .or_else(|| get_secret(AGENT_TOKEN_USER).ok().flatten()),
        relay_url: env_string("CODEXBRIDGE_RELAY_URL")
            .or(file_config.relay_url)
            .map(|value| normalize_base_url(&value)),
        relay_poll_timeout_ms: env_u64("CODEXBRIDGE_RELAY_POLL_TIMEOUT_MS").unwrap_or(25_000),
        max_relay_job_age_ms: env_u64("CODEXBRIDGE_MAX_RELAY_JOB_AGE_MS").unwrap_or(5 * 60_000),
        require_local_approval: env_bool("CODEXBRIDGE_REQUIRE_LOCAL_APPROVAL")
            .or(file_config.require_local_approval)
            .unwrap_or(true),
        secret_path_denylist: env_list("CODEXBRIDGE_SECRET_PATH_DENYLIST")
            .or(file_config.secret_path_denylist)
            .unwrap_or_else(default_secret_path_denylist),
        max_task_runtime_ms: env_u64("CODEXBRIDGE_MAX_TASK_RUNTIME_MS")
            .or(file_config.max_task_runtime_ms)
            .unwrap_or(20 * 60_000),
        max_task_log_bytes: env_u64("CODEXBRIDGE_MAX_TASK_LOG_BYTES")
            .or(file_config.max_task_log_bytes)
            .unwrap_or(128_000),
        max_patch_bytes: env_u64("CODEXBRIDGE_MAX_PATCH_BYTES")
            .or(file_config.max_patch_bytes)
            .unwrap_or(250_000),
        max_shell_runtime_ms: env_u64("CODEXBRIDGE_MAX_SHELL_RUNTIME_MS")
            .or(file_config.max_shell_runtime_ms)
            .unwrap_or(120_000),
        max_shell_output_bytes: env_u64("CODEXBRIDGE_MAX_SHELL_OUTPUT_BYTES")
            .or(file_config.max_shell_output_bytes)
            .unwrap_or(200_000),
        max_followup_rounds: env_u64("CODEXBRIDGE_MAX_FOLLOWUP_ROUNDS")
            .or(file_config.max_followup_rounds)
            .unwrap_or(3),
        allow_administrator_agent: env_bool("CODEXBRIDGE_ALLOW_ADMINISTRATOR_AGENT")
            .or(file_config.allow_administrator_agent)
            .unwrap_or(false),
        cloudflare_access_client_id: env_string("CODEXBRIDGE_CF_ACCESS_CLIENT_ID"),
        cloudflare_access_client_secret: env_string("CODEXBRIDGE_CF_ACCESS_CLIENT_SECRET"),
        log_requests: env_bool("CODEXBRIDGE_LOG_REQUESTS").unwrap_or(true),
    })
}

/// Roots from the environment or config.json. None by default: the user picks
/// folders in the control panel, so a fresh install shows nothing.
fn base_allowed_roots(file_config: &ConfigFile) -> Vec<String> {
    env_path_list("CODEXBRIDGE_ALLOWED_ROOTS")
        .or_else(|| file_config.allowed_roots.clone())
        .unwrap_or_default()
        .into_iter()
        .map(normalize_path)
        .collect()
}

/// Base roots plus the roots added in the local control panel, without duplicates.
fn allowed_roots_from(file_config: &ConfigFile) -> Vec<String> {
    let mut roots = base_allowed_roots(file_config);
    for extra in file_config.extra_allowed_roots.iter().flatten() {
        let extra = normalize_path(extra);
        if !roots.iter().any(|root| root.eq_ignore_ascii_case(&extra)) {
            roots.push(extra);
        }
    }
    roots
}

/// The allowed roots as they are now on disk, so a running agent picks up roots
/// added or removed in the control panel without a restart.
pub fn current_allowed_roots() -> Vec<String> {
    let file_config: ConfigFile = read_json(&config_path()).unwrap_or_default();
    allowed_roots_from(&file_config)
}

/// Roots split by source: `base` comes from the launcher and cannot be changed
/// in the panel, `extra` was added in the panel.
pub fn allowed_roots_by_source() -> (Vec<String>, Vec<String>) {
    let file_config: ConfigFile = read_json(&config_path()).unwrap_or_default();
    let base = base_allowed_roots(&file_config);
    let extra = allowed_roots_from(&file_config).split_off(base.len());
    (base, extra)
}

/// Like `read_persisted_config`, but a config.json that exists and cannot be
/// parsed is an error, so writing it back never wipes the user's settings.
fn read_persisted_config_strict() -> Result<ConfigFile> {
    let path = config_path();
    if !path.exists() {
        return Ok(ConfigFile::default());
    }
    read_json(&path)
}

pub fn add_extra_allowed_root(path: &str) -> Result<()> {
    let mut config = read_persisted_config_strict()?;
    let path = normalize_path(path);
    let extras = config.extra_allowed_roots.get_or_insert_with(Vec::new);
    if !extras.iter().any(|root| root.eq_ignore_ascii_case(&path)) {
        extras.push(path);
    }
    write_persisted_config(&config)
}

/// Returns false when the path was not a panel-added root.
pub fn remove_extra_allowed_root(path: &str) -> Result<bool> {
    let mut config = read_persisted_config_strict()?;
    let path = normalize_path(path);
    let Some(extras) = config.extra_allowed_roots.as_mut() else {
        return Ok(false);
    };
    let before = extras.len();
    extras.retain(|root| !root.eq_ignore_ascii_case(&path));
    if extras.len() == before {
        return Ok(false);
    }
    if extras.is_empty() {
        config.extra_allowed_roots = None;
    }
    write_persisted_config(&config)?;
    Ok(true)
}

pub fn default_config_dir() -> PathBuf {
    env_string("CODEXBRIDGE_CONFIG_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join(".codexbridge"))
}

pub fn config_path() -> PathBuf {
    config_path_in(default_config_dir())
}

pub fn auth_path() -> PathBuf {
    auth_path_in(default_config_dir())
}

fn config_path_in(path: impl AsRef<Path>) -> PathBuf {
    path.as_ref().join("config.json")
}

fn auth_path_in(path: impl AsRef<Path>) -> PathBuf {
    path.as_ref().join("auth.json")
}

pub fn read_persisted_config() -> Result<ConfigFile> {
    Ok(read_json(&config_path()).unwrap_or_default())
}

pub fn write_persisted_config(config: &ConfigFile) -> Result<()> {
    write_json(&config_path(), config)
}

pub fn setup_config(
    allowed_roots: Vec<String>,
    public_base_url: String,
    port: u16,
    force: bool,
) -> Result<(PathBuf, PathBuf, String)> {
    let dir = default_config_dir();
    fs::create_dir_all(&dir).with_context(|| format!("create config dir {}", dir.display()))?;
    let config_file = config_path_in(&dir);
    let auth_file = auth_path_in(&dir);
    if !force && (config_file.exists() || auth_file.exists()) {
        return Err(anyhow!(
            "ContextKM config already exists in {}. Use --force to replace it.",
            dir.display()
        ));
    }
    let owner_token = random_token(24);
    let config = ConfigFile {
        host: Some("127.0.0.1".into()),
        port: Some(port),
        public_base_url: Some(normalize_base_url(&public_base_url)),
        allowed_roots: Some(allowed_roots.into_iter().map(normalize_path).collect()),
        runner: Some("codex".into()),
        ..ConfigFile::default()
    };
    write_json(&config_file, &config)?;
    write_json(
        &auth_file,
        &AuthFile {
            owner_token: Some(owner_token.clone()),
            openai_api_key: None,
        },
    )?;
    Ok((config_file, auth_file, owner_token))
}

pub fn set_config_value(key: &str, value: &str) -> Result<()> {
    let mut config = read_persisted_config()?;
    match key {
        "publicBaseUrl" => config.public_base_url = Some(normalize_base_url(value)),
        "allowedRoots" => {
            config.allowed_roots = Some(
                split_path_list(value)
                    .into_iter()
                    .map(normalize_path)
                    .collect(),
            )
        }
        "port" => config.port = Some(value.parse().context("port must be a number")?),
        "runner" => config.runner = Some(value.to_string()),
        "authMode" => config.auth_mode = Some(value.to_string()),
        "codexCommand" => config.codex_command = Some(value.to_string()),
        "publicReviewMode" => config.public_review_mode = Some(parse_bool(value)),
        "sessionMcpEnabled" => config.session_mcp_enabled = Some(parse_bool(value)),
        "directFileToolsEnabled" => config.direct_file_tools_enabled = Some(parse_bool(value)),
        "shellToolEnabled" => config.shell_tool_enabled = Some(parse_bool(value)),
        "bridgeMode" => config.bridge_mode = Some(value.to_string()),
        "agentToken" => {
            set_secret(AGENT_TOKEN_USER, value)?;
            config.agent_token = None;
        }
        "relayUrl" => config.relay_url = Some(normalize_base_url(value)),
        "requireLocalApproval" => config.require_local_approval = Some(parse_bool(value)),
        "maxTaskRuntimeMs" => config.max_task_runtime_ms = Some(value.parse()?),
        "maxTaskLogBytes" => config.max_task_log_bytes = Some(value.parse()?),
        "maxPatchBytes" => config.max_patch_bytes = Some(value.parse()?),
        "maxShellRuntimeMs" => config.max_shell_runtime_ms = Some(value.parse()?),
        "maxShellOutputBytes" => config.max_shell_output_bytes = Some(value.parse()?),
        "allowAdministratorAgent" => config.allow_administrator_agent = Some(parse_bool(value)),
        _ => return Err(anyhow!("Unsupported config key: {key}")),
    }
    write_persisted_config(&config)
}

pub fn set_openai_api_key(value: &str) -> Result<()> {
    set_secret(OPENAI_KEY_USER, value)
}

pub fn set_agent_token(value: &str) -> Result<()> {
    set_secret(AGENT_TOKEN_USER, value)
}

pub fn rotate_owner_token() -> Result<String> {
    let path = auth_path();
    let mut auth: AuthFile = read_json(&path).unwrap_or_default();
    auth.owner_token = Some(random_token(24));
    write_json(&path, &auth)?;
    Ok(auth.owner_token.unwrap_or_default())
}

pub fn show_owner_token() -> Result<String> {
    let auth: AuthFile =
        read_json(&auth_path()).context("auth.json is missing; run codexbridge setup first")?;
    auth.owner_token.context("owner token is missing")
}

fn get_secret(user: &str) -> Result<Option<String>> {
    let entry = Entry::new(SERVICE, user)?;
    match entry.get_password() {
        Ok(value) if !value.trim().is_empty() => Ok(Some(value)),
        Ok(_) => Ok(None),
        Err(_) => Ok(None),
    }
}

fn set_secret(user: &str, value: &str) -> Result<()> {
    let entry = Entry::new(SERVICE, user)?;
    entry.set_password(value)?;
    Ok(())
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Result<T> {
    let text = fs::read_to_string(path).with_context(|| format!("read {}", path.display()))?;
    serde_json::from_str(&text).with_context(|| format!("parse {}", path.display()))
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, format!("{}\n", serde_json::to_string_pretty(value)?))
        .with_context(|| format!("write {}", path.display()))
}

fn normalize_base_url(value: &str) -> String {
    value.trim().trim_end_matches('/').to_string()
}

fn default_codex_command() -> String {
    if cfg!(windows) {
        if let Ok(local) = env::var("LOCALAPPDATA") {
            let desktop = format!(r"{local}\OpenAI\Codex\bin\codex.exe");
            if Path::new(&desktop).is_file() {
                return desktop;
            }
        }
    }
    // npm installs codex.cmd/codex.ps1 on PATH.
    which::which("codex")
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "codex".into())
}

fn default_secret_path_denylist() -> Vec<String> {
    [
        ".env",
        ".env.*",
        "*.pem",
        "*.key",
        "*.p12",
        "*.pfx",
        "id_rsa",
        "id_dsa",
        "id_ecdsa",
        "id_ed25519",
        ".ssh/**",
        ".aws/**",
        ".azure/**",
        ".kube/**",
        ".npmrc",
        ".pypirc",
        "auth.json",
        "*token*",
        "*secret*",
        "*credential*",
    ]
    .into_iter()
    .map(str::to_string)
    .collect()
}

fn random_token(bytes: usize) -> String {
    let mut buf = vec![0_u8; bytes];
    rand::rng().fill_bytes(&mut buf);
    base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, buf)
}

fn env_string(name: &str) -> Option<String> {
    env::var(name).ok().filter(|value| !value.trim().is_empty())
}

fn env_list(name: &str) -> Option<Vec<String>> {
    env_string(name).map(|value| {
        value
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect()
    })
}

fn env_path_list(name: &str) -> Option<Vec<String>> {
    env_string(name).map(|value| split_path_list(&value))
}

fn env_json_vec(name: &str) -> Option<Vec<String>> {
    env_string(name).and_then(|value| serde_json::from_str(&value).ok())
}

fn env_bool(name: &str) -> Option<bool> {
    env_string(name).map(|value| parse_bool(&value))
}

fn env_u16(name: &str) -> Option<u16> {
    env_string(name).and_then(|value| value.parse().ok())
}

fn env_u64(name: &str) -> Option<u64> {
    env_string(name).and_then(|value| value.parse().ok())
}

fn parse_bool(value: &str) -> bool {
    matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

fn home_dir() -> PathBuf {
    directories::BaseDirs::new()
        .map(|dirs| dirs.home_dir().to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn panel_roots_are_added_after_base_roots_without_duplicates() {
        if env::var_os("CODEXBRIDGE_ALLOWED_ROOTS").is_some() {
            return; // base roots come from the environment on this machine
        }
        let file = ConfigFile {
            allowed_roots: Some(vec![r"C:\Base".into()]),
            extra_allowed_roots: Some(vec![r"D:\Docs".into(), r"c:\base".into(), r"d:\docs".into()]),
            ..ConfigFile::default()
        };
        let roots = allowed_roots_from(&file);
        assert_eq!(roots, vec![normalize_path(r"C:\Base"), normalize_path(r"D:\Docs")]);
        assert_eq!(base_allowed_roots(&file), vec![normalize_path(r"C:\Base")]);
    }
}
