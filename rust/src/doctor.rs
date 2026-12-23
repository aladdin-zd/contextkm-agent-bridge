use std::path::Path;

use crate::{config::AppConfig, store::Store};

#[derive(Debug, Clone)]
pub struct Check {
    pub ok: bool,
    pub name: &'static str,
    pub detail: String,
}

pub fn run(config: &AppConfig) -> Vec<Check> {
    let mut checks = Vec::new();
    checks.push(Check {
        ok: true,
        name: "config",
        detail: format!("loaded from {}", config.config_dir),
    });
    checks.push(Check {
        ok: Store::open(&config.state_dir).is_ok(),
        name: "state",
        detail: config.state_dir.clone(),
    });
    checks.push(Check {
        ok: which::which("git").is_ok(),
        name: "git",
        detail: which::which("git")
            .map(|p| p.display().to_string())
            .unwrap_or_else(|_| "not found".into()),
    });
    checks.push(Check {
        ok: Path::new(&config.codex_command).exists()
            || which::which(&config.codex_command).is_ok()
            || config.runner == "mock",
        name: "codex",
        detail: if config.runner == "mock" {
            "mock runner".into()
        } else {
            config.codex_command.clone()
        },
    });
    checks.push(Check {
        ok: !config.allowed_roots.is_empty()
            && config
                .allowed_roots
                .iter()
                .all(|root| Path::new(root).exists()),
        name: "allowed roots",
        detail: config.allowed_roots.join(", "),
    });
    checks.push(Check {
        ok: true,
        name: "OpenAI API key",
        detail: if config.openai_api_key.is_some() {
            "configured locally".into()
        } else {
            "not configured; okay if Codex is already signed in".into()
        },
    });
    checks.push(Check {
        ok: true,
        name: "direct tools",
        detail: format!(
            "directFileTools={}, shellTool={}",
            config.direct_file_tools_enabled, config.shell_tool_enabled
        ),
    });
    checks
}
