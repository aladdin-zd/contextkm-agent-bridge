import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, relative } from "node:path";
import { z } from "zod";
import { join } from "node:path";
import type { AppConfig } from "./config.js";
import { findFiles, grepFiles, listDirectory, readTextFile } from "./inspection.js";
import { assertNonSecretPath, isSecretLikePath, redactSecrets } from "./security.js";
import type { TaskService } from "./tasks.js";
import type { BridgePrincipal } from "./types.js";
import type { WorkspaceService } from "./workspaces.js";

export const PUBLIC_TOOL_NAMES = [
  "open_workspace",
  "create_task",
  "get_task",
  "list_tasks",
  "read_task_log",
  "show_changes",
  "apply_task_changes",
  "approve_followup",
  "cancel_task",
  "read",
  "ls",
  "glob",
  "grep",
  "replace_in_file",
  "write_file",
  "create_file",
  "run_shell",
] as const;

export type PublicToolName = (typeof PUBLIC_TOOL_NAMES)[number];

export type PublicToolRequest = {
  tool: PublicToolName;
  input: Record<string, unknown>;
};

export interface PublicToolExecutor {
  execute(tool: PublicToolName, input: Record<string, unknown>): Promise<unknown>;
}

/** Tools that never change local state. Read-only MCP sessions may call only these. */
export const READ_ONLY_PUBLIC_TOOL_NAMES: readonly PublicToolName[] = [
  "open_workspace",
  "get_task",
  "list_tasks",
  "read_task_log",
  "show_changes",
  "read",
  "ls",
  "glob",
  "grep",
];

/**
 * Tools a limited session (e.g. Gemini) may call. `create_file` only makes new .md/.txt
 * files where the owner granted "create"; it never changes an existing file.
 */
export function limitedPublicToolNames(allowCreate: boolean): readonly PublicToolName[] {
  return allowCreate ? [...READ_ONLY_PUBLIC_TOOL_NAMES, "create_file"] : READ_ONLY_PUBLIC_TOOL_NAMES;
}

/** Defense in depth: rejects any tool outside the limited set even if it was somehow routed here. */
export function readOnlyPublicToolExecutor(inner: PublicToolExecutor, allowCreate = false): PublicToolExecutor {
  const allowed = limitedPublicToolNames(allowCreate);
  return {
    async execute(tool, input) {
      if (!allowed.includes(tool)) {
        throw new Error(`Tool ${tool} is not available in this limited session.`);
      }
      return inner.execute(tool, input);
    },
  };
}

export type RegisterPublicToolsOptions = {
  /** Limited session: register only read tools (plus create_file with allowCreate); overrides include* flags. */
  readOnly?: boolean;
  /** With readOnly: also offer create_file. */
  allowCreate?: boolean;
  /** Full sessions: offer create_file (default true). Redundant when write_file is offered. */
  includeCreateFile?: boolean;
  includeApplyTaskChanges?: boolean;
  includeDirectFileTools?: boolean;
  includeShellTool?: boolean;
  includeTaskControlTools?: boolean;
  includeTaskLogTools?: boolean;
};

type LocalPublicToolContext = {
  config: AppConfig;
  workspaces: WorkspaceService;
  tasks: TaskService;
  principal?: Partial<BridgePrincipal>;
};

export function createLocalPublicToolExecutor(context: LocalPublicToolContext): PublicToolExecutor {
  return {
    async execute(tool, input) {
      switch (tool) {
        case "open_workspace": {
          const result = await context.workspaces.openWorkspace(stringField(input, "path"), context.principal);
          return {
            workspaceId: result.workspace.id,
            root: result.workspace.root,
            permission: result.permission,
            agentsFiles: result.agentsFiles,
            availableAgentsFiles: result.availableAgentsFiles,
          };
        }
        case "create_task":
          return context.tasks.createTask({
            workspaceId: stringField(input, "workspaceId"),
            prompt: stringField(input, "prompt"),
            baseRef: optionalStringField(input, "baseRef"),
          });
        case "get_task":
          return context.tasks.getTask(stringField(input, "taskId"));
        case "list_tasks":
          return { tasks: context.tasks.listTasks(optionalStringField(input, "workspaceId")) };
        case "read_task_log":
          return {
            log: await context.tasks.readTaskLog(stringField(input, "taskId"), optionalNumberField(input, "maxBytes")),
          };
        case "show_changes":
          return context.tasks.showChanges(stringField(input, "taskId"), optionalNumberField(input, "patchMaxBytes"));
        case "apply_task_changes":
          return context.tasks.applyChangesToSource(stringField(input, "taskId"));
        case "approve_followup":
          return context.tasks.approveFollowup({
            taskId: stringField(input, "taskId"),
            prompt: optionalStringField(input, "prompt"),
            approve: optionalBooleanField(input, "approve"),
          });
        case "cancel_task":
          return context.tasks.cancelTask(stringField(input, "taskId"));
        case "read": {
          const workspace = context.workspaces.getWorkspace(stringField(input, "workspaceId"));
          const resolved = context.workspaces.resolveWorkspacePath(workspace, stringField(input, "path"));
          context.workspaces.requireFolderPermission(resolved, "view");
          assertNonSecretPath(resolved, workspace.root, context.config.secretPathDenylist);
          return {
            path: resolved,
            content: redactSecrets(
              await readTextFile(resolved, optionalNumberField(input, "offset"), optionalNumberField(input, "limit")),
            ),
          };
        }
        case "ls": {
          const workspace = context.workspaces.getWorkspace(stringField(input, "workspaceId"));
          const resolved = context.workspaces.resolveWorkspacePath(workspace, optionalStringField(input, "path") ?? ".");
          context.workspaces.requireFolderPermission(resolved, "view");
          assertNonSecretPath(resolved, workspace.root, context.config.secretPathDenylist);
          const entries = (await listDirectory(resolved)).filter(
            (entry) => !isSecretLikePath(join(resolved, entry.name), workspace.root, context.config.secretPathDenylist),
          );
          return { path: resolved, entries };
        }
        case "glob": {
          const workspace = context.workspaces.getWorkspace(stringField(input, "workspaceId"));
          context.workspaces.requireFolderPermission(workspace.root, "view");
          return {
            files: await findFiles(
              workspace.root,
              stringField(input, "pattern"),
              optionalNumberField(input, "maxResults"),
              {
                exclude: (path) => isSecretLikePath(path, workspace.root, context.config.secretPathDenylist),
              },
            ),
          };
        }
        case "grep": {
          const workspace = context.workspaces.getWorkspace(stringField(input, "workspaceId"));
          const path = optionalStringField(input, "path");
          if (path) {
            const resolved = context.workspaces.resolveWorkspacePath(workspace, path);
            context.workspaces.requireFolderPermission(resolved, "view");
            assertNonSecretPath(resolved, workspace.root, context.config.secretPathDenylist);
          } else {
            context.workspaces.requireFolderPermission(workspace.root, "view");
          }
          return {
            matches: await grepFiles(workspace.root, stringField(input, "query"), {
              path,
              include: optionalStringField(input, "include"),
              maxResults: optionalNumberField(input, "maxResults"),
              exclude: (candidate) => isSecretLikePath(candidate, workspace.root, context.config.secretPathDenylist),
              redact: redactSecrets,
            }),
          };
        }
        case "replace_in_file": {
          if (!context.config.directFileToolsEnabled) throw new Error("Direct file tools are not enabled.");
          const workspace = context.workspaces.getWorkspace(stringField(input, "workspaceId"));
          const resolved = context.workspaces.resolveWorkspacePath(workspace, stringField(input, "path"));
          context.workspaces.requireFolderPermission(resolved, "edit");
          assertNonSecretPath(resolved, workspace.root, context.config.secretPathDenylist);

          const oldText = stringField(input, "oldText");
          const newText = stringField(input, "newText");
          const expectedReplacements = optionalNumberField(input, "expectedReplacements") ?? 1;
          const current = await readFile(resolved, "utf8");
          const replacements = countOccurrences(current, oldText);
          if (replacements !== expectedReplacements) {
            throw new Error(`Expected ${expectedReplacements} replacement(s), found ${replacements}.`);
          }
          const updated = current.split(oldText).join(newText);
          await writeFile(resolved, updated, "utf8");
          return {
            path: resolved,
            replacements,
            sha256: sha256(updated),
          };
        }
        case "write_file": {
          if (!context.config.directFileToolsEnabled) throw new Error("Direct file tools are not enabled.");
          const workspace = context.workspaces.getWorkspace(stringField(input, "workspaceId"));
          const resolved = context.workspaces.resolveWorkspacePath(workspace, stringField(input, "path"));
          context.workspaces.requireFolderPermission(resolved, "edit");
          assertNonSecretPath(resolved, workspace.root, context.config.secretPathDenylist);

          const expectedSha256 = optionalStringField(input, "expectedSha256");
          const current = await readFile(resolved, "utf8").catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return undefined;
            throw error;
          });
          if (expectedSha256 && sha256(current ?? "") !== expectedSha256) {
            throw new Error("Current file hash does not match expectedSha256.");
          }
          if (optionalBooleanField(input, "createDirs")) await mkdir(dirname(resolved), { recursive: true });
          const content = stringField(input, "content");
          await writeFile(resolved, content, "utf8");
          return {
            path: resolved,
            bytes: Buffer.byteLength(content, "utf8"),
            sha256: sha256(content),
          };
        }
        case "create_file": {
          // The legacy Node store has no separate "create" level, so it requires edit.
          const workspace = context.workspaces.getWorkspace(stringField(input, "workspaceId"));
          const resolved = context.workspaces.resolveWorkspacePath(workspace, stringField(input, "path"));
          context.workspaces.requireFolderPermission(resolved, "edit");
          assertNonSecretPath(resolved, workspace.root, context.config.secretPathDenylist);
          assertNewTextFileName(resolved, workspace.root);
          const content = typeof input.content === "string" ? input.content : "";
          if (Buffer.byteLength(content, "utf8") > 1_000_000) throw new Error("content is larger than 1000000 bytes");
          const parent = await stat(dirname(resolved)).catch(() => undefined);
          if (!parent?.isDirectory()) throw new Error("Parent folder does not exist; create_file does not create folders.");
          // "wx" fails if anything already exists at the path.
          await writeFile(resolved, content, { encoding: "utf8", flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "EEXIST") {
              throw new Error(`File already exists: ${resolved}. create_file never changes existing files.`);
            }
            throw error;
          });
          return { path: resolved, bytes: Buffer.byteLength(content, "utf8"), sha256: sha256(content), created: true };
        }
        case "run_shell": {
          if (!context.config.shellToolEnabled) throw new Error("Shell tool is not enabled.");
          const workspace = context.workspaces.getWorkspace(stringField(input, "workspaceId"));
          const resolvedCwd = context.workspaces.resolveWorkspacePath(workspace, optionalStringField(input, "cwd") ?? ".");
          context.workspaces.requireFolderPermission(resolvedCwd, "edit");
          assertNonSecretPath(resolvedCwd, workspace.root, context.config.secretPathDenylist);
          const cwdStats = await stat(resolvedCwd);
          if (!cwdStats.isDirectory()) throw new Error(`cwd must be a directory: ${resolvedCwd}`);
          const command = stringField(input, "command");
          if (shellCommandNeedsDeletePermission(command)) context.workspaces.requireFolderPermission(resolvedCwd, "delete");
          return runShellCommand({
            command,
            cwd: resolvedCwd,
            timeoutMs: clampPositiveInt(
              optionalNumberField(input, "timeoutMs") ?? 30_000,
              1_000,
              context.config.maxShellRuntimeMs,
            ),
            maxOutputBytes: clampPositiveInt(
              optionalNumberField(input, "maxOutputBytes") ?? context.config.maxShellOutputBytes,
              1_000,
              context.config.maxShellOutputBytes,
            ),
          });
        }
      }
    },
  };
}

/**
 * ChatGPT gets write_file but not create_file (its tool count is limited), so in a folder with
 * "create" but no "edit" its writes were always refused. Retry those as create_file: the PC then
 * checks the create permission itself and only ever makes a new .md/.txt file.
 */
export async function writeOrCreateFile(
  executor: PublicToolExecutor,
  input: Record<string, unknown>,
): Promise<unknown> {
  try {
    return await executor.execute("write_file", input);
  } catch (error) {
    const noEdit = error instanceof Error && error.message.includes("Folder is not exposed for edit access");
    // A hash means the caller wants to change a file that already exists.
    if (!noEdit || input.expectedSha256 !== undefined) throw error;
    const { workspaceId, path, content } = input;
    try {
      return await executor.execute("create_file", { workspaceId, path, content });
    } catch (createError) {
      const reason = createError instanceof Error ? createError.message : String(createError);
      throw new Error(`This folder has no edit permission, so only new .md or .txt files can be saved. ${reason}`);
    }
  }
}

export function registerPublicTools(
  server: McpServer,
  executor: PublicToolExecutor,
  options: RegisterPublicToolsOptions = {},
): void {
  const limited = limitedPublicToolNames(options.allowCreate ?? false) as readonly string[];
  const toolAllowed = (name: string) => !options.readOnly || limited.includes(name);
  const register = ((name: string, ...rest: unknown[]) => {
    if (!toolAllowed(name)) return undefined;
    return (server.registerTool as (...args: unknown[]) => unknown).call(server, name, ...rest);
  }) as typeof server.registerTool;

  register(
    "open_workspace",
    {
      title: "Open workspace",
      description:
        "Open a local project directory that is under an allowed root and explicitly exposed with view permission. Returns a workspaceId for later tools.",
      inputSchema: {
        path: z.string().describe("Absolute or ~ path inside an allowed root."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ path }) => jsonToolResult(await executor.execute("open_workspace", { path })),
  );

  register(
    "create_task",
    {
      title: "Create task",
      description:
        "Create a delegated implementation task for a workspace exposed with edit permission. ContextKM Agent Bridge creates a managed Git worktree and starts the configured local runner.",
      inputSchema: {
        workspaceId: z.string(),
        prompt: z.string().min(1),
        baseRef: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (input) => jsonToolResult(await executor.execute("create_task", input)),
  );

  register(
    "get_task",
    {
      title: "Get task",
      description: "Poll one task and return its latest state.",
      inputSchema: { taskId: z.string() },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (input) => jsonToolResult(await executor.execute("get_task", input)),
  );

  register(
    "list_tasks",
    {
      title: "List tasks",
      description: "List recent delegated tasks, optionally scoped to a workspace.",
      inputSchema: { workspaceId: z.string().optional() },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (input) => jsonToolResult(await executor.execute("list_tasks", input)),
  );

  if (options.includeTaskLogTools ?? true) {
    register(
      "read_task_log",
      {
        title: "Read task log",
        description: "Read the tail of a task runner log.",
        inputSchema: { taskId: z.string(), maxBytes: z.number().int().positive().max(500_000).optional() },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      },
      async (input) => jsonToolResult(await executor.execute("read_task_log", input)),
    );
  }

  register(
    "show_changes",
    {
      title: "Show changes",
      description: "Return file stats and a bounded patch for a task worktree against its base commit.",
      inputSchema: { taskId: z.string(), patchMaxBytes: z.number().int().positive().max(1_000_000).optional() },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (input) => jsonToolResult(await executor.execute("show_changes", input)),
  );

  if (options.includeApplyTaskChanges) {
    register(
      "apply_task_changes",
      {
        title: "Apply task changes",
        description:
          "Apply a reviewed task worktree diff back into the original source checkout. The task must be ready for review or approved, and folder edit/delete permissions are enforced.",
        inputSchema: { taskId: z.string() },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      },
      async (input) => jsonToolResult(await executor.execute("apply_task_changes", input)),
    );
  }

  register(
    "read",
    {
      title: "Read",
      description: "Read a text file inside an opened workspace.",
      inputSchema: {
        workspaceId: z.string(),
        path: z.string(),
        offset: z.number().int().nonnegative().optional(),
        limit: z.number().int().positive().max(2000).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (input) => jsonToolResult(await executor.execute("read", input)),
  );

  register(
    "ls",
    {
      title: "List directory",
      description: "List a directory inside an opened workspace.",
      inputSchema: { workspaceId: z.string(), path: z.string().default(".") },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (input) => jsonToolResult(await executor.execute("ls", input)),
  );

  register(
    "glob",
    {
      title: "Glob",
      description: "Find files by glob pattern inside an opened workspace.",
      inputSchema: { workspaceId: z.string(), pattern: z.string(), maxResults: z.number().int().positive().max(1000).optional() },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (input) => jsonToolResult(await executor.execute("glob", input)),
  );

  register(
    "grep",
    {
      title: "Grep",
      description: "Search text inside files in an opened workspace.",
      inputSchema: {
        workspaceId: z.string(),
        query: z.string(),
        path: z.string().optional(),
        include: z.string().optional(),
        maxResults: z.number().int().positive().max(1000).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (input) => jsonToolResult(await executor.execute("grep", input)),
  );

  if (options.includeDirectFileTools) {
    register(
      "replace_in_file",
      {
        title: "Replace in file",
        description:
          "Directly edit a text file inside an opened workspace by replacing exact text. Requires folder edit permission.",
        inputSchema: {
          workspaceId: z.string(),
          path: z.string(),
          oldText: z.string().min(1),
          newText: z.string(),
          expectedReplacements: z.number().int().positive().max(1000).optional(),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      },
      async (input) => jsonToolResult(await executor.execute("replace_in_file", input)),
    );

    register(
      "write_file",
      {
        title: "Write file",
        description:
          "Directly write a UTF-8 text file inside an opened workspace. With folder edit permission it can write any file. With only create permission (canCreate) it can still save a NEW .md or .txt file in an existing folder; it never overwrites there.",
        inputSchema: {
          workspaceId: z.string(),
          path: z.string(),
          content: z.string(),
          createDirs: z.boolean().optional(),
          expectedSha256: z.string().optional(),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      },
      async (input) => jsonToolResult(await writeOrCreateFile(executor, input)),
    );
  }

  if (options.readOnly ? options.allowCreate : (options.includeCreateFile ?? true)) register(
    "create_file",
    {
      title: "Create new text file",
      description:
        "Create a NEW .md or .txt file inside an opened workspace, in a folder where the owner allowed creating files. Fails if the file already exists (never overwrites or edits existing files) and never creates folders. Max 1 MB of UTF-8 text.",
      inputSchema: {
        workspaceId: z.string(),
        path: z.string().describe("Relative path of the new file, ending in .md or .txt. The folder must already exist."),
        content: z.string().max(1_000_000),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input) => jsonToolResult(await executor.execute("create_file", input)),
  );

  if (options.includeShellTool) {
    register(
      "run_shell",
      {
        title: "Run shell command",
        description:
          "Run a non-interactive shell command in an opened workspace. Requires folder edit permission; delete-like commands also require delete permission. Bounded by timeout/output limits.",
        inputSchema: {
          workspaceId: z.string(),
          command: z.string().min(1),
          cwd: z.string().optional(),
          timeoutMs: z.number().int().positive().optional(),
          maxOutputBytes: z.number().int().positive().optional(),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      },
      async (input) => jsonToolResult(await executor.execute("run_shell", input)),
    );
  }

  if (options.includeTaskControlTools ?? true) {
    register(
      "approve_followup",
      {
        title: "Approve or follow up",
        description: "Mark a task approved, mark it as needing follow-up, or create a follow-up task with a new prompt.",
        inputSchema: { taskId: z.string(), approve: z.boolean().optional(), prompt: z.string().optional() },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      },
      async (input) => jsonToolResult(await executor.execute("approve_followup", input)),
    );

    register(
      "cancel_task",
      {
        title: "Cancel task",
        description: "Cancel a running task if possible and mark it cancelled.",
        inputSchema: { taskId: z.string() },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      },
      async (input) => jsonToolResult(await executor.execute("cancel_task", input)),
    );
  }
}

export function jsonToolResult(value: unknown) {
  const text = JSON.stringify(value, null, 2);
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: value as Record<string, unknown>,
  };
}

export function isPublicToolName(value: string): value is PublicToolName {
  return (PUBLIC_TOOL_NAMES as readonly string[]).includes(value);
}

export function registeredPublicToolNames(options: RegisterPublicToolsOptions = {}): PublicToolName[] {
  const names: PublicToolName[] = [
    "open_workspace",
    "create_task",
    "get_task",
    "list_tasks",
    ...((options.includeTaskLogTools ?? true) ? (["read_task_log"] as const) : []),
    "show_changes",
    ...(options.includeApplyTaskChanges ? (["apply_task_changes"] as const) : []),
    "read",
    "ls",
    "glob",
    "grep",
    ...(options.includeDirectFileTools ? (["replace_in_file", "write_file"] as const) : []),
    ...((options.readOnly || (options.includeCreateFile ?? true)) ? (["create_file"] as const) : []),
    ...(options.includeShellTool ? (["run_shell"] as const) : []),
    ...((options.includeTaskControlTools ?? true) ? (["approve_followup", "cancel_task"] as const) : []),
  ];
  if (!options.readOnly) return names;
  const limited = limitedPublicToolNames(options.allowCreate ?? false);
  return names.filter((name) => limited.includes(name));
}

async function runShellCommand(input: {
  command: string;
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
}): Promise<{
  cwd: string;
  command: string;
  shell: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  outputTruncated: boolean;
}> {
  const shell = process.platform === "win32"
    ? { executable: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", input.command] }
    : { executable: "/bin/sh", args: ["-lc", input.command] };
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let outputTruncated = false;
    let timedOut = false;
    const child = spawn(shell.executable, shell.args, {
      cwd: input.cwd,
      env: sanitizedShellEnv(process.env),
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, input.timeoutMs);
    const append = (stream: "stdout" | "stderr", chunk: Buffer) => {
      const remaining = input.maxOutputBytes - outputBytes;
      if (remaining <= 0) {
        outputTruncated = true;
        return;
      }
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      if (slice.byteLength < chunk.byteLength) outputTruncated = true;
      outputBytes += slice.byteLength;
      if (stream === "stdout") stdout += slice.toString("utf8");
      else stderr += slice.toString("utf8");
    };
    child.stdout.on("data", (chunk: Buffer) => append("stdout", chunk));
    child.stderr.on("data", (chunk: Buffer) => append("stderr", chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (exitCode, signal) => {
      clearTimeout(timer);
      resolve({
        cwd: input.cwd,
        command: input.command,
        shell: shell.executable,
        exitCode,
        signal,
        timedOut,
        stdout: redactSecrets(stdout),
        stderr: redactSecrets(stderr),
        outputTruncated,
      });
    });
  });
}

function sanitizedShellEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowedSensitiveKeys = new Set(["PATH", "Path", "PATHEXT", "SYSTEMROOT", "SystemRoot", "WINDIR", "COMSPEC"]);
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (!allowedSensitiveKeys.has(key) && /(TOKEN|SECRET|PASSWORD|KEY|COOKIE|CREDENTIAL|AUTH)/i.test(key)) continue;
    result[key] = value;
  }
  return result;
}

function clampPositiveInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function stringField(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== "string" || !value.trim()) throw new Error(`${key} is required`);
  return value;
}

function optionalStringField(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function optionalNumberField(input: Record<string, unknown>, key: string): number | undefined {
  const value = input[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function optionalBooleanField(input: Record<string, unknown>, key: string): boolean | undefined {
  const value = input[key];
  return typeof value === "boolean" ? value : undefined;
}

function countOccurrences(input: string, needle: string): number {
  return input.split(needle).length - 1;
}

function shellCommandNeedsDeletePermission(command: string): boolean {
  const destructive = new Set([
    "rm",
    "del",
    "erase",
    "rmdir",
    "rd",
    "remove",
    "remove-item",
    "unlink",
    "shred",
    "move",
    "mv",
    "move-item",
    "ren",
    "rename-item",
  ]);
  return shellCommandTokens(command).some((token) => destructive.has(token));
}

function shellCommandTokens(command: string): string[] {
  return command
    .toLowerCase()
    .split(/[^a-z0-9_-]+/u)
    .filter(Boolean);
}

/** Same rules as the Rust agent: new .md/.txt only, no hidden or Windows-special names. */
function assertNewTextFileName(resolved: string, root: string): void {
  const name = basename(resolved);
  const reserved = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name);
  if (/^\.|[.\s]$|[:<>"|?*\u0000-\u001f]/u.test(name) || reserved) throw new Error(`Invalid file name: ${name}`);
  if (!/\.(md|txt)$/i.test(name)) throw new Error(`create_file only creates .md or .txt files, not: ${name}`);
  if (relative(root, resolved).split(/[\\/]/u).some((segment) => segment.startsWith(".") && segment !== ".")) {
    throw new Error(`create_file does not write inside hidden folders: ${resolved}`);
  }
}

function sha256(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}
