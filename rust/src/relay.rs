use std::{fs, path::Path, time::Duration};

use anyhow::{Context, Result, anyhow};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::time;

use crate::{config, config::AppConfig, store::Store, tools};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingResponse {
    pub pairing_code: String,
    /// Empty for a reconnect code: the relay keeps the device's existing token.
    #[serde(default)]
    pub device_token: String,
    pub device_id: String,
    pub expires_at: String,
    pub resource: Option<String>,
    pub status: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RelayJob {
    id: String,
    tool: String,
    input: Value,
    expires_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PollResponse {
    request: Option<RelayJob>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StatusResponse {
    device: Option<DeviceStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DeviceStatus {
    id: Option<String>,
    status: Option<String>,
}

pub async fn start_pairing(
    relay_url: &str,
    config: &AppConfig,
    device_name: Option<&str>,
) -> Result<PairingResponse> {
    let client = Client::new();
    let response = client
        .post(format!(
            "{}/agent/pairing/start",
            relay_url.trim_end_matches('/')
        ))
        .headers(cloudflare_headers(config)?)
        .json(&json!({ "deviceName": device_name.unwrap_or(&device_name_default()) }))
        .send()
        .await?;
    parse_json(response).await
}

pub async fn reconnect_pairing(
    relay_url: &str,
    config: &AppConfig,
    token: &str,
) -> Result<PairingResponse> {
    let client = Client::new();
    let response = client
        .post(format!(
            "{}/agent/pairing/reconnect",
            relay_url.trim_end_matches('/')
        ))
        .bearer_auth(token)
        .headers(cloudflare_headers(config)?)
        .json(&json!({}))
        .send()
        .await?;
    parse_json(response).await
}

/// A reconnect pairing code for the device behind `token`, if that device is active.
/// None when the token is unknown, revoked, paused or still pending.
pub async fn reconnect_if_active(
    relay_url: &str,
    config: &AppConfig,
    token: &str,
) -> Result<Option<PairingResponse>> {
    let Ok(status) = read_status(relay_url, config, token).await else {
        return Ok(None);
    };
    if status.device.as_ref().and_then(|d| d.status.as_deref()) != Some("active") {
        return Ok(None);
    }
    reconnect_pairing(relay_url, config, token).await.map(Some)
}

pub async fn run_agent(
    mut config: AppConfig,
    provided_token: Option<String>,
    relay_url: String,
) -> Result<()> {
    assert_agent_privilege_allowed(config.allow_administrator_agent)?;
    let store = Store::open(&config.state_dir)?;
    let token = if let Some(token) = provided_token.or(config.agent_token.clone()) {
        let status = read_status(&relay_url, &config, &token).await?;
        if status.device.as_ref().and_then(|d| d.status.as_deref()) == Some("active") {
            if let Ok(pairing) = reconnect_pairing(&relay_url, &config, &token).await {
                print_pairing(
                    "Reconnect this local device with ChatGPT.",
                    &relay_url,
                    &pairing,
                );
                write_agent_status(
                    &config,
                    json!({
                        "state": "paired_and_polling",
                        "relayUrl": relay_url,
                        "resource": pairing.resource,
                        "deviceId": pairing.device_id,
                        "reconnectExpiresAt": pairing.expires_at,
                    }),
                )?;
            }
            token
        } else {
            wait_for_approval(&relay_url, &config, &token, status).await?;
            token
        }
    } else {
        let pairing = start_pairing(&relay_url, &config, None).await?;
        config::set_agent_token(&pairing.device_token).ok();
        print_pairing("Pair this local device with ChatGPT.", &relay_url, &pairing);
        write_agent_status(
            &config,
            json!({
                "state": "waiting_for_approval",
                "relayUrl": relay_url,
                "resource": pairing.resource,
                "deviceId": pairing.device_id,
                "expiresAt": pairing.expires_at,
            }),
        )?;
        wait_for_device_active(&relay_url, &config, &pairing.device_token).await?;
        pairing.device_token
    };

    println!("{} local agent polling {}", config.app_name, relay_url);
    println!("allowed roots: {}", config.allowed_roots.join(", "));
    println!("runner: {}", config.runner);
    loop {
        write_agent_status(
            &config,
            json!({
                "state": "paired_and_polling",
                "relayUrl": relay_url,
                "lastPollAt": chrono::Utc::now().to_rfc3339(),
            }),
        )?;
        // Roots can be added or removed in the control panel while the agent runs.
        config.allowed_roots = config::current_allowed_roots();
        match poll_once(&relay_url, &config, &store, &token).await {
            Ok(true) => println!(
                "[agent] handled relay request at {}",
                chrono::Utc::now().to_rfc3339()
            ),
            Ok(false) => {}
            Err(error) => {
                eprintln!("[agent] {error}");
                write_agent_status(
                    &config,
                    json!({ "state": "error", "relayUrl": relay_url, "error": error.to_string() }),
                )?;
                time::sleep(Duration::from_secs(3)).await;
            }
        }
    }
}

pub async fn poll_once(
    relay_url: &str,
    config: &AppConfig,
    store: &Store,
    token: &str,
) -> Result<bool> {
    let client = Client::new();
    let response = client
        .post(format!("{}/agent/poll", relay_url.trim_end_matches('/')))
        .bearer_auth(token)
        .headers(cloudflare_headers(config)?)
        .json(&json!({ "waitMs": config.relay_poll_timeout_ms }))
        .send()
        .await?;
    let body: PollResponse = parse_json(response).await?;
    let Some(request) = body.request else {
        return Ok(false);
    };
    let result = match tools::execute(&request.tool, request.input, config, store).await {
        Ok(result) => json!({ "ok": true, "result": result }),
        Err(error) => json!({ "ok": false, "error": error.to_string() }),
    };
    let response = client
        .post(format!(
            "{}/agent/results/{}",
            relay_url.trim_end_matches('/'),
            request.id
        ))
        .bearer_auth(token)
        .headers(cloudflare_headers(config)?)
        .json(&result)
        .send()
        .await?;
    let _: Value = parse_json(response).await?;
    Ok(true)
}

pub fn write_agent_status(config: &AppConfig, status: Value) -> Result<()> {
    let state_dir = Path::new(&config.state_dir);
    fs::create_dir_all(state_dir)?;
    let mut status = status;
    if let Some(obj) = status.as_object_mut() {
        obj.insert("pid".into(), json!(std::process::id()));
        obj.insert("updatedAt".into(), json!(chrono::Utc::now().to_rfc3339()));
    }
    let status_path = state_dir.join("hosted-agent-status.json");
    let temp_path = state_dir.join(format!(".hosted-agent-status.{}.tmp", std::process::id()));
    fs::write(
        &temp_path,
        format!("{}\n", serde_json::to_string_pretty(&status)?),
    )?;
    if let Err(error) = fs::rename(&temp_path, &status_path) {
        if status_path.exists() {
            fs::remove_file(&status_path)
                .with_context(|| format!("remove stale status file {}", status_path.display()))?;
            fs::rename(&temp_path, &status_path)
                .with_context(|| format!("replace status file {}", status_path.display()))?;
        } else {
            return Err(error)
                .with_context(|| format!("write status file {}", status_path.display()));
        }
    }
    Ok(())
}

async fn wait_for_device_active(relay_url: &str, config: &AppConfig, token: &str) -> Result<()> {
    loop {
        let status = read_status(relay_url, config, token).await?;
        let device_id = status.device.as_ref().and_then(|device| device.id.clone());
        match status.device.and_then(|device| device.status) {
            Some(status) if status == "active" => {
                write_agent_status(
                    config,
                    json!({
                        "state": "paired_and_polling",
                        "relayUrl": relay_url,
                        "resource": format!("{}/mcp", relay_url.trim_end_matches('/')),
                        "deviceId": device_id,
                    }),
                )?;
                println!("Device paired. Starting relay polling.");
                return Ok(());
            }
            Some(status) if status == "revoked" || status == "paused" => {
                return Err(anyhow!("Device is {status}."));
            }
            other => {
                let status = other.unwrap_or_else(|| "unknown".into());
                write_agent_status(
                    config,
                    json!({
                        "state": "waiting_for_approval",
                        "relayUrl": relay_url,
                        "resource": format!("{}/mcp", relay_url.trim_end_matches('/')),
                        "deviceId": device_id,
                        "deviceStatus": status,
                    }),
                )?;
                println!("[agent] waiting for pairing approval ({status})");
            }
        }
        time::sleep(Duration::from_secs(3)).await;
    }
}

async fn wait_for_approval(
    relay_url: &str,
    config: &AppConfig,
    token: &str,
    initial: StatusResponse,
) -> Result<()> {
    if initial.device.as_ref().and_then(|d| d.status.as_deref()) == Some("active") {
        return Ok(());
    }
    wait_for_device_active(relay_url, config, token).await
}

async fn read_status(relay_url: &str, config: &AppConfig, token: &str) -> Result<StatusResponse> {
    let response = Client::new()
        .get(format!("{}/agent/status", relay_url.trim_end_matches('/')))
        .bearer_auth(token)
        .headers(cloudflare_headers(config)?)
        .send()
        .await?;
    parse_json(response).await
}

async fn parse_json<T: for<'de> Deserialize<'de>>(response: reqwest::Response) -> Result<T> {
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        let error = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|value| {
                value
                    .get("error")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .unwrap_or_else(|| status.to_string());
        return Err(anyhow!(error));
    }
    serde_json::from_str(&text).with_context(|| format!("parse relay JSON: {text}"))
}

fn print_pairing(title: &str, relay_url: &str, pairing: &PairingResponse) {
    println!("{title}");
    println!(
        "Resource: {}",
        pairing
            .resource
            .as_deref()
            .unwrap_or(&format!("{}/mcp", relay_url.trim_end_matches('/')))
    );
    println!("Pairing code: {}", pairing.pairing_code);
    println!("Device ID: {}", pairing.device_id);
    println!("Expires at: {}", pairing.expires_at);
    println!("Leave Owner password blank. It is only for the server admin.");
    println!("Enter this pairing code on the ContextKM Agent Bridge OAuth approval page.");
}

fn cloudflare_headers(config: &AppConfig) -> Result<reqwest::header::HeaderMap> {
    let mut headers = reqwest::header::HeaderMap::new();
    if let (Some(id), Some(secret)) = (
        &config.cloudflare_access_client_id,
        &config.cloudflare_access_client_secret,
    ) {
        headers.insert("CF-Access-Client-Id", id.parse()?);
        headers.insert("CF-Access-Client-Secret", secret.parse()?);
    }
    Ok(headers)
}

fn device_name_default() -> String {
    format!(
        "{}-{}",
        std::env::consts::OS,
        std::env::var("COMPUTERNAME")
            .or_else(|_| std::env::var("HOSTNAME"))
            .unwrap_or_else(|_| "local-agent".into())
    )
}

fn assert_agent_privilege_allowed(allow_admin: bool) -> Result<()> {
    if allow_admin || !cfg!(windows) {
        return Ok(());
    }
    let status = std::process::Command::new("net")
        .arg("session")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
    if status.map(|status| status.success()).unwrap_or(false) {
        return Err(anyhow!(
            "Refusing to run local agent as Administrator. Restart without elevation or set CODEXBRIDGE_ALLOW_ADMINISTRATOR_AGENT=1."
        ));
    }
    Ok(())
}
