use std::path::{Path, PathBuf};

use globset::{Glob, GlobSet, GlobSetBuilder};

use crate::paths::to_posix_relative;

pub fn assert_non_secret_path(path: &Path, root: &Path, denylist: &[String]) -> anyhow::Result<()> {
    if is_secret_like_path(path, root, denylist) {
        anyhow::bail!(
            "Access denied by secret path policy: {}",
            to_posix_relative(path, root)
        );
    }
    Ok(())
}

pub fn is_secret_like_path(path: &Path, root: &Path, denylist: &[String]) -> bool {
    let rel = to_posix_relative(path, root);
    let base = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    if rel.split('/').any(|segment| {
        matches!(
            segment.to_ascii_lowercase().as_str(),
            ".ssh" | ".aws" | ".azure" | ".kube" | ".codexbridge"
        )
    }) {
        return true;
    }
    let matcher = build_matcher(denylist);
    matcher.is_match(&rel) || matcher.is_match(base)
}

pub fn redact_secrets(input: &str) -> String {
    let mut output = String::with_capacity(input.len());
    for line in input.lines() {
        output.push_str(&redact_line(line));
        output.push('\n');
    }
    if !input.ends_with('\n') {
        output.pop();
    }
    output
}

pub fn sanitize_diff_patch(patch: &str, root: &Path, denylist: &[String]) -> String {
    let mut out = Vec::new();
    let mut in_secret = false;
    for line in patch.lines() {
        if let Some(path) = diff_path(line) {
            in_secret = is_secret_like_path(&root.join(path), root, denylist);
            if in_secret {
                out.push("diff --git [REDACTED_SECRET_FILE]".to_string());
                out.push("[REDACTED_SECRET_FILE_PATCH]".to_string());
                continue;
            }
        }
        if !in_secret {
            out.push(redact_line(line));
        }
    }
    out.join("\n")
}

fn redact_line(line: &str) -> String {
    let lowered = line.to_ascii_lowercase();
    if lowered.contains("bearer ") {
        return redact_after_keyword(line, "Bearer ");
    }
    for marker in [
        "api_key",
        "api-key",
        "access_token",
        "refresh_token",
        "secret",
        "password",
    ] {
        if lowered.contains(marker) && (line.contains('=') || line.contains(':')) {
            if let Some((left, _)) = line.split_once('=') {
                return format!("{left}=[REDACTED_SECRET]");
            }
            if let Some((left, _)) = line.split_once(':') {
                return format!("{left}: [REDACTED_SECRET]");
            }
        }
    }
    if line.contains("sk-") && line.len() > 24 {
        return "[REDACTED_OPENAI_KEY]".into();
    }
    line.to_string()
}

fn redact_after_keyword(line: &str, keyword: &str) -> String {
    line.find(keyword)
        .map(|index| format!("{}{}[REDACTED_TOKEN]", &line[..index], keyword))
        .unwrap_or_else(|| line.to_string())
}

fn diff_path(line: &str) -> Option<PathBuf> {
    let rest = line.strip_prefix("diff --git a/")?;
    let (_, b) = rest.split_once(" b/")?;
    Some(PathBuf::from(b))
}

fn build_matcher(patterns: &[String]) -> GlobSet {
    let mut builder = GlobSetBuilder::new();
    for pattern in patterns {
        if let Ok(glob) = Glob::new(&pattern.replace('\\', "/")) {
            builder.add(glob);
        }
    }
    builder
        .build()
        .unwrap_or_else(|_| GlobSetBuilder::new().build().expect("empty glob set"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_paths_match_base_names() {
        assert!(is_secret_like_path(
            Path::new(r"C:\repo\.env"),
            Path::new(r"C:\repo"),
            &[".env".into()]
        ));
    }

    #[test]
    fn redacts_common_secret_lines() {
        assert!(redact_secrets("OPENAI_API_KEY=sk-test-abcdefghijklmnop").contains("REDACTED"));
    }
}
