//! Local control UI: a small HTTP server bound to 127.0.0.1 only.
//!
//! Security model (the threat is other web pages in the user's browser and the
//! network, not other processes of the same Windows user):
//! - binds 127.0.0.1 only, never 0.0.0.0;
//! - Host header must be 127.0.0.1:PORT or localhost:PORT (blocks DNS rebinding);
//! - a per-run login key (printed to the console / opened in the browser) sets an
//!   HttpOnly SameSite=Strict session cookie; every /api call needs that cookie;
//! - every state-changing call also needs the per-run CSRF header and a JSON body,
//!   and a cross-origin Origin header is rejected;
//! - CSP allows only same-origin scripts; the page is never framed or cached.

use std::{
    fs,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use anyhow::{Context, Result, anyhow};
use axum::{
    Json, Router,
    extract::{Path as UrlPath, Query, Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Redirect, Response},
    routing::{delete, get, post},
};
use base64::Engine;
use rand::RngCore;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::oneshot;

use crate::{
    config::{self, AppConfig},
    doctor,
    models::{FolderPermissionRecord, PermissionFlags},
    paths, relay,
    store::Store,
    tasks,
};

const INDEX_HTML: &str = include_str!("ui/index.html");
const APP_JS: &str = include_str!("ui/app.js");
const APP_CSS: &str = include_str!("ui/app.css");
const LOGO_SVG: &str = include_str!("ui/logo.svg");
const SESSION_COOKIE: &str = "ckm_ui_session";
const CSRF_HEADER: &str = "x-ckm-csrf";
const MAX_BROWSE_ENTRIES: usize = 500;

pub struct UiOptions {
    pub port: u16,
    pub open_browser: bool,
    pub start_agent: bool,
}

struct UiState {
    port: u16,
    login_key: String,
    session: String,
    csrf: String,
    agent: Mutex<Option<AgentHandle>>,
}

/// The relay agent keeps a SQLite connection across awaits, so it runs on its
/// own thread and runtime; `stop` ends it.
struct AgentHandle {
    thread: std::thread::JoinHandle<()>,
    stop: Option<oneshot::Sender<()>>,
}

type Shared = Arc<UiState>;

pub async fn run(options: UiOptions) -> Result<()> {
    let listener = match tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], options.port))).await {
        Ok(listener) => listener,
        Err(error) if options.port != 0 => {
            eprintln!("Port {} is busy ({error}); using a random free port.", options.port);
            tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).await?
        }
        Err(error) => return Err(error.into()),
    };
    let port = listener.local_addr()?.port();
    let state: Shared = Arc::new(UiState {
        port,
        login_key: random_secret(),
        session: random_secret(),
        csrf: random_secret(),
        agent: Mutex::new(None),
    });
    let login_url = format!("http://127.0.0.1:{port}/login?key={}", state.login_key);

    if options.start_agent {
        if let Err(error) = start_agent(&state) {
            eprintln!("Agent not started: {error}");
        }
    }

    let app = router(state.clone());
    println!("ContextKM local control UI (only this PC can open it):");
    println!("  {login_url}");
    println!("Keep this window open. Close it to stop the UI and the agent.");
    if options.open_browser {
        open_in_browser(&login_url);
    }
    axum::serve(listener, app).await?;
    Ok(())
}

fn router(state: Shared) -> Router {
    Router::new()
        .route("/", get(index))
        .route("/login", get(login))
        .route("/app.js", get(app_js))
        .route("/app.css", get(app_css))
        .route("/logo.svg", get(logo_svg))
        .route("/api/state", get(api_state))
        .route("/api/browse", get(api_browse))
        .route("/api/pick", get(api_pick))
        .route("/api/roots", post(api_add_root))
        .route("/api/roots/remove", post(api_remove_root))
        .route("/api/permissions", post(api_save_permission))
        .route("/api/permissions/{id}", delete(api_delete_permission))
        .route("/api/security/runners", post(api_runners))
        .route("/api/security/local-approval", post(api_local_approval))
        .route("/api/tasks/{id}/approve-local", post(api_task_approve))
        .route("/api/tasks/{id}/cancel", post(api_task_cancel))
        .route("/api/devices/{id}/{action}", post(api_device_action))
        .route("/api/pairing", post(api_pairing))
        .route("/api/agent/start", post(api_agent_start))
        .route("/api/agent/stop", post(api_agent_stop))
        .layer(middleware::from_fn_with_state(state.clone(), guard))
        .with_state(state)
}

// ---------- security middleware ----------

async fn guard(State(state): State<Shared>, request: Request, next: Next) -> Response {
    if !host_allowed(request.headers(), state.port) {
        return plain(StatusCode::MISDIRECTED_REQUEST, "Host not allowed");
    }
    let path = request.uri().path().to_string();
    let public = path == "/login" || path == "/app.css";
    if !public && !has_session(request.headers(), &state.session) {
        return if path.starts_with("/api/") {
            plain(StatusCode::UNAUTHORIZED, "Not signed in to the local UI")
        } else {
            locked_page()
        };
    }
    if request.method() != Method::GET && request.method() != Method::HEAD {
        if !origin_allowed(request.headers(), state.port) {
            return plain(StatusCode::FORBIDDEN, "Cross-origin request blocked");
        }
        let csrf_ok = request
            .headers()
            .get(CSRF_HEADER)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| constant_time_eq(value, &state.csrf));
        if !csrf_ok {
            return plain(StatusCode::FORBIDDEN, "Missing or wrong CSRF token");
        }
        let json_body = request
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("application/json"));
        if !json_body {
            return plain(StatusCode::UNSUPPORTED_MEDIA_TYPE, "JSON body required");
        }
    }
    let mut response = next.run(request).await;
    harden(response.headers_mut());
    response
}

fn host_allowed(headers: &HeaderMap, port: u16) -> bool {
    let Some(host) = headers.get(header::HOST).and_then(|value| value.to_str().ok()) else {
        return false;
    };
    host == format!("127.0.0.1:{port}") || host == format!("localhost:{port}")
}

fn origin_allowed(headers: &HeaderMap, port: u16) -> bool {
    match headers.get(header::ORIGIN).and_then(|value| value.to_str().ok()) {
        None => true,
        Some(origin) => {
            origin == format!("http://127.0.0.1:{port}") || origin == format!("http://localhost:{port}")
        }
    }
}

fn has_session(headers: &HeaderMap, session: &str) -> bool {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .any(|(name, value)| name == SESSION_COOKIE && constant_time_eq(value, session))
}

fn harden(headers: &mut HeaderMap) {
    let set = |headers: &mut HeaderMap, name: &'static str, value: &'static str| {
        headers.insert(name, HeaderValue::from_static(value));
    };
    set(
        headers,
        "content-security-policy",
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    set(headers, "x-frame-options", "DENY");
    set(headers, "x-content-type-options", "nosniff");
    set(headers, "referrer-policy", "no-referrer");
    set(headers, "cache-control", "no-store");
    set(headers, "cross-origin-opener-policy", "same-origin");
    set(headers, "cross-origin-resource-policy", "same-origin");
}

fn constant_time_eq(left: &str, right: &str) -> bool {
    let (a, b) = (left.as_bytes(), right.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn random_secret() -> String {
    let mut buf = [0u8; 32];
    rand::rng().fill_bytes(&mut buf);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(buf)
}

// ---------- pages ----------

#[derive(Deserialize)]
struct LoginQuery {
    key: Option<String>,
}

async fn login(State(state): State<Shared>, Query(query): Query<LoginQuery>) -> Response {
    let ok = query.key.as_deref().is_some_and(|key| constant_time_eq(key, &state.login_key));
    if !ok {
        return locked_page();
    }
    let mut response = Redirect::to("/").into_response();
    let cookie = format!("{SESSION_COOKIE}={}; HttpOnly; SameSite=Strict; Path=/", state.session);
    if let Ok(value) = HeaderValue::from_str(&cookie) {
        response.headers_mut().insert(header::SET_COOKIE, value);
    }
    response
}

async fn index(State(state): State<Shared>) -> Response {
    let html = INDEX_HTML.replace("__CKM_CSRF__", &state.csrf);
    ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], html).into_response()
}

async fn app_js() -> Response {
    ([(header::CONTENT_TYPE, "text/javascript; charset=utf-8")], APP_JS).into_response()
}

async fn app_css() -> Response {
    ([(header::CONTENT_TYPE, "text/css; charset=utf-8")], APP_CSS).into_response()
}

async fn logo_svg() -> Response {
    ([(header::CONTENT_TYPE, "image/svg+xml")], LOGO_SVG).into_response()
}

fn locked_page() -> Response {
    let html = r#"<!doctype html><html lang="en"><head><meta charset="utf-8"><title>ContextKM Agent Bridge</title>
<link rel="stylesheet" href="/app.css"></head><body><main class="locked"><h1>ContextKM Agent Bridge</h1>
<p>Open this page with the link printed by <code>codexbridge ui</code> (or START_CODEXBRIDGE.bat).</p></main></body></html>"#;
    let mut response = (StatusCode::UNAUTHORIZED, [(header::CONTENT_TYPE, "text/html; charset=utf-8")], html)
        .into_response();
    harden(response.headers_mut());
    response
}

fn plain(status: StatusCode, message: &'static str) -> Response {
    let mut response = (status, Json(json!({ "error": message }))).into_response();
    harden(response.headers_mut());
    response
}

// ---------- API helpers ----------

struct ApiError(anyhow::Error);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (StatusCode::BAD_REQUEST, Json(json!({ "error": self.0.to_string() }))).into_response()
    }
}

impl<E: Into<anyhow::Error>> From<E> for ApiError {
    fn from(error: E) -> Self {
        Self(error.into())
    }
}

type ApiResult = std::result::Result<Json<Value>, ApiError>;

fn open() -> Result<(AppConfig, Store)> {
    let config = config::load_config()?;
    let store = Store::open(&config.state_dir)?;
    Ok((config, store))
}

fn effective_local_approval(config: &AppConfig, store: &Store) -> bool {
    match store.get_security_flag("require_local_approval").ok().flatten().as_deref() {
        Some("1") => true,
        Some("0") => false,
        _ => config.require_local_approval,
    }
}

fn read_agent_status(config: &AppConfig) -> Value {
    let path = Path::new(&config.state_dir).join("hosted-agent-status.json");
    fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or(Value::Null)
}

fn relay_url(config: &AppConfig) -> String {
    config
        .relay_url
        .clone()
        .unwrap_or_else(|| "https://agent.contextkm.com".into())
        .trim_end_matches('/')
        .to_string()
}

fn agent_running(state: &UiState) -> bool {
    state
        .agent
        .lock()
        .map(|guard| guard.as_ref().is_some_and(|handle| !handle.thread.is_finished()))
        .unwrap_or(false)
}

fn same_path(a: &str, b: &Path) -> bool {
    paths::is_path_inside_root(a, b) && paths::is_path_inside_root(b, a)
}

// ---------- API handlers ----------

async fn api_state(State(state): State<Shared>) -> ApiResult {
    let (config, store) = open()?;
    let checks: Vec<Value> = doctor::run(&config)
        .into_iter()
        .map(|check| json!({ "ok": check.ok, "name": check.name, "detail": check.detail }))
        .collect();
    let tasks: Vec<_> = store.list_tasks(None)?.into_iter().take(30).collect();
    Ok(Json(json!({
        "config": {
            "appName": config.app_name,
            "relayUrl": relay_url(&config),
            "resource": format!("{}/mcp", relay_url(&config)),
            "allowedRoots": config.allowed_roots,
            "baseRoots": config::allowed_roots_by_source().0,
            "extraRoots": config::allowed_roots_by_source().1,
            "directFileTools": config.direct_file_tools_enabled,
            "shellTool": config.shell_tool_enabled,
            "runner": config.runner,
            "codexCommand": config.codex_command,
            "agentTokenConfigured": config.agent_token.is_some(),
        },
        "security": {
            "runnersDisabled": store.get_security_flag("runners_disabled")?.as_deref() == Some("1"),
            "localApproval": if effective_local_approval(&config, &store) { "manual" } else { "auto" },
        },
        "agent": { "running": agent_running(&state), "status": read_agent_status(&config) },
        "permissions": store.list_folder_permissions()?,
        "devices": store.list_devices()?,
        "tasks": tasks,
        "doctor": checks,
    })))
}

#[derive(Deserialize)]
struct BrowseQuery {
    path: Option<String>,
}

async fn api_browse(Query(query): Query<BrowseQuery>) -> ApiResult {
    let (config, store) = open()?;
    let requested = query.path.unwrap_or_default();
    if requested.trim().is_empty() {
        let roots: Vec<Value> = config
            .allowed_roots
            .iter()
            .map(|root| entry_json(&store, Path::new(root), false))
            .collect::<Result<_>>()?;
        return Ok(Json(json!({ "path": null, "parent": null, "entries": roots })));
    }
    let dir = paths::assert_allowed_path(&requested, &config.allowed_roots)?;
    if !dir.is_dir() {
        return Err(anyhow!("Not a folder: {}", dir.display()).into());
    }
    let parent = dir
        .parent()
        .filter(|parent| paths::assert_allowed_path(parent, &config.allowed_roots).is_ok())
        .map(|parent| paths::normalize_path(parent));
    let mut dirs: Vec<(String, PathBuf, bool)> = Vec::new();
    for entry in fs::read_dir(&dir).with_context(|| format!("read {}", dir.display()))? {
        let Ok(entry) = entry else { continue };
        let Ok(meta) = fs::symlink_metadata(entry.path()) else { continue };
        let is_link = meta.file_type().is_symlink() || is_reparse_point(&meta);
        let is_dir = if is_link { entry.path().is_dir() } else { meta.is_dir() };
        if !is_dir {
            continue;
        }
        dirs.push((entry.file_name().to_string_lossy().into_owned(), entry.path(), is_link));
    }
    dirs.sort_by_key(|(name, _, _)| name.to_lowercase());
    let truncated = dirs.len() > MAX_BROWSE_ENTRIES;
    let entries: Vec<Value> = dirs
        .into_iter()
        .take(MAX_BROWSE_ENTRIES)
        .map(|(_, path, is_link)| entry_json(&store, &path, is_link))
        .collect::<Result<_>>()?;
    Ok(Json(json!({
        "path": paths::normalize_path(&dir),
        "parent": parent,
        "entries": entries,
        "truncated": truncated,
    })))
}

// ---------- allowed roots (folder picker) ----------

/// Lists sub-folders of any folder (or the drives) so the user can pick a new
/// allowed root. Folder names only; nothing here exposes a folder to AI apps.
async fn api_pick(Query(query): Query<BrowseQuery>) -> ApiResult {
    let requested = query.path.unwrap_or_default();
    if requested.trim().is_empty() {
        let entries: Vec<Value> = drive_roots()
            .into_iter()
            .map(|path| json!({ "name": path.clone(), "path": path, "isLink": false }))
            .collect();
        return Ok(Json(json!({ "path": null, "parent": null, "entries": entries })));
    }
    let dir = PathBuf::from(requested.trim());
    if !dir.is_absolute() || !dir.is_dir() {
        return Err(anyhow!("Not a folder: {}", dir.display()).into());
    }
    let mut dirs: Vec<(String, PathBuf, bool)> = Vec::new();
    for entry in fs::read_dir(&dir).with_context(|| format!("read {}", dir.display()))? {
        let Ok(entry) = entry else { continue };
        let Ok(meta) = fs::symlink_metadata(entry.path()) else { continue };
        let is_link = meta.file_type().is_symlink() || is_reparse_point(&meta);
        let is_dir = if is_link { entry.path().is_dir() } else { meta.is_dir() };
        if is_dir {
            dirs.push((entry.file_name().to_string_lossy().into_owned(), entry.path(), is_link));
        }
    }
    dirs.sort_by_key(|(name, _, _)| name.to_lowercase());
    let truncated = dirs.len() > MAX_BROWSE_ENTRIES;
    let entries: Vec<Value> = dirs
        .into_iter()
        .take(MAX_BROWSE_ENTRIES)
        .map(|(name, path, is_link)| json!({ "name": name, "path": paths::normalize_path(&path), "isLink": is_link }))
        .collect();
    Ok(Json(json!({
        "path": paths::normalize_path(&dir),
        "parent": dir.parent().map(paths::normalize_path),
        "entries": entries,
        "truncated": truncated,
    })))
}

#[cfg(windows)]
fn drive_roots() -> Vec<String> {
    (b'A'..=b'Z')
        .map(|letter| format!("{}:\\", letter as char))
        .filter(|root| Path::new(root).is_dir())
        .collect()
}

#[cfg(not(windows))]
fn drive_roots() -> Vec<String> {
    vec!["/".into()]
}

/// Checks a folder before it becomes an allowed root and returns its normalized path.
fn validate_new_root(config: &AppConfig, requested: &str) -> Result<String> {
    let dir = PathBuf::from(requested.trim());
    if !dir.is_absolute() {
        return Err(anyhow!("Pick a full folder path."));
    }
    if !dir.is_dir() {
        return Err(anyhow!("Not a folder: {}", dir.display()));
    }
    if dir.parent().is_none() {
        return Err(anyhow!("A whole drive cannot be added; pick a folder on it."));
    }
    let normalized = paths::normalize_path(&dir);
    if !same_path(&paths::normalize_path(paths::real_path(&dir)), &dir) {
        return Err(anyhow!("Links/junctions cannot be added; pick the real folder instead."));
    }
    for own in [&config.config_dir, &config.state_dir, &config.worktree_root] {
        let own_path = Path::new(own.as_str());
        let under_own_dir = own_path
            .components()
            .any(|part| part.as_os_str().to_string_lossy().eq_ignore_ascii_case(".codexbridge"));
        if paths::is_path_inside_root(&dir, own_path) || (paths::is_path_inside_root(own_path, &dir) && !under_own_dir) {
            return Err(anyhow!("This folder holds the bridge's own settings and cannot be added."));
        }
    }
    if let Some(root) = config.allowed_roots.iter().find(|root| paths::is_path_inside_root(&dir, root.as_str())) {
        return Err(anyhow!("Already available: it is inside the allowed root {root}"));
    }
    Ok(normalized)
}

#[derive(Deserialize)]
struct RootBody {
    path: String,
}

async fn api_add_root(Json(body): Json<RootBody>) -> ApiResult {
    let (config, store) = open()?;
    let path = validate_new_root(&config, &body.path)?;
    config::add_extra_allowed_root(&path)?;
    store.add_audit_event("allowed_root_added", json!({ "path": path, "source": "local-ui" }))?;
    Ok(Json(json!({ "added": path })))
}

async fn api_remove_root(Json(body): Json<RootBody>) -> ApiResult {
    let (config, store) = open()?;
    let (_base, extra) = config::allowed_roots_by_source();
    let Some(root) = extra.iter().find(|root| same_path(root, Path::new(body.path.trim()))).cloned() else {
        return Err(anyhow!("Only folders added in this panel can be removed here.").into());
    };
    // Rules under this root would silently stop working; ask to remove them first.
    let others: Vec<&String> = config.allowed_roots.iter().filter(|other| !same_path(other, Path::new(&root))).collect();
    let orphaned = store
        .list_folder_permissions()?
        .into_iter()
        .filter(|rule| paths::is_path_inside_root(&rule.path, &root))
        .filter(|rule| !others.iter().any(|other| paths::is_path_inside_root(&rule.path, other.as_str())))
        .count();
    if orphaned > 0 {
        return Err(anyhow!(
            "{orphaned} access rule(s) are inside this folder. Remove them in \"All access rules\" first."
        )
        .into());
    }
    config::remove_extra_allowed_root(&root)?;
    store.add_audit_event("allowed_root_removed", json!({ "path": root, "source": "local-ui" }))?;
    Ok(Json(json!({ "removed": root })))
}

#[cfg(windows)]
fn is_reparse_point(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_reparse_point(_meta: &fs::Metadata) -> bool {
    false
}

fn entry_json(store: &Store, path: &Path, is_link: bool) -> Result<Value> {
    let normalized = paths::normalize_path(path);
    let rule: Option<FolderPermissionRecord> = store.find_folder_permission_for_path(path)?;
    let exact = rule.as_ref().is_some_and(|rule| same_path(&rule.path, path));
    Ok(json!({
        "name": path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| normalized.clone()),
        "path": normalized,
        "isLink": is_link,
        "rule": if exact { rule.clone() } else { None },
        "effective": rule.as_ref().map(|rule| json!({
            "view": rule.can_view,
            "create": rule.can_create,
            "edit": rule.can_edit,
            "delete": rule.can_delete,
            "shell": rule.can_shell,
            "from": rule.path,
        })),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavePermission {
    path: String,
    label: Option<String>,
    #[serde(flatten)]
    flags: PermissionFlags,
}

async fn api_save_permission(Json(body): Json<SavePermission>) -> ApiResult {
    let (config, store) = open()?;
    let dir = paths::assert_allowed_path(&body.path, &config.allowed_roots)?;
    if !dir.is_dir() {
        return Err(anyhow!("Not a folder: {}", dir.display()).into());
    }
    if !same_path(&paths::normalize_path(paths::real_path(&dir)), &dir) {
        return Err(anyhow!("Links/junctions cannot be exposed; expose the real folder instead.").into());
    }
    let label = body.label.as_deref().map(str::trim).filter(|label| !label.is_empty());
    let saved = store.upsert_folder_permission(&paths::normalize_path(&dir), label, body.flags)?;
    Ok(Json(json!({ "permission": saved })))
}

async fn api_delete_permission(UrlPath(id): UrlPath<String>) -> ApiResult {
    let (_config, store) = open()?;
    let rule = store.get_folder_permission(&id)?;
    let removed = store.delete_folder_permission(&id)?;
    store.add_audit_event(
        "folder_permission_removed",
        json!({ "id": id, "path": rule.map(|rule| rule.path), "source": "local-ui" }),
    )?;
    Ok(Json(json!({ "removed": removed })))
}

#[derive(Deserialize)]
struct RunnersBody {
    disabled: bool,
}

async fn api_runners(Json(body): Json<RunnersBody>) -> ApiResult {
    let (_config, store) = open()?;
    store.set_security_flag("runners_disabled", if body.disabled { "1" } else { "0" })?;
    store.add_audit_event(
        if body.disabled { "runners_disabled" } else { "runners_enabled" },
        json!({ "source": "local-ui" }),
    )?;
    Ok(Json(json!({ "runnersDisabled": body.disabled })))
}

#[derive(Deserialize)]
struct ApprovalBody {
    mode: String,
}

async fn api_local_approval(Json(body): Json<ApprovalBody>) -> ApiResult {
    let manual = match body.mode.as_str() {
        "manual" => true,
        "auto" => false,
        _ => return Err(anyhow!("mode must be manual or auto").into()),
    };
    let (_config, store) = open()?;
    store.set_security_flag("require_local_approval", if manual { "1" } else { "0" })?;
    store.add_audit_event(
        if manual { "local_approval_manual" } else { "local_approval_auto" },
        json!({ "source": "local-ui" }),
    )?;
    Ok(Json(json!({ "localApproval": body.mode })))
}

async fn api_task_approve(UrlPath(id): UrlPath<String>) -> ApiResult {
    let (config, store) = open()?;
    Ok(Json(json!({ "task": tasks::approve_local_task(&store, &config, &id)? })))
}

async fn api_task_cancel(UrlPath(id): UrlPath<String>) -> ApiResult {
    let (_config, store) = open()?;
    Ok(Json(json!({ "task": tasks::cancel_task(&store, &id)? })))
}

async fn api_device_action(UrlPath((id, action)): UrlPath<(String, String)>) -> ApiResult {
    let (_config, store) = open()?;
    let status = match action.as_str() {
        "pause" => "paused",
        "resume" => "active",
        "revoke" => "revoked",
        _ => return Err(anyhow!("Unknown device action: {action}").into()),
    };
    Ok(Json(json!({ "device": store.update_device_status(&id, status)? })))
}

async fn api_pairing(State(state): State<Shared>) -> ApiResult {
    let config = config::load_config()?;
    let relay_url = relay_url(&config);
    // An active device gets a reconnect code: the running agent keeps its token,
    // so the new AI connection is bound to the device that is actually polling.
    if let Some(token) = config.agent_token.as_deref() {
        if let Some(pairing) = relay::reconnect_if_active(&relay_url, &config, token).await? {
            let resource = pairing.resource.clone().unwrap_or_else(|| format!("{relay_url}/mcp"));
            return Ok(Json(json!({
                "pairingCode": pairing.pairing_code,
                "resource": resource,
                "deviceId": pairing.device_id,
                "expiresAt": pairing.expires_at,
                "reconnect": true,
            })));
        }
    }
    let pairing = relay::start_pairing(&relay_url, &config, None).await?;
    config::set_agent_token(&pairing.device_token)?;
    // Restart the agent so it waits for approval with the new device token.
    stop_agent(&state)?;
    start_agent(&state)?;
    let resource = pairing.resource.clone().unwrap_or_else(|| format!("{relay_url}/mcp"));
    relay::write_agent_status(
        &config,
        json!({
            "state": "waiting_for_approval",
            "relayUrl": relay_url,
            "resource": resource,
            "deviceId": pairing.device_id,
            "expiresAt": pairing.expires_at,
            "pairingCode": pairing.pairing_code,
            "generatedBy": "rust-local-ui",
        }),
    )?;
    Ok(Json(json!({
        "pairingCode": pairing.pairing_code,
        "resource": resource,
        "deviceId": pairing.device_id,
        "expiresAt": pairing.expires_at,
    })))
}

async fn api_agent_start(State(state): State<Shared>) -> ApiResult {
    start_agent(&state)?;
    Ok(Json(json!({ "running": true })))
}

async fn api_agent_stop(State(state): State<Shared>) -> ApiResult {
    if stop_agent(&state)? {
        let config = config::load_config()?;
        relay::write_agent_status(&config, json!({ "state": "stopped", "relayUrl": relay_url(&config) }))?;
    }
    Ok(Json(json!({ "running": false })))
}

/// Signals the agent thread to stop. Returns whether one was running.
fn stop_agent(state: &UiState) -> Result<bool> {
    let handle = state.agent.lock().map_err(|_| anyhow!("agent lock poisoned"))?.take();
    let Some(mut handle) = handle else {
        return Ok(false);
    };
    if let Some(stop) = handle.stop.take() {
        let _ = stop.send(());
    }
    Ok(true)
}

fn start_agent(state: &UiState) -> Result<()> {
    let mut guard = state.agent.lock().map_err(|_| anyhow!("agent lock poisoned"))?;
    if guard.as_ref().is_some_and(|handle| !handle.thread.is_finished()) {
        return Ok(());
    }
    // Reload so a token saved by a fresh pairing is picked up.
    let mut config = config::load_config()?;
    let relay_url = relay_url(&config);
    crate::apply_hosted_agent_defaults(&mut config, &relay_url);
    let (stop_tx, stop_rx) = oneshot::channel::<()>();
    let thread = std::thread::Builder::new().name("relay-agent".into()).spawn(move || {
        let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
            Ok(runtime) => runtime,
            Err(error) => {
                eprintln!("[agent] runtime failed: {error}");
                return;
            }
        };
        runtime.block_on(async move {
            tokio::select! {
                result = relay::run_agent(config.clone(), None, relay_url.clone()) => {
                    if let Err(error) = result {
                        eprintln!("[agent] stopped: {error}");
                        relay::write_agent_status(
                            &config,
                            json!({ "state": "error", "relayUrl": relay_url, "error": error.to_string() }),
                        )
                        .ok();
                    }
                }
                _ = stop_rx => {}
            }
        });
    })?;
    *guard = Some(AgentHandle { thread, stop: Some(stop_tx) });
    Ok(())
}

fn open_in_browser(url: &str) {
    #[cfg(windows)]
    let result = std::process::Command::new("rundll32").args(["url.dll,FileProtocolHandler", url]).spawn();
    #[cfg(target_os = "macos")]
    let result = std::process::Command::new("open").arg(url).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let result = std::process::Command::new("xdg-open").arg(url).spawn();
    if let Err(error) = result {
        eprintln!("Could not open a browser ({error}); open the link above manually.");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in pairs {
            map.append(*name, HeaderValue::from_str(value).unwrap());
        }
        map
    }

    #[test]
    fn host_check_blocks_dns_rebinding() {
        assert!(host_allowed(&headers(&[("host", "127.0.0.1:7681")]), 7681));
        assert!(host_allowed(&headers(&[("host", "localhost:7681")]), 7681));
        assert!(!host_allowed(&headers(&[("host", "evil.example:7681")]), 7681));
        assert!(!host_allowed(&headers(&[("host", "127.0.0.1:9999")]), 7681));
        assert!(!host_allowed(&HeaderMap::new(), 7681));
    }

    #[test]
    fn origin_check_blocks_other_sites() {
        assert!(origin_allowed(&HeaderMap::new(), 7681));
        assert!(origin_allowed(&headers(&[("origin", "http://127.0.0.1:7681")]), 7681));
        assert!(!origin_allowed(&headers(&[("origin", "https://evil.example")]), 7681));
        assert!(!origin_allowed(&headers(&[("origin", "null")]), 7681));
    }

    fn root_test_config(root: &Path, own: &Path) -> AppConfig {
        let mut config = crate::config::load_config().unwrap();
        config.allowed_roots = vec![paths::normalize_path(root)];
        config.config_dir = paths::normalize_path(own);
        config.state_dir = paths::normalize_path(own.join("state"));
        config.worktree_root = paths::normalize_path(own.join("worktrees"));
        config
    }

    #[test]
    fn new_root_must_be_a_real_folder_outside_existing_roots_and_own_dirs() {
        let temp = tempfile::tempdir().unwrap();
        // The temp folder can be a short 8.3 path, which is refused like a link.
        let base = paths::real_path(temp.path());
        let existing = base.join("existing");
        let other = base.join("other");
        let own = base.join("bridge-own");
        for dir in [&existing, &other, &own.join("state")] {
            fs::create_dir_all(dir).unwrap();
        }
        fs::create_dir_all(existing.join("child")).unwrap();
        fs::write(other.join("file.txt"), "x").unwrap();
        let config = root_test_config(&existing, &own);

        assert_eq!(validate_new_root(&config, &other.to_string_lossy()).unwrap(), paths::normalize_path(&other));
        assert!(validate_new_root(&config, &existing.join("child").to_string_lossy()).is_err(), "already covered");
        assert!(validate_new_root(&config, &other.join("file.txt").to_string_lossy()).is_err(), "not a folder");
        assert!(validate_new_root(&config, &other.join("missing").to_string_lossy()).is_err(), "missing");
        assert!(validate_new_root(&config, "relative/path").is_err(), "relative");
        assert!(validate_new_root(&config, &own.join("state").to_string_lossy()).is_err(), "inside own dirs");
        assert!(validate_new_root(&config, &base.to_string_lossy()).is_err(), "contains own dirs");
        let drive = if cfg!(windows) { "C:\\" } else { "/" };
        assert!(validate_new_root(&config, drive).is_err(), "whole drive");
    }

    #[test]
    fn session_cookie_must_match() {
        assert!(has_session(&headers(&[("cookie", "a=1; ckm_ui_session=abc")]), "abc"));
        assert!(!has_session(&headers(&[("cookie", "ckm_ui_session=abd")]), "abc"));
        assert!(!has_session(&HeaderMap::new(), "abc"));
    }
}
