use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRecord {
    pub id: String,
    pub root: String,
    pub user_id: Option<String>,
    pub device_id: Option<String>,
    pub created_at: String,
    pub last_used_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderPermissionRecord {
    pub id: String,
    pub path: String,
    pub label: Option<String>,
    pub can_view: bool,
    /// Create new .md/.txt files only; existing files are never changed.
    pub can_create: bool,
    pub can_edit: bool,
    pub can_delete: bool,
    /// Run shell commands with cwd in this folder. A shell runs with the user's full rights.
    pub can_shell: bool,
    pub created_at: String,
    pub updated_at: String,
}

/// Requested access for a folder rule. All false = blocked (the folder and its
/// subfolders are hidden even when a parent folder is exposed).
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionFlags {
    #[serde(default)]
    pub view: bool,
    #[serde(default)]
    pub create: bool,
    #[serde(default)]
    pub edit: bool,
    #[serde(default)]
    pub delete: bool,
    #[serde(default)]
    pub shell: bool,
}

impl PermissionFlags {
    /// delete and shell imply edit; edit implies create; create implies view.
    pub fn normalized(self) -> Self {
        let edit = self.edit || self.delete || self.shell;
        let create = self.create || edit;
        Self { view: self.view || create, create, edit, delete: self.delete, shell: self.shell }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRecord {
    pub id: String,
    pub workspace_id: String,
    pub user_id: Option<String>,
    pub device_id: Option<String>,
    pub prompt: String,
    pub state: String,
    pub source_root: String,
    pub worktree_path: String,
    pub base_ref: String,
    pub base_sha: String,
    pub dirty_source: bool,
    pub runner_kind: String,
    pub runner_pid: Option<i64>,
    pub runner_command: String,
    pub log_path: String,
    pub error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub completed_at: Option<String>,
    pub parent_task_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeDeviceRecord {
    pub id: String,
    pub user_id: String,
    pub name: Option<String>,
    pub status: String,
    pub created_at: String,
    pub updated_at: String,
    pub paired_at: Option<String>,
    pub last_seen_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryEntry {
    pub name: String,
    pub r#type: String,
    pub size: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffFile {
    pub path: String,
    pub previous_path: Option<String>,
    pub r#type: String,
    pub additions: u64,
    pub removals: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DiffSummary {
    pub files: u64,
    pub additions: u64,
    pub removals: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDiff {
    pub summary: DiffSummary,
    pub files: Vec<DiffFile>,
    pub patch: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentsFile {
    pub path: String,
    pub content: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenWorkspaceResult {
    pub workspace_id: String,
    pub root: String,
    pub permission: FolderPermissionRecord,
    pub agents_files: Vec<AgentsFile>,
    pub available_agents_files: Vec<AgentsFile>,
}
