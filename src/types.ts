export type TaskState =
  | "awaiting_local_approval"
  | "queued"
  | "running"
  | "needs_review"
  | "approved"
  | "followup_requested"
  | "failed"
  | "cancelled";

export type CodexSessionRunState = "queued" | "running" | "needs_review" | "failed" | "cancelled";

export type WorkspaceRecord = {
  id: string;
  root: string;
  userId: string | null;
  deviceId: string | null;
  createdAt: string;
  lastUsedAt: string;
};

export type FolderPermissionRecord = {
  id: string;
  path: string;
  label: string | null;
  canView: boolean;
  canEdit: boolean;
  canDelete: boolean;
  createdAt: string;
  updatedAt: string;
};

export type TaskRecord = {
  id: string;
  workspaceId: string;
  userId: string | null;
  deviceId: string | null;
  prompt: string;
  state: TaskState;
  sourceRoot: string;
  worktreePath: string;
  baseRef: string;
  baseSha: string;
  dirtySource: boolean;
  runnerKind: string;
  runnerPid: number | null;
  runnerCommand: string;
  logPath: string;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  parentTaskId: string | null;
};

export type BridgePrincipal = {
  userId: string;
  deviceId: string;
};

export type BridgeDeviceStatus = "pending" | "active" | "paused" | "revoked";

export type BridgeUserRecord = {
  id: string;
  label: string | null;
  createdAt: string;
  updatedAt: string;
};

export type OAuthTokenKind = "access" | "refresh";

/** An issued OAuth token. Only the hash of the token itself is ever stored. */
export type OAuthTokenRecord = {
  clientId: string;
  scopes: string[];
  /** Unix seconds. */
  expiresAt: number;
  resource?: string;
  userId?: string;
  deviceId?: string;
};

export type BridgeDeviceRecord = {
  id: string;
  userId: string;
  name: string | null;
  status: BridgeDeviceStatus;
  createdAt: string;
  updatedAt: string;
  pairedAt: string | null;
  lastSeenAt: string | null;
};

export type BridgePairingRecord = {
  id: string;
  codeHash: string;
  userId: string;
  deviceId: string;
  expiresAt: string;
  usedAt: string | null;
  createdAt: string;
};

export type CodexApprovedSessionRecord = {
  sessionId: string;
  label: string | null;
  cwd: string;
  threadName: string | null;
  approvedAt: string;
  updatedAt: string;
};

export type CodexSessionRunRecord = {
  id: string;
  sessionId: string;
  prompt: string;
  state: CodexSessionRunState;
  cwd: string;
  runnerPid: number | null;
  runnerCommand: string;
  logPath: string;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export type RunnerStartInput = {
  task: TaskRecord;
  prompt: string;
  sourceRoot: string;
  worktreePath: string;
  logPath: string;
};

export type RunnerStartResult = {
  pid: number | null;
  command: string;
};

export type RunnerPollResult = {
  state: TaskState;
  exitCode?: number | null;
  error?: string | null;
};

export interface RunnerAdapter {
  readonly kind: string;
  start(input: RunnerStartInput): Promise<RunnerStartResult>;
  poll(task: TaskRecord): Promise<RunnerPollResult>;
  cancel(task: TaskRecord): Promise<void>;
  readLogs(task: TaskRecord, maxBytes?: number): Promise<string>;
}

export type DiffFile = {
  path: string;
  previousPath?: string;
  type: "change" | "rename-pure" | "rename-changed" | "new" | "deleted";
  additions: number;
  removals: number;
};

export type DiffSummary = {
  files: number;
  additions: number;
  removals: number;
};

export type TaskDiff = {
  summary: DiffSummary;
  files: DiffFile[];
  patch: string;
  truncated: boolean;
};

export type TaskApplyResult = {
  task: TaskRecord;
  sourceRoot: string;
  worktreePath: string;
  codexSessionId: string | null;
  summary: DiffSummary;
  files: DiffFile[];
};
