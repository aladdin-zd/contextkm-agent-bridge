import { mkdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { isPathInsideRoot } from "./paths.js";
import type {
  BridgeDeviceRecord,
  BridgeDeviceStatus,
  BridgePairingRecord,
  BridgePrincipal,
  BridgeUserRecord,
  CodexApprovedSessionRecord,
  CodexSessionRunRecord,
  CodexSessionRunState,
  FolderPermissionRecord,
  OAuthTokenKind,
  OAuthTokenRecord,
  TaskRecord,
  TaskState,
  WorkspaceRecord,
} from "./types.js";

type Sqlite = Database.Database;

export class CodexBridgeStore {
  private readonly db: Sqlite;

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true });
    this.db = new Database(join(stateDir, "codexbridge.sqlite"));
    this.db.pragma("journal_mode = WAL");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  createWorkspace(root: string, principal?: Partial<BridgePrincipal>): WorkspaceRecord {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare(
        `select * from workspaces
        where root = ? and ifnull(user_id, '') = ifnull(?, '') and ifnull(device_id, '') = ifnull(?, '')
        order by last_used_at desc limit 1`,
      )
      .get(root, principal?.userId ?? null, principal?.deviceId ?? null) as WorkspaceRow | undefined;
    if (existing) {
      this.touchWorkspace(existing.id);
      return rowToWorkspace(existing);
    }
    const record: WorkspaceRecord = {
      id: `ws_${crypto.randomUUID()}`,
      root,
      userId: principal?.userId ?? null,
      deviceId: principal?.deviceId ?? null,
      createdAt: now,
      lastUsedAt: now,
    };
    this.db
      .prepare("insert into workspaces (id, root, user_id, device_id, created_at, last_used_at) values (?, ?, ?, ?, ?, ?)")
      .run(record.id, record.root, record.userId, record.deviceId, record.createdAt, record.lastUsedAt);
    return record;
  }

  getWorkspace(id: string): WorkspaceRecord | undefined {
    const row = this.db.prepare("select * from workspaces where id = ?").get(id) as WorkspaceRow | undefined;
    if (!row) return undefined;
    this.touchWorkspace(id);
    return rowToWorkspace(row);
  }

  listWorkspaces(principal?: Partial<BridgePrincipal>): WorkspaceRecord[] {
    const rows = principal
      ? (this.db
          .prepare(
            `select * from workspaces
            where ifnull(user_id, '') = ifnull(?, '') and ifnull(device_id, '') = ifnull(?, '')
            order by last_used_at desc`,
          )
          .all(principal.userId ?? null, principal.deviceId ?? null) as WorkspaceRow[])
      : (this.db.prepare("select * from workspaces order by last_used_at desc").all() as WorkspaceRow[]);
    return rows.map(rowToWorkspace);
  }

  touchWorkspace(id: string): void {
    this.db.prepare("update workspaces set last_used_at = ? where id = ?").run(new Date().toISOString(), id);
  }

  upsertFolderPermission(input: {
    id?: string;
    path: string;
    label?: string | null;
    canView?: boolean;
    canEdit?: boolean;
    canDelete?: boolean;
  }): FolderPermissionRecord {
    const now = new Date().toISOString();
    const canDelete = Boolean(input.canDelete);
    const canEdit = Boolean(input.canEdit || canDelete);
    const canView = Boolean(input.canView || canEdit);
    if (!canView) throw new Error("At least one folder permission must be enabled");

    if (input.id && this.getFolderPermission(input.id)) {
      this.db
        .prepare(
          `update folder_permissions set
            path = ?, label = ?, can_view = ?, can_edit = ?, can_delete = ?, updated_at = ?
          where id = ?`,
        )
        .run(input.path, input.label ?? null, canView ? 1 : 0, canEdit ? 1 : 0, canDelete ? 1 : 0, now, input.id);
      const updated = this.getFolderPermission(input.id);
      if (!updated) throw new Error(`Folder permission disappeared after update: ${input.id}`);
      this.addAuditEvent({ event: "folder_permission_updated", payload: { id: updated.id, path: updated.path } });
      return updated;
    }

    const id = input.id ?? `perm_${crypto.randomUUID()}`;
    this.db
      .prepare(
        `insert into folder_permissions (
          id, path, label, can_view, can_edit, can_delete, created_at, updated_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?)
        on conflict(path) do update set
          label = excluded.label,
          can_view = excluded.can_view,
          can_edit = excluded.can_edit,
          can_delete = excluded.can_delete,
          updated_at = excluded.updated_at`,
      )
      .run(id, input.path, input.label ?? null, canView ? 1 : 0, canEdit ? 1 : 0, canDelete ? 1 : 0, now, now);
    const saved = this.findFolderPermissionForExactPath(input.path);
    if (!saved) throw new Error(`Folder permission disappeared after save: ${input.path}`);
    this.addAuditEvent({ event: "folder_permission_saved", payload: { id: saved.id, path: saved.path } });
    return saved;
  }

  getFolderPermission(id: string): FolderPermissionRecord | undefined {
    const row = this.db.prepare("select * from folder_permissions where id = ?").get(id) as
      | FolderPermissionRow
      | undefined;
    return row ? rowToFolderPermission(row) : undefined;
  }

  listFolderPermissions(): FolderPermissionRecord[] {
    const rows = this.db
      .prepare("select * from folder_permissions order by path collate nocase")
      .all() as FolderPermissionRow[];
    return rows.map(rowToFolderPermission);
  }

  deleteFolderPermission(id: string): boolean {
    const existing = this.getFolderPermission(id);
    const result = this.db.prepare("delete from folder_permissions where id = ?").run(id);
    if (existing && result.changes > 0) {
      this.addAuditEvent({ event: "folder_permission_deleted", payload: { id, path: existing.path } });
    }
    return result.changes > 0;
  }

  findFolderPermissionForPath(path: string): FolderPermissionRecord | undefined {
    const rows = this.db
      .prepare("select * from folder_permissions order by length(path) desc")
      .all() as FolderPermissionRow[];
    const row = rows.find((candidate) => isPathInsideRoot(path, candidate.path));
    return row ? rowToFolderPermission(row) : undefined;
  }

  private findFolderPermissionForExactPath(path: string): FolderPermissionRecord | undefined {
    const row = this.db.prepare("select * from folder_permissions where path = ?").get(path) as
      | FolderPermissionRow
      | undefined;
    return row ? rowToFolderPermission(row) : undefined;
  }

  createTask(input: Omit<TaskRecord, "createdAt" | "updatedAt" | "completedAt">): TaskRecord {
    const now = new Date().toISOString();
    const task: TaskRecord = {
      ...input,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    this.db
      .prepare(
        `insert into tasks (
          id, workspace_id, prompt, state, source_root, worktree_path, base_ref, base_sha,
          user_id, device_id, dirty_source, runner_kind, runner_pid, runner_command, log_path, error,
          created_at, updated_at, completed_at, parent_task_id
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        task.id,
        task.workspaceId,
        task.prompt,
        task.state,
        task.sourceRoot,
        task.worktreePath,
        task.baseRef,
        task.baseSha,
        task.userId,
        task.deviceId,
        task.dirtySource ? 1 : 0,
        task.runnerKind,
        task.runnerPid,
        task.runnerCommand,
        task.logPath,
        task.error,
        task.createdAt,
        task.updatedAt,
        task.completedAt,
        task.parentTaskId,
      );
    this.addEvent(task.id, "task_created", { state: task.state });
    return task;
  }

  getTask(id: string): TaskRecord | undefined {
    const row = this.db.prepare("select * from tasks where id = ?").get(id) as TaskRow | undefined;
    return row ? rowToTask(row) : undefined;
  }

  listTasks(workspaceId?: string, principal?: Partial<BridgePrincipal>): TaskRecord[] {
    const clauses: string[] = [];
    const params: Array<string | null> = [];
    if (workspaceId) {
      clauses.push("workspace_id = ?");
      params.push(workspaceId);
    }
    if (principal) {
      clauses.push("ifnull(user_id, '') = ifnull(?, '')");
      clauses.push("ifnull(device_id, '') = ifnull(?, '')");
      params.push(principal.userId ?? null, principal.deviceId ?? null);
    }
    const where = clauses.length ? ` where ${clauses.join(" and ")}` : "";
    const rows = this.db.prepare(`select * from tasks${where} order by created_at desc`).all(...params) as TaskRow[];
    return rows.map(rowToTask);
  }

  updateTask(id: string, updates: Partial<Pick<TaskRecord, "state" | "runnerPid" | "runnerCommand" | "error">>): TaskRecord {
    const current = this.getTask(id);
    if (!current) throw new Error(`Unknown task: ${id}`);
    const next = {
      state: updates.state ?? current.state,
      runnerPid: updates.runnerPid ?? current.runnerPid,
      runnerCommand: updates.runnerCommand ?? current.runnerCommand,
      error: updates.error === undefined ? current.error : updates.error,
      completedAt: isTerminal(updates.state) ? new Date().toISOString() : current.completedAt,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `update tasks set
          state = ?, runner_pid = ?, runner_command = ?, error = ?, completed_at = ?, updated_at = ?
        where id = ?`,
      )
      .run(next.state, next.runnerPid, next.runnerCommand, next.error, next.completedAt, next.updatedAt, id);
    this.addEvent(id, "task_updated", updates);
    const updated = this.getTask(id);
    if (!updated) throw new Error(`Task disappeared after update: ${id}`);
    return updated;
  }

  addEvent(taskId: string, event: string, payload: unknown): void {
    this.db
      .prepare("insert into task_events (id, task_id, event, payload_json, created_at) values (?, ?, ?, ?, ?)")
      .run(`evt_${crypto.randomUUID()}`, taskId, event, JSON.stringify(payload), new Date().toISOString());
  }

  listEvents(limit = 100): TaskEventRecord[] {
    const rows = this.db
      .prepare("select * from task_events order by created_at desc limit ?")
      .all(limit) as TaskEventRow[];
    return rows.map((row) => ({
      id: row.id,
      taskId: row.task_id,
      event: row.event,
      payload: parseEventPayload(row.payload_json),
      createdAt: row.created_at,
    }));
  }

  startDevicePairing(input: {
    codeHash: string;
    tokenHash: string;
    deviceName?: string | null;
    userLabel?: string | null;
    expiresAt: string;
  }): { user: BridgeUserRecord; device: BridgeDeviceRecord; pairing: BridgePairingRecord } {
    const now = new Date().toISOString();
    const userId = `usr_${crypto.randomUUID()}`;
    const deviceId = `dev_${crypto.randomUUID()}`;
    const pairingId = `pair_${crypto.randomUUID()}`;
    this.db.transaction(() => {
      this.db
        .prepare("insert into bridge_users (id, label, created_at, updated_at) values (?, ?, ?, ?)")
        .run(userId, input.userLabel ?? null, now, now);
      this.db
        .prepare(
          `insert into bridge_devices (
            id, user_id, name, token_hash, status, created_at, updated_at, paired_at, last_seen_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(deviceId, userId, input.deviceName ?? null, input.tokenHash, "pending", now, now, null, null);
      this.db
        .prepare(
          `insert into bridge_pairing_codes (
            id, code_hash, user_id, device_id, expires_at, used_at, created_at
          ) values (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(pairingId, input.codeHash, userId, deviceId, input.expiresAt, null, now);
    })();
    const user = this.getUser(userId);
    const device = this.getDevice(deviceId);
    const pairing = this.getPairingByHash(input.codeHash);
    if (!user || !device || !pairing) throw new Error("Pairing creation failed");
    this.addAuditEvent({ userId, deviceId, event: "device_pairing_started", payload: { deviceName: input.deviceName } });
    return { user, device, pairing };
  }

  startDeviceReconnectPairing(input: { deviceId: string; codeHash: string; expiresAt: string }): BridgePairingRecord {
    const device = this.getDevice(input.deviceId);
    if (!device) throw new Error(`Unknown device: ${input.deviceId}`);
    if (device.status !== "active") throw new Error(`Device must be active before reconnect pairing: ${device.status}`);
    const now = new Date().toISOString();
    const pairingId = `pair_${crypto.randomUUID()}`;
    this.db
      .prepare(
        `insert into bridge_pairing_codes (
          id, code_hash, user_id, device_id, expires_at, used_at, created_at
        ) values (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(pairingId, input.codeHash, device.userId, device.id, input.expiresAt, null, now);
    const pairing = this.getPairingByHash(input.codeHash);
    if (!pairing) throw new Error("Reconnect pairing creation failed");
    this.addAuditEvent({ userId: device.userId, deviceId: device.id, event: "device_reconnect_pairing_started", payload: {} });
    return pairing;
  }

  completeDevicePairing(codeHash: string): BridgeDeviceRecord {
    const pairing = this.getPairingByHash(codeHash);
    if (!pairing) throw new Error("Pairing code is invalid");
    if (pairing.usedAt) throw new Error("Pairing code was already used");
    if (Date.parse(pairing.expiresAt) < Date.now()) throw new Error("Pairing code is expired");
    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.db.prepare("update bridge_pairing_codes set used_at = ? where id = ?").run(now, pairing.id);
      this.db
        .prepare("update bridge_devices set status = ?, paired_at = ?, updated_at = ? where id = ?")
        .run("active", now, now, pairing.deviceId);
    })();
    const device = this.getDevice(pairing.deviceId);
    if (!device) throw new Error("Paired device disappeared");
    this.addAuditEvent({ userId: device.userId, deviceId: device.id, event: "device_pairing_completed", payload: {} });
    return device;
  }

  getUser(id: string): BridgeUserRecord | undefined {
    const row = this.db.prepare("select * from bridge_users where id = ?").get(id) as BridgeUserRow | undefined;
    return row ? rowToBridgeUser(row) : undefined;
  }

  getDevice(id: string): BridgeDeviceRecord | undefined {
    const row = this.db.prepare("select * from bridge_devices where id = ?").get(id) as BridgeDeviceRow | undefined;
    return row ? rowToBridgeDevice(row) : undefined;
  }

  getDeviceByTokenHash(tokenHash: string): BridgeDeviceRecord | undefined {
    const row = this.db.prepare("select * from bridge_devices where token_hash = ?").get(tokenHash) as
      | BridgeDeviceRow
      | undefined;
    return row ? rowToBridgeDevice(row) : undefined;
  }

  listDevices(userId?: string): BridgeDeviceRecord[] {
    const rows = userId
      ? (this.db
          .prepare("select * from bridge_devices where user_id = ? order by updated_at desc")
          .all(userId) as BridgeDeviceRow[])
      : (this.db.prepare("select * from bridge_devices order by updated_at desc").all() as BridgeDeviceRow[]);
    return rows.map(rowToBridgeDevice);
  }

  updateDeviceStatus(deviceId: string, status: BridgeDeviceStatus): BridgeDeviceRecord {
    const now = new Date().toISOString();
    this.db.prepare("update bridge_devices set status = ?, updated_at = ? where id = ?").run(status, now, deviceId);
    const device = this.getDevice(deviceId);
    if (!device) throw new Error(`Unknown device: ${deviceId}`);
    this.addAuditEvent({ userId: device.userId, deviceId: device.id, event: `device_${status}`, payload: {} });
    return device;
  }

  rotateDeviceToken(deviceId: string, tokenHash: string): BridgeDeviceRecord {
    const now = new Date().toISOString();
    this.db.prepare("update bridge_devices set token_hash = ?, updated_at = ? where id = ?").run(tokenHash, now, deviceId);
    const device = this.getDevice(deviceId);
    if (!device) throw new Error(`Unknown device: ${deviceId}`);
    this.addAuditEvent({ userId: device.userId, deviceId: device.id, event: "device_token_rotated", payload: {} });
    return device;
  }

  touchDevice(deviceId: string): void {
    const now = new Date().toISOString();
    this.db.prepare("update bridge_devices set last_seen_at = ?, updated_at = ? where id = ?").run(now, now, deviceId);
  }

  getPairingByHash(codeHash: string): BridgePairingRecord | undefined {
    const row = this.db
      .prepare("select * from bridge_pairing_codes where code_hash = ?")
      .get(codeHash) as BridgePairingRow | undefined;
    return row ? rowToBridgePairing(row) : undefined;
  }

  setSecurityFlag(key: string, value: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `insert into security_flags (key, value, updated_at) values (?, ?, ?)
        on conflict(key) do update set value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, now);
  }

  getSecurityFlag(key: string): string | undefined {
    const row = this.db.prepare("select value from security_flags where key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  }

  addAuditEvent(input: {
    userId?: string | null;
    deviceId?: string | null;
    event: string;
    payload: unknown;
  }): void {
    this.db
      .prepare(
        "insert into bridge_audit_events (id, user_id, device_id, event, payload_json, created_at) values (?, ?, ?, ?, ?, ?)",
      )
      .run(
        `audit_${crypto.randomUUID()}`,
        input.userId ?? null,
        input.deviceId ?? null,
        input.event,
        JSON.stringify(input.payload),
        new Date().toISOString(),
      );
  }

  listAuditEvents(limit = 100): BridgeAuditRecord[] {
    const rows = this.db
      .prepare("select * from bridge_audit_events order by created_at desc limit ?")
      .all(limit) as BridgeAuditRow[];
    return rows.map((row) => ({
      id: row.id,
      userId: row.user_id,
      deviceId: row.device_id,
      event: row.event,
      payload: parseEventPayload(row.payload_json),
      createdAt: row.created_at,
    }));
  }

  approveCodexSession(input: {
    sessionId: string;
    label?: string | null;
    cwd: string;
    threadName?: string | null;
  }): CodexApprovedSessionRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `insert into codex_approved_sessions (
          session_id, label, cwd, thread_name, approved_at, updated_at
        ) values (?, ?, ?, ?, ?, ?)
        on conflict(session_id) do update set
          label = excluded.label,
          cwd = excluded.cwd,
          thread_name = excluded.thread_name,
          updated_at = excluded.updated_at`,
      )
      .run(input.sessionId, input.label ?? null, input.cwd, input.threadName ?? null, now, now);
    const approved = this.getApprovedCodexSession(input.sessionId);
    if (!approved) throw new Error(`Approved session disappeared after save: ${input.sessionId}`);
    return approved;
  }

  revokeCodexSession(sessionId: string): void {
    this.db.prepare("delete from codex_approved_sessions where session_id = ?").run(sessionId);
  }

  getApprovedCodexSession(sessionId: string): CodexApprovedSessionRecord | undefined {
    const row = this.db
      .prepare("select * from codex_approved_sessions where session_id = ?")
      .get(sessionId) as CodexApprovedSessionRow | undefined;
    return row ? rowToCodexApprovedSession(row) : undefined;
  }

  listApprovedCodexSessions(): CodexApprovedSessionRecord[] {
    const rows = this.db
      .prepare("select * from codex_approved_sessions order by updated_at desc")
      .all() as CodexApprovedSessionRow[];
    return rows.map(rowToCodexApprovedSession);
  }

  createCodexSessionRun(
    input: Omit<CodexSessionRunRecord, "createdAt" | "updatedAt" | "completedAt">,
  ): CodexSessionRunRecord {
    const now = new Date().toISOString();
    const run: CodexSessionRunRecord = {
      ...input,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    this.db
      .prepare(
        `insert into codex_session_runs (
          id, session_id, prompt, state, cwd, runner_pid, runner_command, log_path, error,
          created_at, updated_at, completed_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        run.sessionId,
        run.prompt,
        run.state,
        run.cwd,
        run.runnerPid,
        run.runnerCommand,
        run.logPath,
        run.error,
        run.createdAt,
        run.updatedAt,
        run.completedAt,
      );
    return run;
  }

  getCodexSessionRun(id: string): CodexSessionRunRecord | undefined {
    const row = this.db.prepare("select * from codex_session_runs where id = ?").get(id) as
      | CodexSessionRunRow
      | undefined;
    return row ? rowToCodexSessionRun(row) : undefined;
  }

  listCodexSessionRuns(sessionId?: string): CodexSessionRunRecord[] {
    const rows = sessionId
      ? (this.db
          .prepare("select * from codex_session_runs where session_id = ? order by created_at desc")
          .all(sessionId) as CodexSessionRunRow[])
      : (this.db.prepare("select * from codex_session_runs order by created_at desc").all() as CodexSessionRunRow[]);
    return rows.map(rowToCodexSessionRun);
  }

  updateCodexSessionRun(
    id: string,
    updates: Partial<Pick<CodexSessionRunRecord, "state" | "runnerPid" | "runnerCommand" | "error">>,
  ): CodexSessionRunRecord {
    const current = this.getCodexSessionRun(id);
    if (!current) throw new Error(`Unknown Codex session run: ${id}`);
    const next = {
      state: updates.state ?? current.state,
      runnerPid: updates.runnerPid ?? current.runnerPid,
      runnerCommand: updates.runnerCommand ?? current.runnerCommand,
      error: updates.error === undefined ? current.error : updates.error,
      completedAt: isCodexSessionRunTerminal(updates.state) ? new Date().toISOString() : current.completedAt,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `update codex_session_runs set
          state = ?, runner_pid = ?, runner_command = ?, error = ?, completed_at = ?, updated_at = ?
        where id = ?`,
      )
      .run(next.state, next.runnerPid, next.runnerCommand, next.error, next.completedAt, next.updatedAt, id);
    const updated = this.getCodexSessionRun(id);
    if (!updated) throw new Error(`Codex session run disappeared after update: ${id}`);
    return updated;
  }

  saveOAuthToken(kind: OAuthTokenKind, tokenHash: string, token: OAuthTokenRecord): void {
    this.db
      .prepare(
        `insert into oauth_tokens (
          token_hash, kind, client_id, scopes_json, resource, user_id, device_id, expires_at, created_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tokenHash,
        kind,
        token.clientId,
        JSON.stringify(token.scopes),
        token.resource ?? null,
        token.userId ?? null,
        token.deviceId ?? null,
        token.expiresAt,
        new Date().toISOString(),
      );
  }

  getOAuthToken(kind: OAuthTokenKind, tokenHash: string): OAuthTokenRecord | undefined {
    const row = this.db
      .prepare("select * from oauth_tokens where token_hash = ? and kind = ?")
      .get(tokenHash, kind) as OAuthTokenRow | undefined;
    if (!row) return undefined;
    return {
      clientId: row.client_id,
      scopes: JSON.parse(row.scopes_json) as string[],
      expiresAt: row.expires_at,
      resource: row.resource ?? undefined,
      userId: row.user_id ?? undefined,
      deviceId: row.device_id ?? undefined,
    };
  }

  deleteOAuthToken(tokenHash: string): void {
    this.db.prepare("delete from oauth_tokens where token_hash = ?").run(tokenHash);
  }

  deleteExpiredOAuthTokens(nowSeconds: number): void {
    this.db.prepare("delete from oauth_tokens where expires_at < ?").run(nowSeconds);
  }

  getOAuthClient(clientId: string): OAuthClientInformationFull | undefined {
    const row = this.db.prepare("select payload_json from oauth_clients where id = ?").get(clientId) as
      | { payload_json: string }
      | undefined;
    return row ? (JSON.parse(row.payload_json) as OAuthClientInformationFull) : undefined;
  }

  saveOAuthClient(client: OAuthClientInformationFull): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `insert into oauth_clients (id, payload_json, created_at, updated_at)
        values (?, ?, ?, ?)
        on conflict(id) do update set payload_json = excluded.payload_json, updated_at = excluded.updated_at`,
      )
      .run(client.client_id, JSON.stringify(client), now, now);
  }

  markOAuthClientApproved(clientId: string): void {
    this.db
      .prepare("update oauth_clients set approved_at = ? where id = ? and approved_at is null")
      .run(new Date().toISOString(), clientId);
  }

  /**
   * Deletes what visitors left behind without ever finishing a pairing: devices that were never
   * approved, old pairing codes, and AI apps nobody approved. Paired devices are never touched.
   */
  purgeAbandoned(before = new Date(Date.now() - ABANDONED_AFTER_MS).toISOString()): void {
    this.db.transaction(() => {
      const devices = this.db
        .prepare("select id, user_id from bridge_devices where status = 'pending' and paired_at is null and created_at < ?")
        .all(before) as Array<{ id: string; user_id: string }>;
      for (const device of devices) {
        this.db.prepare("delete from bridge_audit_events where device_id = ?").run(device.id);
        this.db.prepare("delete from bridge_pairing_codes where device_id = ?").run(device.id);
        this.db.prepare("delete from bridge_devices where id = ?").run(device.id);
        this.db
          .prepare("delete from bridge_users where id = ? and not exists (select 1 from bridge_devices where user_id = ?)")
          .run(device.user_id, device.user_id);
      }
      this.db.prepare("delete from bridge_pairing_codes where expires_at < ?").run(before);
      this.db.prepare("delete from oauth_clients where approved_at is null and created_at < ?").run(before);
    })();
  }

  private migrate(): void {
    this.db.exec(`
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

      create table if not exists approvals (
        id text primary key,
        task_id text not null references tasks(id) on delete cascade,
        action text not null,
        payload_json text not null,
        created_at text not null
      );

      create table if not exists oauth_clients (
        id text primary key,
        payload_json text not null,
        created_at text not null,
        updated_at text not null
      );

      create table if not exists oauth_tokens (
        token_hash text primary key,
        kind text not null,
        client_id text not null,
        scopes_json text not null,
        resource text,
        user_id text,
        device_id text,
        expires_at integer not null,
        created_at text not null
      );

      create index if not exists oauth_tokens_expires_idx on oauth_tokens(expires_at);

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

      create table if not exists codex_approved_sessions (
        session_id text primary key,
        label text,
        cwd text not null,
        thread_name text,
        approved_at text not null,
        updated_at text not null
      );

      create table if not exists codex_session_runs (
        id text primary key,
        session_id text not null references codex_approved_sessions(session_id) on delete cascade,
        prompt text not null,
        state text not null,
        cwd text not null,
        runner_pid integer,
        runner_command text not null,
        log_path text not null,
        error text,
        created_at text not null,
        updated_at text not null,
        completed_at text
      );

      create index if not exists codex_session_runs_session_idx on codex_session_runs(session_id, created_at desc);
      create index if not exists codex_session_runs_state_idx on codex_session_runs(state, updated_at desc);

      create table if not exists bridge_users (
        id text primary key,
        label text,
        created_at text not null,
        updated_at text not null
      );

      create table if not exists bridge_devices (
        id text primary key,
        user_id text not null references bridge_users(id) on delete cascade,
        name text,
        token_hash text not null unique,
        status text not null,
        created_at text not null,
        updated_at text not null,
        paired_at text,
        last_seen_at text
      );

      create index if not exists bridge_devices_user_idx on bridge_devices(user_id, updated_at desc);
      create index if not exists bridge_devices_status_idx on bridge_devices(status, updated_at desc);

      create table if not exists bridge_pairing_codes (
        id text primary key,
        code_hash text not null unique,
        user_id text not null references bridge_users(id) on delete cascade,
        device_id text not null references bridge_devices(id) on delete cascade,
        expires_at text not null,
        used_at text,
        created_at text not null
      );

      create index if not exists bridge_pairing_codes_device_idx on bridge_pairing_codes(device_id, created_at desc);

      create table if not exists bridge_audit_events (
        id text primary key,
        user_id text,
        device_id text,
        event text not null,
        payload_json text not null,
        created_at text not null
      );

      create index if not exists bridge_audit_events_created_idx on bridge_audit_events(created_at desc);

      create table if not exists security_flags (
        key text primary key,
        value text not null,
        updated_at text not null
      );
    `);
    this.ensureColumn("workspaces", "user_id", "text");
    this.ensureColumn("workspaces", "device_id", "text");
    this.ensureColumn("tasks", "user_id", "text");
    this.ensureColumn("tasks", "device_id", "text");
    if (this.ensureColumn("oauth_clients", "approved_at", "text")) {
      // It is unknown which older clients were approved, so all of them are kept.
      this.db.exec("update oauth_clients set approved_at = created_at");
    }
    this.db.exec(`
      create index if not exists workspaces_device_idx on workspaces(user_id, device_id, last_used_at desc);
      create index if not exists tasks_device_idx on tasks(user_id, device_id, created_at desc);
    `);
  }

  private ensureColumn(table: string, column: string, definition: string): boolean {
    const rows = this.db.prepare(`pragma table_info(${table})`).all() as Array<{ name: string }>;
    if (rows.some((row) => row.name === column)) return false;
    this.db.exec(`alter table ${table} add column ${column} ${definition}`);
    return true;
  }
}

const ABANDONED_AFTER_MS = 7 * 24 * 60 * 60_000;

type WorkspaceRow = {
  id: string;
  root: string;
  user_id: string | null;
  device_id: string | null;
  created_at: string;
  last_used_at: string;
};

type TaskRow = {
  id: string;
  workspace_id: string;
  user_id: string | null;
  device_id: string | null;
  prompt: string;
  state: TaskState;
  source_root: string;
  worktree_path: string;
  base_ref: string;
  base_sha: string;
  dirty_source: number;
  runner_kind: string;
  runner_pid: number | null;
  runner_command: string;
  log_path: string;
  error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  parent_task_id: string | null;
};

type OAuthTokenRow = {
  token_hash: string;
  kind: string;
  client_id: string;
  scopes_json: string;
  resource: string | null;
  user_id: string | null;
  device_id: string | null;
  expires_at: number;
  created_at: string;
};

type FolderPermissionRow = {
  id: string;
  path: string;
  label: string | null;
  can_view: number;
  can_edit: number;
  can_delete: number;
  created_at: string;
  updated_at: string;
};

type BridgeUserRow = {
  id: string;
  label: string | null;
  created_at: string;
  updated_at: string;
};

type BridgeDeviceRow = {
  id: string;
  user_id: string;
  name: string | null;
  status: BridgeDeviceStatus;
  created_at: string;
  updated_at: string;
  paired_at: string | null;
  last_seen_at: string | null;
};

type BridgePairingRow = {
  id: string;
  code_hash: string;
  user_id: string;
  device_id: string;
  expires_at: string;
  used_at: string | null;
  created_at: string;
};

type BridgeAuditRow = {
  id: string;
  user_id: string | null;
  device_id: string | null;
  event: string;
  payload_json: string;
  created_at: string;
};

type TaskEventRow = {
  id: string;
  task_id: string;
  event: string;
  payload_json: string;
  created_at: string;
};

type CodexApprovedSessionRow = {
  session_id: string;
  label: string | null;
  cwd: string;
  thread_name: string | null;
  approved_at: string;
  updated_at: string;
};

type CodexSessionRunRow = {
  id: string;
  session_id: string;
  prompt: string;
  state: CodexSessionRunState;
  cwd: string;
  runner_pid: number | null;
  runner_command: string;
  log_path: string;
  error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

export type TaskEventRecord = {
  id: string;
  taskId: string;
  event: string;
  payload: unknown;
  createdAt: string;
};

export type BridgeAuditRecord = {
  id: string;
  userId: string | null;
  deviceId: string | null;
  event: string;
  payload: unknown;
  createdAt: string;
};

function rowToWorkspace(row: WorkspaceRow): WorkspaceRecord {
  return {
    id: row.id,
    root: row.root,
    userId: row.user_id,
    deviceId: row.device_id,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

function rowToTask(row: TaskRow): TaskRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    userId: row.user_id,
    deviceId: row.device_id,
    prompt: row.prompt,
    state: row.state,
    sourceRoot: row.source_root,
    worktreePath: row.worktree_path,
    baseRef: row.base_ref,
    baseSha: row.base_sha,
    dirtySource: row.dirty_source === 1,
    runnerKind: row.runner_kind,
    runnerPid: row.runner_pid,
    runnerCommand: row.runner_command,
    logPath: row.log_path,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
    parentTaskId: row.parent_task_id,
  };
}

function rowToFolderPermission(row: FolderPermissionRow): FolderPermissionRecord {
  return {
    id: row.id,
    path: row.path,
    label: row.label,
    canView: row.can_view === 1,
    canEdit: row.can_edit === 1,
    canDelete: row.can_delete === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToBridgeUser(row: BridgeUserRow): BridgeUserRecord {
  return {
    id: row.id,
    label: row.label,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToBridgeDevice(row: BridgeDeviceRow): BridgeDeviceRecord {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    pairedAt: row.paired_at,
    lastSeenAt: row.last_seen_at,
  };
}

function rowToBridgePairing(row: BridgePairingRow): BridgePairingRecord {
  return {
    id: row.id,
    codeHash: row.code_hash,
    userId: row.user_id,
    deviceId: row.device_id,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    createdAt: row.created_at,
  };
}

function rowToCodexApprovedSession(row: CodexApprovedSessionRow): CodexApprovedSessionRecord {
  return {
    sessionId: row.session_id,
    label: row.label,
    cwd: row.cwd,
    threadName: row.thread_name,
    approvedAt: row.approved_at,
    updatedAt: row.updated_at,
  };
}

function rowToCodexSessionRun(row: CodexSessionRunRow): CodexSessionRunRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    prompt: row.prompt,
    state: row.state,
    cwd: row.cwd,
    runnerPid: row.runner_pid,
    runnerCommand: row.runner_command,
    logPath: row.log_path,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function isTerminal(state: TaskState | undefined): boolean {
  return state === "needs_review" || state === "approved" || state === "failed" || state === "cancelled";
}

function isCodexSessionRunTerminal(state: CodexSessionRunState | undefined): boolean {
  return state === "needs_review" || state === "failed" || state === "cancelled";
}

function parseEventPayload(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
