use std::{fs, path::Path};

use anyhow::Result;
use globset::{Glob, GlobSetBuilder};
use walkdir::WalkDir;

use crate::{models::DirectoryEntry, paths::to_posix_relative};

const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "dist",
    "build",
    ".next",
    ".cache",
    ".codexbridge",
    "target",
];
const TEXT_EXTENSIONS: &[&str] = &[
    "c", "cc", "cpp", "cs", "css", "go", "h", "html", "java", "js", "json", "jsx", "md", "mjs",
    "py", "rs", "sh", "ts", "tsx", "txt", "xml", "yaml", "yml",
];

pub fn read_text_file(path: &Path, offset: usize, limit: usize) -> Result<String> {
    let content = fs::read_to_string(path)?;
    Ok(content
        .lines()
        .skip(offset)
        .take(limit.min(2000))
        .collect::<Vec<_>>()
        .join("\n"))
}

pub fn list_directory(path: &Path) -> Result<Vec<DirectoryEntry>> {
    let mut entries = Vec::new();
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let meta = entry.metadata().ok();
        entries.push(DirectoryEntry {
            name: entry.file_name().to_string_lossy().to_string(),
            r#type: meta
                .as_ref()
                .map(|m| {
                    if m.is_dir() {
                        "directory"
                    } else if m.is_file() {
                        "file"
                    } else {
                        "other"
                    }
                })
                .unwrap_or("other")
                .to_string(),
            size: meta.filter(|m| m.is_file()).map(|m| m.len()),
        });
    }
    entries.sort_by_key(|entry| format!("{}:{}", entry.r#type, entry.name.to_ascii_lowercase()));
    Ok(entries)
}

pub fn find_files(
    root: &Path,
    pattern: &str,
    max_results: usize,
    exclude: impl Fn(&Path) -> bool,
) -> Result<Vec<String>> {
    let matcher = glob_matcher(pattern)?;
    let mut out = Vec::new();
    for entry in walk(root) {
        let entry = entry?;
        if !entry.file_type().is_file() || exclude(entry.path()) {
            continue;
        }
        let rel = to_posix_relative(entry.path(), root);
        if matcher.is_match(&rel) {
            out.push(rel);
            if out.len() >= max_results {
                break;
            }
        }
    }
    Ok(out)
}

pub fn grep_files(
    root: &Path,
    query: &str,
    path: Option<&Path>,
    include: Option<&str>,
    max_results: usize,
    exclude: impl Fn(&Path) -> bool,
    redact: impl Fn(&Path, &str) -> String,
) -> Result<Vec<String>> {
    let scope = path.unwrap_or(root);
    let include = include.map(glob_matcher).transpose()?;
    let needle = query.to_ascii_lowercase();
    let mut out = Vec::new();
    for entry in walk(scope) {
        let entry = entry?;
        if !entry.file_type().is_file() || exclude(entry.path()) || !looks_text(entry.path()) {
            continue;
        }
        let rel = to_posix_relative(entry.path(), root);
        if include
            .as_ref()
            .is_some_and(|matcher| !matcher.is_match(&rel))
        {
            continue;
        }
        let Ok(content) = fs::read_to_string(entry.path()) else {
            continue;
        };
        for (index, line) in content.lines().enumerate() {
            if line.to_ascii_lowercase().contains(&needle) {
                out.push(format!("{}:{}: {}", rel, index + 1, redact(entry.path(), line)));
                if out.len() >= max_results {
                    return Ok(out);
                }
            }
        }
    }
    Ok(out)
}

fn walk(root: &Path) -> impl Iterator<Item = walkdir::Result<walkdir::DirEntry>> {
    WalkDir::new(root).into_iter().filter_entry(|entry| {
        !entry.file_type().is_dir()
            || !entry
                .file_name()
                .to_str()
                .is_some_and(|name| SKIP_DIRS.iter().any(|skip| skip.eq_ignore_ascii_case(name)))
    })
}

fn glob_matcher(pattern: &str) -> Result<globset::GlobSet> {
    let mut builder = GlobSetBuilder::new();
    builder.add(Glob::new(&pattern.replace('\\', "/"))?);
    Ok(builder.build()?)
}

fn looks_text(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| {
            TEXT_EXTENSIONS
                .iter()
                .any(|candidate| candidate.eq_ignore_ascii_case(ext))
        })
        .unwrap_or(true)
}
