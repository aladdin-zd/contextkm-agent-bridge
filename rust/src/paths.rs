use std::{
    env, fs,
    path::{Component, Path, PathBuf},
};

use anyhow::{Result, anyhow};

pub fn normalize_path(path: impl AsRef<Path>) -> String {
    let expanded = expand_home(path.as_ref());
    let absolute = if expanded.is_absolute() {
        expanded
    } else {
        env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(expanded)
    };
    absolute.to_string_lossy().replace('/', "\\")
}

pub fn split_path_list(value: &str) -> Vec<String> {
    value
        .split([',', ';'])
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(|item| normalize_path(PathBuf::from(item)))
        .collect()
}

pub fn assert_allowed_path(path: impl AsRef<Path>, roots: &[String]) -> Result<PathBuf> {
    let candidate = absolute_path(path.as_ref());
    let real_candidate = real_path(&candidate);
    if roots.iter().any(|root| {
        let root = absolute_path(Path::new(root));
        is_path_inside_root(&candidate, &root) && is_path_inside_root(&real_candidate, real_path(&root))
    }) {
        Ok(candidate)
    } else {
        Err(anyhow!(
            "Path is outside allowed roots: {}",
            candidate.display()
        ))
    }
}

pub fn resolve_workspace_path(root: impl AsRef<Path>, input: &str) -> Result<PathBuf> {
    let root = absolute_path(root.as_ref());
    let candidate = if Path::new(input).is_absolute() {
        absolute_path(Path::new(input))
    } else {
        absolute_path(&root.join(input))
    };
    if !is_path_inside_root(&candidate, &root) {
        return Err(anyhow!("Path is outside workspace: {input}"));
    }
    // A symlink or junction inside the workspace must not lead outside it.
    if !is_path_inside_root(real_path(&candidate), real_path(&root)) {
        return Err(anyhow!("Path leaves the workspace through a link: {input}"));
    }
    Ok(candidate)
}

/// Resolves symlinks/junctions of the longest existing ancestor and keeps the
/// not-yet-existing tail, so new files are checked against their real parent.
pub fn real_path(path: impl AsRef<Path>) -> PathBuf {
    let path = absolute_path(path.as_ref());
    let mut existing = path.clone();
    let mut tail = Vec::new();
    loop {
        if let Ok(resolved) = fs::canonicalize(&existing) {
            let mut out = strip_verbatim_prefix(resolved);
            for part in tail.iter().rev() {
                out.push(part);
            }
            return out;
        }
        match (existing.file_name().map(|name| name.to_os_string()), existing.parent()) {
            (Some(name), Some(parent)) => {
                tail.push(name);
                existing = parent.to_path_buf();
            }
            _ => return path,
        }
    }
}

fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path
    }
}

pub fn is_path_inside_root(path: impl AsRef<Path>, root: impl AsRef<Path>) -> bool {
    let path = comparable(&normalize_components(path.as_ref()));
    let root = comparable(&normalize_components(root.as_ref()));
    path == root || path.starts_with(&root)
}

/// Windows paths are case-insensitive; compare them lowercased there.
fn comparable(path: &Path) -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(path.to_string_lossy().to_lowercase())
    } else {
        path.to_path_buf()
    }
}

pub fn to_posix_relative(path: impl AsRef<Path>, root: impl AsRef<Path>) -> String {
    path.as_ref()
        .strip_prefix(root.as_ref())
        .unwrap_or(path.as_ref())
        .to_string_lossy()
        .replace('\\', "/")
}

pub fn safe_path_segment(value: &str) -> String {
    let trimmed = value.trim().trim_matches('.');
    let mut out = String::new();
    for ch in trimmed.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch);
        } else {
            out.push('-');
        }
    }
    if out.is_empty() {
        "workspace".into()
    } else {
        out
    }
}

fn absolute_path(path: &Path) -> PathBuf {
    let expanded = expand_home(path);
    if expanded.is_absolute() {
        normalize_components(&expanded)
    } else {
        normalize_components(
            &env::current_dir()
                .unwrap_or_else(|_| PathBuf::from("."))
                .join(expanded),
        )
    }
}

fn expand_home(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if text == "~" || text.starts_with("~/") || text.starts_with("~\\") {
        if let Some(home) = directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf()) {
            return home.join(text.trim_start_matches('~').trim_start_matches(['/', '\\']));
        }
    }
    path.to_path_buf()
}

fn normalize_components(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            _ => out.push(component.as_os_str()),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_inside_root_allows_children() {
        assert!(is_path_inside_root(r"C:\dev\repo\src", r"C:\dev\repo"));
        assert!(!is_path_inside_root(r"C:\dev\repo2", r"C:\dev\repo"));
    }

    #[cfg(windows)]
    #[test]
    fn path_inside_root_ignores_case_on_windows() {
        assert!(is_path_inside_root(r"c:\DEV\Repo\src", r"C:\dev\repo"));
    }

    #[test]
    fn real_path_keeps_missing_tail() {
        let dir = tempfile::tempdir().unwrap();
        let real = real_path(dir.path().join("new").join("file.txt"));
        assert!(real.ends_with(Path::new("new").join("file.txt")));
        assert!(!real.to_string_lossy().starts_with(r"\\?\"));
    }

    #[cfg(windows)]
    #[test]
    fn junction_escaping_workspace_is_rejected() {
        let workspace = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("secret.txt"), "x").unwrap();
        let link = workspace.path().join("escape");
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(outside.path())
            .output()
            .unwrap();
        assert!(output.status.success(), "mklink failed");
        assert!(resolve_workspace_path(workspace.path(), "escape/secret.txt").is_err());
        assert!(resolve_workspace_path(workspace.path(), "inside.txt").is_ok());
    }
}
