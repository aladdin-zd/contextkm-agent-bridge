use std::{fs, path::Path};

use anyhow::{Context, Result, anyhow};
use base64::Engine;
use chrono::Utc;
use rand::RngCore;
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde_json::json;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    models::{BridgeDeviceRecord, FolderPermissionRecord, PermissionFlags, TaskRecord, WorkspaceRecord},
    paths::is_path_inside_root,
};

pub struct Store {
    db: Connection,
}

impl Store {
    pub fn open(state_dir: &str) -> Result<Self> {
        fs::create_dir_all(state_dir).with_context(|| format!("create state dir {state_dir}"))?;
        let db = Connection::open(Path::new(state_dir).join("codexbridge.sqlite"))?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        let store = Self { db };
        store.migrate(Path::new(state_dir))?;
        Ok(store)
    }

    pub fn create_workspace(&self, root: &str) -> Result<WorkspaceRecord> {
        let existing = self
            .db
            .query_row(
                "select * from workspaces where root = ? and user_id is null and device_id is null order by last_used_at desc limit 1",
                params![root],
                row_workspace,
            )
            .optional()?;
        if let Some(workspace) = existing {
            self.touch_workspace(&workspace.id)?;
            return Ok(workspace);
        }
        let now = now();
        let workspace = WorkspaceRecord {
            id: format!("ws_{}", Uuid::new_v4()),
            root: root.to_string(),
            user_id: None,
            device_id: None,
            created_at: now.clone(),
            last_used_at: now.clone(),
        };
        self.db.execute(
            "insert into workspaces (id, root, user_id, device_id, created_at, last_used_at) values (?, ?, null, null, ?, ?)",
            params![workspace.id, workspace.root, workspace.created_at, workspace.last_used_at],
        )?;
        Ok(workspace)
    }

    pub fn get_workspace(&self, id: &str) -> Result<WorkspaceRecord> {
        let workspace = self
            .db
            .query_row(
                "select * from workspaces where id = ?",
                params![id],
                row_workspace,
            )
            .optional()?
            .ok_or_else(|| anyhow!("Unknown workspaceId: {id}"))?;
        self.touch_workspace(id)?;
        Ok(workspace)
    }

    pub fn list_workspaces(&self) -> Result<Vec<WorkspaceRecord>> {
        let mut stmt = self
            .db
            .prepare("select * from workspaces order by last_used_at desc")?;
        Ok(stmt
            .query_map([], row_workspace)?
            .collect::<rusqlite::Result<Vec<_>>>()?)
    }

    pub fn touch_workspace(&self, id: &str) -> Result<()> {
        self.db.execute(
            "update workspaces set last_used_at = ? where id = ?",
            params![now(), id],
        )?;
        Ok(())
    }

    /// Saves a folder rule. The nearest rule to a path wins, so a rule on a
    /// subfolder overrides its parent; an all-false rule blocks that subtree.
    pub fn upsert_folder_permission(
        &self,
        path: &str,
        label: Option<&str>,
        flags: PermissionFlags,
    ) -> Result<FolderPermissionRecord> {
        let flags = flags.normalized();
        let now = now();
        let id = format!("perm_{}", Uuid::new_v4());
        self.db.execute(
            r#"
            insert into folder_permissions (id, path, label, can_view, can_create, can_edit, can_delete, can_shell, created_at, updated_at)
            values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            on conflict(path) do update set
              label = excluded.label,
              can_view = excluded.can_view,
              can_create = excluded.can_create,
              can_edit = excluded.can_edit,
              can_delete = excluded.can_delete,
              can_shell = excluded.can_shell,
              updated_at = excluded.updated_at
            "#,
            params![
                id,
                path,
                label,
                flags.view as i64,
                flags.create as i64,
                flags.edit as i64,
                flags.delete as i64,
                flags.shell as i64,
                now,
                now
            ],
        )?;
        let saved = self
            .find_folder_permission_for_exact_path(path)?
            .ok_or_else(|| anyhow!("Folder permission disappeared after save: {path}"))?;
        self.add_audit_event(
            "folder_permission_saved",
            json!({
                "id": saved.id,
                "path": saved.path,
                "view": saved.can_view,
                "create": saved.can_create,
                "edit": saved.can_edit,
                "delete": saved.can_delete,
                "shell": saved.can_shell,
            }),
        )?;
        Ok(saved)
    }

    pub fn get_folder_permission(&self, id: &str) -> Result<Option<FolderPermissionRecord>> {
        Ok(self
            .db
            .query_row("select * from folder_permissions where id = ?", params![id], row_permission)
            .optional()?)
    }

    pub fn list_folder_permissions(&self) -> Result<Vec<FolderPermissionRecord>> {
        let mut stmt = self
            .db
            .prepare("select * from folder_permissions order by path collate nocase")?;
        Ok(stmt
            .query_map([], row_permission)?
            .collect::<rusqlite::Result<Vec<_>>>()?)
    }

    pub fn delete_folder_permission(&self, id: &str) -> Result<bool> {
        Ok(self
            .db
            .execute("delete from folder_permissions where id = ?", params![id])?
            > 0)
    }

    pub fn find_folder_permission_for_path(
        &self,
        path: &Path,
    ) -> Result<Option<FolderPermissionRecord>> {
        let mut stmt = self
            .db
            .prepare("select * from folder_permissions order by length(path) desc")?;
        let rows = stmt
            .query_map([], row_permission)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows
            .into_iter()
            .find(|permission| is_path_inside_root(path, Path::new(&permission.path))))
    }

    fn find_folder_permission_for_exact_path(
        &self,
        path: &str,
    ) -> Result<Option<FolderPermissionRecord>> {
        Ok(self
            .db
            .query_row(
                "select * from folder_permissions where path = ?",
                params![path],
                row_permission,
            )
            .optional()?)
    }

    pub fn create_task(&self, mut task: TaskRecord) -> Result<TaskRecord> {
        let now = now();
        task.created_at = now.clone();
        task.updated_at = now;
        self.db.execute(
            r#"
            insert into tasks (
              id, workspace_id, prompt, state, source_root, worktree_path, base_ref, base_sha,
              user_id, device_id, dirty_source, runner_kind, runner_pid, runner_command, log_path, error,
              created_at, updated_at, completed_at, parent_task_id
            ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            "#,
            params![
                task.id,
                task.workspace_id,
                task.prompt,
                task.state,
                task.source_root,
                task.worktree_path,
                task.base_ref,
                task.base_sha,
                task.user_id,
                task.device_id,
                task.dirty_source as i64,
                task.runner_kind,
                task.runner_pid,
                task.runner_command,
                task.log_path,
                task.error,
                task.created_at,
                task.updated_at,
                task.completed_at,
                task.parent_task_id,
            ],
        )?;
        self.add_task_event(&task.id, "task_created", json!({ "state": task.state }))?;
        Ok(task)
    }

    pub fn get_task(&self, id: &str) -> Result<TaskRecord> {
        self.db
            .query_row("select * from tasks where id = ?", params![id], row_task)
            .optional()?
            .ok_or_else(|| anyhow!("Unknown task: {id}"))
    }

    pub fn list_tasks(&self, workspace_id: Option<&str>) -> Result<Vec<TaskRecord>> {
        if let Some(workspace_id) = workspace_id {
            let mut stmt = self
                .db
                .prepare("select * from tasks where workspace_id = ? order by created_at desc")?;
            Ok(stmt
                .query_map(params![workspace_id], row_task)?
                .collect::<rusqlite::Result<Vec<_>>>()?)
        } else {
            let mut stmt = self
                .db
                .prepare("select * from tasks order by created_at desc limit 100")?;
            Ok(stmt
                .query_map([], row_task)?
                .collect::<rusqlite::Result<Vec<_>>>()?)
        }
    }

    pub fn update_task_state(
        &self,
        id: &str,
        state: &str,
        error: Option<&str>,
    ) -> Result<TaskRecord> {
        let completed =
            matches!(state, "needs_review" | "approved" | "failed" | "cancelled").then(now);
        self.db.execute(
            "update tasks set state = ?, error = ?, updated_at = ?, completed_at = coalesce(?, completed_at) where id = ?",
            params![state, error, now(), completed, id],
        )?;
        self.add_task_event(
            id,
            "task_updated",
            json!({ "state": state, "error": error }),
        )?;
        self.get_task(id)
    }

    pub fn update_task_runner(
        &self,
        id: &str,
        state: &str,
        pid: Option<i64>,
        command: &str,
    ) -> Result<TaskRecord> {
        self.db.execute(
            "update tasks set state = ?, runner_pid = ?, runner_command = ?, updated_at = ? where id = ?",
            params![state, pid, command, now(), id],
        )?;
        self.get_task(id)
    }

    pub fn set_security_flag(&self, key: &str, value: &str) -> Result<()> {
        self.db.execute(
            "insert into security_flags (key, value, updated_at) values (?, ?, ?) on conflict(key) do update set value = excluded.value, updated_at = excluded.updated_at",
            params![key, value, now()],
        )?;
        Ok(())
    }

    pub fn get_security_flag(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .db
            .query_row(
                "select value from security_flags where key = ?",
                params![key],
                |row| row.get(0),
            )
            .optional()?)
    }

    pub fn list_devices(&self) -> Result<Vec<BridgeDeviceRecord>> {
        let mut stmt = self
            .db
            .prepare("select * from bridge_devices order by updated_at desc")?;
        Ok(stmt
            .query_map([], row_device)?
            .collect::<rusqlite::Result<Vec<_>>>()?)
    }

    pub fn update_device_status(
        &self,
        device_id: &str,
        status: &str,
    ) -> Result<BridgeDeviceRecord> {
        if !matches!(status, "active" | "paused" | "revoked") {
            return Err(anyhow!("Unsupported device status: {status}"));
        }
        self.db.execute(
            "update bridge_devices set status = ?, updated_at = ? where id = ?",
            params![status, now(), device_id],
        )?;
        let device = self.get_device(device_id)?;
        self.add_device_audit_event(&device, &format!("device_{status}"), json!({}))?;
        Ok(device)
    }

    pub fn rotate_device_token(&self, device_id: &str) -> Result<(BridgeDeviceRecord, String)> {
        let token = random_token(32);
        let hash = hash_token(&token);
        self.db.execute(
            "update bridge_devices set token_hash = ?, updated_at = ? where id = ?",
            params![hash, now(), device_id],
        )?;
        let device = self.get_device(device_id)?;
        self.add_device_audit_event(&device, "device_token_rotated", json!({}))?;
        Ok((device, token))
    }

    fn get_device(&self, device_id: &str) -> Result<BridgeDeviceRecord> {
        self.db
            .query_row(
                "select * from bridge_devices where id = ?",
                params![device_id],
                row_device,
            )
            .optional()?
            .ok_or_else(|| anyhow!("Unknown device: {device_id}"))
    }

    pub fn add_audit_event(&self, event: &str, payload: serde_json::Value) -> Result<()> {
        self.db.execute(
            "insert into bridge_audit_events (id, user_id, device_id, event, payload_json, created_at) values (?, null, null, ?, ?, ?)",
            params![format!("audit_{}", Uuid::new_v4()), event, payload.to_string(), now()],
        )?;
        Ok(())
    }

    fn add_device_audit_event(
        &self,
        device: &BridgeDeviceRecord,
        event: &str,
        payload: serde_json::Value,
    ) -> Result<()> {
        self.db.execute(
            "insert into bridge_audit_events (id, user_id, device_id, event, payload_json, created_at) values (?, ?, ?, ?, ?, ?)",
            params![format!("audit_{}", Uuid::new_v4()), device.user_id, device.id, event, payload.to_string(), now()],
        )?;
        Ok(())
    }

    pub fn add_task_event(
        &self,
        task_id: &str,
        event: &str,
        payload: serde_json::Value,
    ) -> Result<()> {
        self.db.execute(
            "insert into task_events (id, task_id, event, payload_json, created_at) values (?, ?, ?, ?, ?)",
            params![format!("event_{}", Uuid::new_v4()), task_id, event, payload.to_string(), now()],
        )?;
        Ok(())
    }

    fn migrate(&self, state_dir: &Path) -> Result<()> {
        self.db.execute_batch(
            r#"
            create table if not exists workspaces (
              id text primary key,
              root text not null,
              user_id text,
              device_id text,
              created_at text not null,
              last_used_at text not null
            );
            create index if not exists workspaces_root_idx on workspaces(root, last_used_at desc);

            create table if not exists tasks (
              id text primary key,
              workspace_id text not null references workspaces(id) on delete cascade,
              prompt text not null,
              state text not null,
              source_root text not null,
              worktree_path text not null,
              base_ref text not null,
              base_sha text not null,
              user_id text,
              device_id text,
              dirty_source integer not null,
              runner_kind text not null,
              runner_pid integer,
              runner_command text not null,
              log_path text not null,
              error text,
              created_at text not null,
              updated_at text not null,
              completed_at text,
              parent_task_id text
            );
            create index if not exists tasks_workspace_idx on tasks(workspace_id, created_at desc);
            create index if not exists tasks_state_idx on tasks(state, updated_at desc);

            create table if not exists task_events (
              id text primary key,
              task_id text not null references tasks(id) on delete cascade,
              event text not null,
              payload_json text not null,
              created_at text not null
            );

            create table if not exists folder_permissions (
              id text primary key,
              path text not null unique,
              label text,
              can_view integer not null,
              can_edit integer not null,
              can_delete integer not null,
              created_at text not null,
              updated_at text not null
            );
            create index if not exists folder_permissions_path_idx on folder_permissions(path);

            create table if not exists bridge_devices (
              id text primary key,
              user_id text not null,
              name text,
              token_hash text not null unique,
              status text not null,
              created_at text not null,
              updated_at text not null,
              paired_at text,
              last_seen_at text
            );
            create index if not exists bridge_devices_status_idx on bridge_devices(status, updated_at desc);

            create table if not exists bridge_audit_events (
              id text primary key,
              user_id text,
              device_id text,
              event text not null,
              payload_json text not null,
              created_at text not null
            );

            create table if not exists security_flags (
              key text primary key,
              value text not null,
              updated_at text not null
            );
            "#,
        )?;
        let add_shell = !self.column_exists("folder_permissions", "can_shell")?;
        let add_create = !self.column_exists("folder_permissions", "can_create")?;
        if add_shell || add_create {
            // One backup before any schema change in this open.
            let label = [(add_shell, "add-can-shell"), (add_create, "add-can-create")]
                .iter()
                .filter(|(needed, _)| *needed)
                .map(|(_, name)| *name)
                .collect::<Vec<_>>()
                .join("-");
            self.backup_before_migration(state_dir, &label)?;
        }
        if add_shell {
            // Existing rules get can_shell = 0: shell must be granted again explicitly.
            self.db.execute_batch(
                "alter table folder_permissions add column can_shell integer not null default 0;",
            )?;
            self.add_audit_event("schema_migrated", json!({ "change": "folder_permissions.can_shell" }))?;
        }
        if add_create {
            // Edit already allowed creating files, so existing edit rules keep that ability.
            self.db.execute_batch(
                "alter table folder_permissions add column can_create integer not null default 0;
                 update folder_permissions set can_create = can_edit;",
            )?;
            self.add_audit_event("schema_migrated", json!({ "change": "folder_permissions.can_create" }))?;
        }
        Ok(())
    }

    fn column_exists(&self, table: &str, column: &str) -> Result<bool> {
        let mut stmt = self.db.prepare(&format!("pragma table_info({table})"))?;
        let names = stmt
            .query_map([], |row| row.get::<_, String>("name"))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(names.iter().any(|name| name == column))
    }

    /// Consistent copy of the database before a schema change. Skipped for an
    /// empty database (fresh install).
    fn backup_before_migration(&self, state_dir: &Path, label: &str) -> Result<()> {
        let rows: i64 = self
            .db
            .query_row("select count(*) from folder_permissions", [], |row| row.get(0))?;
        let tasks: i64 = self.db.query_row("select count(*) from tasks", [], |row| row.get(0))?;
        let devices: i64 = self
            .db
            .query_row("select count(*) from bridge_devices", [], |row| row.get(0))?;
        if rows + tasks + devices == 0 {
            return Ok(());
        }
        let backup = state_dir.join(format!(
            "codexbridge.sqlite.bak-{}-{}",
            Utc::now().format("%Y%m%d-%H%M%S"),
            label
        ));
        self.db
            .execute("vacuum into ?", params![backup.to_string_lossy()])
            .with_context(|| format!("back up database to {}", backup.display()))?;
        Ok(())
    }
}

fn row_workspace(row: &Row<'_>) -> rusqlite::Result<WorkspaceRecord> {
    Ok(WorkspaceRecord {
        id: row.get("id")?,
        root: row.get("root")?,
        user_id: row.get("user_id")?,
        device_id: row.get("device_id")?,
        created_at: row.get("created_at")?,
        last_used_at: row.get("last_used_at")?,
    })
}

fn row_permission(row: &Row<'_>) -> rusqlite::Result<FolderPermissionRecord> {
    Ok(FolderPermissionRecord {
        id: row.get("id")?,
        path: row.get("path")?,
        label: row.get("label")?,
        can_view: row.get::<_, i64>("can_view")? != 0,
        can_create: row.get::<_, i64>("can_create")? != 0,
        can_edit: row.get::<_, i64>("can_edit")? != 0,
        can_delete: row.get::<_, i64>("can_delete")? != 0,
        can_shell: row.get::<_, i64>("can_shell")? != 0,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

fn row_task(row: &Row<'_>) -> rusqlite::Result<TaskRecord> {
    Ok(TaskRecord {
        id: row.get("id")?,
        workspace_id: row.get("workspace_id")?,
        user_id: row.get("user_id")?,
        device_id: row.get("device_id")?,
        prompt: row.get("prompt")?,
        state: row.get("state")?,
        source_root: row.get("source_root")?,
        worktree_path: row.get("worktree_path")?,
        base_ref: row.get("base_ref")?,
        base_sha: row.get("base_sha")?,
        dirty_source: row.get::<_, i64>("dirty_source")? != 0,
        runner_kind: row.get("runner_kind")?,
        runner_pid: row.get("runner_pid")?,
        runner_command: row.get("runner_command")?,
        log_path: row.get("log_path")?,
        error: row.get("error")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        completed_at: row.get("completed_at")?,
        parent_task_id: row.get("parent_task_id")?,
    })
}

fn row_device(row: &Row<'_>) -> rusqlite::Result<BridgeDeviceRecord> {
    Ok(BridgeDeviceRecord {
        id: row.get("id")?,
        user_id: row.get("user_id")?,
        name: row.get("name")?,
        status: row.get("status")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        paired_at: row.get("paired_at")?,
        last_seen_at: row.get("last_seen_at")?,
    })
}

fn now() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn random_token(bytes: usize) -> String {
    let mut buf = vec![0_u8; bytes];
    rand::rng().fill_bytes(&mut buf);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(buf)
}

fn hash_token(token: &str) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(token.as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_status_and_rotation_match_dashboard_semantics() {
        let temp = tempfile::tempdir().expect("tempdir");
        let store = Store::open(temp.path().to_str().unwrap()).expect("store");
        store.db.execute(
            "insert into bridge_devices (id, user_id, name, token_hash, status, created_at, updated_at, paired_at, last_seen_at) values (?, ?, ?, ?, ?, ?, ?, null, null)",
            params!["dev_test", "user_test", "test device", "old_hash", "active", now(), now()],
        ).expect("insert device");

        let paused = store
            .update_device_status("dev_test", "paused")
            .expect("pause");
        assert_eq!(paused.status, "paused");

        let revoked = store
            .update_device_status("dev_test", "revoked")
            .expect("revoke");
        assert_eq!(revoked.status, "revoked");

        let (rotated, token) = store.rotate_device_token("dev_test").expect("rotate");
        assert_eq!(rotated.id, "dev_test");
        assert!(token.len() > 20);
    }

    #[test]
    fn old_schema_is_backed_up_and_gets_can_shell_off() {
        let temp = tempfile::tempdir().expect("tempdir");
        {
            let db = Connection::open(temp.path().join("codexbridge.sqlite")).unwrap();
            db.execute_batch(
                "create table folder_permissions (id text primary key, path text not null unique, label text,
                   can_view integer not null, can_edit integer not null, can_delete integer not null,
                   created_at text not null, updated_at text not null);
                 insert into folder_permissions values ('perm_old', 'C:\\repo', null, 1, 1, 0, 'x', 'x');",
            )
            .unwrap();
        }
        let store = Store::open(temp.path().to_str().unwrap()).expect("store");
        let rule = store.get_folder_permission("perm_old").unwrap().expect("rule kept");
        assert!(rule.can_edit);
        assert!(rule.can_create, "edit rules keep the ability to create files");
        assert!(!rule.can_shell, "existing rules must not gain shell");
        let backups = fs::read_dir(temp.path())
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().contains(".bak-"))
            .count();
        assert_eq!(backups, 1);
        drop(store);
        // Re-opening must not migrate or back up again.
        Store::open(temp.path().to_str().unwrap()).expect("reopen");
        let again = fs::read_dir(temp.path())
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().contains(".bak-"))
            .count();
        assert_eq!(again, 1);
    }

    #[test]
    fn nearest_rule_wins_and_block_rule_hides_subfolder() {
        let temp = tempfile::tempdir().expect("tempdir");
        let store = Store::open(temp.path().to_str().unwrap()).expect("store");
        store
            .upsert_folder_permission(r"C:\dev\repo", None, PermissionFlags { view: true, ..Default::default() })
            .unwrap();
        store
            .upsert_folder_permission(r"C:\dev\repo\private", None, PermissionFlags::default())
            .unwrap();
        store
            .upsert_folder_permission(
                r"C:\dev\repo\sandbox",
                None,
                PermissionFlags { shell: true, ..Default::default() },
            )
            .unwrap();
        let parent = store.find_folder_permission_for_path(Path::new(r"C:\dev\repo\src\a.rs")).unwrap().unwrap();
        assert!(parent.can_view && !parent.can_edit);
        let blocked = store
            .find_folder_permission_for_path(Path::new(r"C:\dev\repo\private\notes.txt"))
            .unwrap()
            .unwrap();
        assert!(!blocked.can_view);
        let sandbox = store.find_folder_permission_for_path(Path::new(r"C:\dev\repo\sandbox")).unwrap().unwrap();
        assert!(sandbox.can_shell && sandbox.can_edit && sandbox.can_view, "shell implies edit and view");
    }
}
