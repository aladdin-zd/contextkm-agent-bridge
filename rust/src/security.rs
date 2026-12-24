use std::path::{Path, PathBuf};

use globset::{Glob, GlobSet, GlobSetBuilder};

use crate::{paths::to_posix_relative, redact::Redactor};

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

/// For text of unknown origin, such as logs and command output.
pub fn redact_secrets(input: &str) -> String {
    Redactor::for_text().redact(input)
}

/// For the content of a file: code keeps everything except quoted secrets.
pub fn redact_file_secrets(path: &Path, input: &str) -> String {
    Redactor::for_path(path).redact(input)
}

pub fn sanitize_diff_patch(patch: &str, root: &Path, denylist: &[String]) -> String {
    let mut out = Vec::new();
    let mut in_secret = false;
    let mut redactor = Redactor::for_text();
    for line in patch.lines() {
        if let Some(path) = diff_path(line) {
            redactor = Redactor::for_path(&path);
            in_secret = is_secret_like_path(&root.join(path), root, denylist);
            if in_secret {
                out.push("diff --git [REDACTED_SECRET_FILE]".to_string());
                out.push("[REDACTED_SECRET_FILE_PATCH]".to_string());
                continue;
            }
        }
        if !in_secret {
            out.push(redactor.redact_line(line));
        }
    }
    out.join("\n")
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

    #[test]
    fn diffs_follow_the_rule_for_each_file() {
        let patch = "diff --git a/login.js b/login.js\n+if (user.password === password) {\n+const password = \"hunter2\";\ndiff --git a/app.yml b/app.yml\n+password: hunter2";
        let out = sanitize_diff_patch(patch, Path::new(r"C:\repo"), &[]);
        assert!(out.contains("user.password === password"));
        assert!(!out.contains("hunter2"));
    }
}
