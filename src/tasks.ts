import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { AppConfig } from "./config.js";
import { CodexBridgeStore } from "./db.js";
import { createManagedWorktree, diffAgainstBase, resolveGitSourceRoot } from "./git.js";
import { assertAllowedPath } from "./paths.js";
import { effectiveRequireLocalApproval } from "./runtime_flags.js";
import { isSecretLikePath, redactSecrets, sanitizeDiffPatch } from "./security.js";
import type { FolderPermissionRecord, RunnerAdapter } from "./types.js";
import type { WorkspaceService } from "./workspaces.js";
import type { TaskApplyResult, TaskDiff, TaskRecord } from "./types.js";

const CODEX_SESSION_ID_PATTERN = /session id:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

export class TaskService {
  constructor(
    private readonly config: AppConfig,
    private readonly store: CodexBridgeStore,
    private readonly workspaces: WorkspaceService,
    private readonly runner: RunnerAdapter,
  ) {}

  async createTask(input: {
    workspaceId: string;
    prompt: string;
    baseRef?: string;
    parentTaskId?: string;
  }): Promise<TaskRecord> {
    const workspace = this.workspaces.getWorkspace(input.workspaceId);
    const sourceRoot = await resolveGitSourceRoot({
      sourcePath: workspace.root,
      allowedRoots: this.config.allowedRoots,
    });
    this.workspaces.requireFolderPermission(sourceRoot, "edit");
    const worktree = await createManagedWorktree({
      sourcePath: workspace.root,
      baseRef: input.baseRef,
      allowedRoots: this.config.allowedRoots,
      worktreeRoot: this.config.worktreeRoot,
    });
    const logsDir = join(this.config.stateDir, "logs");
    await mkdir(logsDir, { recursive: true });
    const task = this.store.createTask({
      id: `task_${crypto.randomUUID()}`,
      workspaceId: workspace.id,
      userId: workspace.userId,
      deviceId: workspace.deviceId,
      prompt: input.prompt,
      state: effectiveRequireLocalApproval(this.config, this.store) ? "awaiting_local_approval" : "queued",
      sourceRoot: worktree.sourceRoot,
      worktreePath: worktree.path,
      baseRef: worktree.baseRef,
      baseSha: worktree.baseSha,
      dirtySource: worktree.dirtySource,
      runnerKind: this.runner.kind,
      runnerPid: null,
      runnerCommand: "",
      logPath: join(logsDir, `${Date.now()}-${crypto.randomUUID()}.log`),
      error: null,
      parentTaskId: input.parentTaskId ?? null,
    });
    this.store.addAuditEvent({
      userId: task.userId,
      deviceId: task.deviceId,
      event: "task_created",
      payload: { taskId: task.id, state: task.state, workspaceId: task.workspaceId },
    });
    if (task.state === "awaiting_local_approval") return task;
    return this.startTask(task);
  }

  async approveLocalTask(taskId: string): Promise<TaskRecord> {
    const task = this.requireTask(taskId);
    if (task.state !== "awaiting_local_approval") {
      throw new Error(`Task is not awaiting local approval: ${taskId}`);
    }
    this.store.addAuditEvent({
      userId: task.userId,
      deviceId: task.deviceId,
      event: "task_locally_approved",
      payload: { taskId },
    });
    return this.startTask(task);
  }

  private async startTask(task: TaskRecord): Promise<TaskRecord> {
    if (this.store.getSecurityFlag("runners_disabled") === "1") {
      return this.store.updateTask(task.id, {
        state: "failed",
        error: "Runner execution is disabled by the owner.",
      });
    }
    try {
      const permission = this.workspaces.requireFolderPermission(task.sourceRoot, "edit");
      this.store.updateTask(task.id, { state: "running" });
      const started = await this.runner.start({
        task,
        prompt: taskPrompt(task.prompt, permission),
        sourceRoot: task.sourceRoot,
        worktreePath: task.worktreePath,
        logPath: task.logPath,
      });
      return this.store.updateTask(task.id, {
        state: "running",
        runnerPid: started.pid,
        runnerCommand: started.command,
      });
    } catch (error) {
      return this.store.updateTask(task.id, {
        state: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async getTask(taskId: string): Promise<TaskRecord & { codexSessionId: string | null }> {
    const task = this.requireTask(taskId);
    if (task.state === "running") {
      if (Date.now() - Date.parse(task.updatedAt) > this.config.maxTaskRuntimeMs) {
        await this.runner.cancel(task);
        return this.withRuntimeInfo(this.store.updateTask(task.id, {
          state: "failed",
          error: `Task exceeded max runtime of ${this.config.maxTaskRuntimeMs}ms`,
        }));
      }
      const polled = await this.runner.poll(task);
      if (polled.state !== "running") {
        if (polled.state === "needs_review") {
          const policyError = await this.deletionPolicyError(task);
          if (policyError) {
            return this.withRuntimeInfo(this.store.updateTask(task.id, {
              state: "failed",
              error: policyError,
            }));
          }
        }
        return this.withRuntimeInfo(this.store.updateTask(task.id, {
          state: polled.state,
          error: polled.error ?? null,
        }));
      }
    }
    return this.withRuntimeInfo(this.requireTask(taskId));
  }

  listTasks(workspaceId?: string): TaskRecord[] {
    if (workspaceId) this.workspaces.getWorkspace(workspaceId);
    return this.store.listTasks(workspaceId);
  }

  async readTaskLog(taskId: string, maxBytes?: number): Promise<string> {
    const task = this.requireTask(taskId);
    const boundedBytes = Math.min(maxBytes ?? this.config.maxTaskLogBytes, this.config.maxTaskLogBytes);
    return redactSecrets(await this.runner.readLogs(task, boundedBytes));
  }

  async showChanges(taskId: string, patchMaxBytes?: number): Promise<TaskDiff> {
    const task = this.requireTask(taskId);
    const diff = await diffAgainstBase({
      worktreePath: task.worktreePath,
      baseSha: task.baseSha,
      patchMaxBytes: Math.min(patchMaxBytes ?? this.config.maxPatchBytes, this.config.maxPatchBytes),
    });
    const files = diff.files.filter(
      (file) =>
        !isSecretLikePath(file.path, task.worktreePath, this.config.secretPathDenylist) &&
        !isSecretLikePath(file.previousPath ?? file.path, task.worktreePath, this.config.secretPathDenylist),
    );
    return {
      summary: {
        files: files.length,
        additions: files.reduce((sum, file) => sum + file.additions, 0),
        removals: files.reduce((sum, file) => sum + file.removals, 0),
      },
      files,
      patch: sanitizeDiffPatch(diff.patch, task.worktreePath, this.config.secretPathDenylist),
      truncated: diff.truncated,
    };
  }

  async approveFollowup(input: { taskId: string; prompt?: string; approve?: boolean }): Promise<TaskRecord> {
    const task = this.requireTask(input.taskId);
    if (input.prompt?.trim()) {
      const rounds = this.followupRounds(task);
      if (rounds >= this.config.maxFollowupRounds) {
        throw new Error(`Maximum follow-up rounds reached (${this.config.maxFollowupRounds}).`);
      }
      this.store.updateTask(task.id, { state: "followup_requested" });
      return this.createTask({
        workspaceId: task.workspaceId,
        prompt: input.prompt,
        baseRef: task.baseSha,
        parentTaskId: task.id,
      });
    }
    if (input.approve === false) {
      return this.store.updateTask(task.id, { state: "followup_requested" });
    }
    return this.store.updateTask(task.id, { state: "approved" });
  }

  async applyChangesToSource(taskId: string): Promise<TaskApplyResult> {
    const task = this.requireTask(taskId);
    if (task.state !== "needs_review" && task.state !== "approved") {
      throw new Error(`Task must be ready for review or approved before applying changes: ${taskId}`);
    }
    assertAllowedPath(task.worktreePath, [this.config.worktreeRoot]);
    const permission = this.workspaces.requireFolderPermission(task.sourceRoot, "edit");
    const diff = await diffAgainstBase({
      worktreePath: task.worktreePath,
      baseSha: task.baseSha,
      patchMaxBytes: this.config.maxPatchBytes,
    });
    if (!diff.files.length) throw new Error("Task has no changes to apply.");
    for (const file of diff.files) {
      if (
        isSecretLikePath(file.path, task.worktreePath, this.config.secretPathDenylist) ||
        isSecretLikePath(file.previousPath ?? file.path, task.worktreePath, this.config.secretPathDenylist)
      ) {
        throw new Error(`Refusing to apply secret-like path: ${file.path}`);
      }
    }
    const deletedFiles = diff.files.filter((file) => file.type === "deleted");
    if (deletedFiles.length && !permission.canDelete) {
      throw new Error(`Task deletes ${deletedFiles.length} file(s), but delete permission is off for ${permission.path}.`);
    }

    if (diff.truncated) throw new Error("Task patch is too large to apply safely from the bounded review diff.");
    const patch = Buffer.from(diff.patch, "utf8");
    if (!patch.byteLength) throw new Error("Task diff is empty.");
    await git(task.sourceRoot, ["apply", "--check", "--whitespace=nowarn", "-"], patch);
    await git(task.sourceRoot, ["apply", "--whitespace=nowarn", "-"], patch);
    const updated = this.store.updateTask(task.id, { state: "approved", error: null });
    this.store.addAuditEvent({
      userId: task.userId,
      deviceId: task.deviceId,
      event: "task_applied_to_source",
      payload: { taskId: task.id, sourceRoot: task.sourceRoot, files: diff.files.map((file) => file.path) },
    });
    return {
      task: updated,
      sourceRoot: task.sourceRoot,
      worktreePath: task.worktreePath,
      codexSessionId: await this.extractCodexSessionId(task),
      summary: {
        files: diff.files.length,
        additions: diff.files.reduce((sum, file) => sum + file.additions, 0),
        removals: diff.files.reduce((sum, file) => sum + file.removals, 0),
      },
      files: diff.files,
    };
  }

  private followupRounds(task: TaskRecord): number {
    let count = 0;
    let current: TaskRecord | undefined = task;
    while (current?.parentTaskId) {
      count += 1;
      current = this.store.getTask(current.parentTaskId);
    }
    return count;
  }

  private async deletionPolicyError(task: TaskRecord): Promise<string | undefined> {
    const permission = this.workspaces.requireFolderPermission(task.sourceRoot, "edit");
    if (permission.canDelete) return undefined;
    const diff = await diffAgainstBase({
      worktreePath: task.worktreePath,
      baseSha: task.baseSha,
      patchMaxBytes: 1,
    });
    const deletedFiles = diff.files.filter((file) => file.type === "deleted");
    if (!deletedFiles.length) return undefined;
    return `Task deleted ${deletedFiles.length} file(s), but delete permission is off for ${permission.path}.`;
  }

  async cancelTask(taskId: string): Promise<TaskRecord> {
    const task = this.requireTask(taskId);
    await this.runner.cancel(task);
    return this.store.updateTask(task.id, { state: "cancelled" });
  }

  private requireTask(taskId: string): TaskRecord {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    return task;
  }

  private async withRuntimeInfo(task: TaskRecord): Promise<TaskRecord & { codexSessionId: string | null }> {
    return { ...task, codexSessionId: await this.extractCodexSessionId(task) };
  }

  private async extractCodexSessionId(task: TaskRecord): Promise<string | null> {
    const log = await this.runner.readLogs(task, Math.min(this.config.maxTaskLogBytes, 128_000)).catch(() => "");
    return CODEX_SESSION_ID_PATTERN.exec(log)?.[1] ?? null;
  }
}

async function git(cwd: string, args: string[], input?: Buffer): Promise<{ stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, windowsHide: true, shell: false });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("exit", (code) => {
      const errorText = Buffer.concat(stderr).toString("utf8");
      if (code === 0) {
        resolve({ stdout: Buffer.concat(stdout), stderr: errorText });
      } else {
        reject(new Error(`git ${args.join(" ")} failed with code ${code}: ${errorText}`));
      }
    });
    child.stdin.end(input);
  });
}

function taskPrompt(prompt: string, permission: FolderPermissionRecord): string {
  return [
    "You are running inside a managed ContextKM Agent Bridge Git worktree.",
    "Implement the requested task in this worktree only.",
    "Do not modify files outside the current working directory.",
    "Run relevant tests or checks when practical, then stop.",
    `Folder permission: view=${permission.canView ? "on" : "off"}, edit=${permission.canEdit ? "on" : "off"}, delete=${permission.canDelete ? "on" : "off"}.`,
    permission.canDelete
      ? "File deletion is allowed inside this managed worktree, but every deletion must be visible in the review diff."
      : "Delete permission is off. Do not delete files; request follow-up if file removal is required.",
    "",
    prompt,
  ].join("\n");
}
