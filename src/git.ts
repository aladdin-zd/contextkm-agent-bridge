import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { assertAllowedPath, safePathSegment } from "./paths.js";
import type { DiffFile, DiffSummary, TaskDiff } from "./types.js";

const execFileAsync = promisify(execFile);

export class GitError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "GitError";
  }
}

export type ManagedWorktree = {
  sourceRoot: string;
  path: string;
  baseRef: string;
  baseSha: string;
  dirtySource: boolean;
};

export async function resolveGitSourceRoot(input: {
  sourcePath: string;
  allowedRoots: string[];
}): Promise<string> {
  const sourcePath = assertAllowedPath(input.sourcePath, input.allowedRoots);
  const sourceStats = await stat(sourcePath).catch(() => undefined);
  if (!sourceStats?.isDirectory()) {
    throw new GitError("GIT_REPOSITORY_NOT_FOUND", `Source path is not a directory: ${input.sourcePath}`);
  }
  return assertAllowedPath((await git(sourcePath, ["rev-parse", "--show-toplevel"])).stdout.trim(), input.allowedRoots);
}

export async function createManagedWorktree(input: {
  sourcePath: string;
  baseRef?: string;
  allowedRoots: string[];
  worktreeRoot: string;
}): Promise<ManagedWorktree> {
  const sourcePath = assertAllowedPath(input.sourcePath, input.allowedRoots);
  const sourceRoot = await resolveGitSourceRoot({ sourcePath, allowedRoots: input.allowedRoots });
  const baseRef = input.baseRef ?? "HEAD";
  const baseSha = (await git(sourceRoot, ["rev-parse", "--verify", `${baseRef}^{commit}`])).stdout.trim();
  const dirtySource = (await git(sourceRoot, ["status", "--porcelain=v1"])).stdout.trim().length > 0;
  await mkdir(input.worktreeRoot, { recursive: true });
  const worktreePath = assertAllowedPath(
    join(input.worktreeRoot, `${safePathSegment(basename(sourceRoot))}-${crypto.randomUUID().slice(0, 8)}`),
    [input.worktreeRoot],
  );
  try {
    await git(sourceRoot, ["worktree", "add", "--detach", worktreePath, baseSha]);
  } catch (error) {
    await rm(worktreePath, { recursive: true, force: true });
    throw error;
  }
  return { sourceRoot, path: worktreePath, baseRef, baseSha, dirtySource };
}

export async function diffAgainstBase(input: {
  worktreePath: string;
  baseSha: string;
  patchMaxBytes?: number;
}): Promise<TaskDiff> {
  const patchMaxBytes = input.patchMaxBytes ?? 200_000;
  const snapshot = await createWorkingTreeSnapshot(input.worktreePath, input.baseSha);
  const selectedPatch = (await git(input.worktreePath, ["diff", "--binary", "--no-color", input.baseSha, snapshot])).stdout;
  const numstat = (await git(input.worktreePath, ["diff", "--numstat", "-z", input.baseSha, snapshot])).stdout;
  const files = parseNumstat(numstat);
  const summary = summarizeFiles(files);
  const truncated = Buffer.byteLength(selectedPatch, "utf8") > patchMaxBytes;
  return {
    summary,
    files,
    patch: truncateUtf8(selectedPatch, patchMaxBytes),
    truncated,
  };
}

async function createWorkingTreeSnapshot(worktreePath: string, baseSha: string): Promise<string> {
  const tempDir = await mkdtemp(join(tmpdir(), "codexbridge-review-index-"));
  const indexPath = join(tempDir, "index");
  const env = {
    GIT_INDEX_FILE: indexPath,
    GIT_AUTHOR_NAME: "ContextKM Agent Bridge",
    GIT_AUTHOR_EMAIL: "contextkm-agent-bridge@users.noreply.local",
    GIT_COMMITTER_NAME: "ContextKM Agent Bridge",
    GIT_COMMITTER_EMAIL: "contextkm-agent-bridge@users.noreply.local",
  };
  try {
    await git(worktreePath, ["read-tree", baseSha], { env });
    await git(worktreePath, ["add", "-A", "--", "."], { env });
    const tree = (await git(worktreePath, ["write-tree"], { env })).stdout.trim();
    return (await git(worktreePath, ["commit-tree", tree, "-p", baseSha, "-m", "ContextKM Agent Bridge review snapshot"], { env })).stdout.trim();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

export async function git(cwd: string, args: string[], options?: { env?: NodeJS.ProcessEnv; maxBuffer?: number }) {
  try {
    return await execFileAsync("git", args, {
      cwd,
      env: { ...process.env, ...(options?.env ?? {}) },
      maxBuffer: options?.maxBuffer ?? 50 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (error) {
    if (isCommandMissing(error)) {
      throw new GitError("GIT_NOT_AVAILABLE", "Git is not available on this machine.");
    }
    const details = commandErrorDetails(error);
    throw new GitError("GIT_COMMAND_FAILED", details);
  }
}

function parseNumstat(output: string): DiffFile[] {
  const fields = output.split("\0").filter(Boolean);
  const files: DiffFile[] = [];
  for (let index = 0; index < fields.length; ) {
    const header = fields[index++] ?? "";
    const parts = header.split("\t");
    const additions = parseStat(parts[0]);
    const removals = parseStat(parts[1]);
    if (parts.length >= 3) {
      const path = parts[2] ?? "";
      if (path) files.push({ path, type: fileType(undefined, additions, removals), additions, removals });
      continue;
    }
    const previousPath = fields[index++];
    const path = fields[index++];
    if (path) {
      files.push({ path, previousPath, type: fileType(previousPath, additions, removals), additions, removals });
    }
  }
  return files;
}

function parseStat(value: string | undefined): number {
  if (!value || value === "-") return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function fileType(previousPath: string | undefined, additions: number, removals: number): DiffFile["type"] {
  if (previousPath) return additions === 0 && removals === 0 ? "rename-pure" : "rename-changed";
  if (additions > 0 && removals === 0) return "new";
  if (additions === 0 && removals > 0) return "deleted";
  return "change";
}

function summarizeFiles(files: DiffFile[]): DiffSummary {
  return files.reduce(
    (summary, file) => ({
      files: summary.files + 1,
      additions: summary.additions + file.additions,
      removals: summary.removals + file.removals,
    }),
    { files: 0, additions: 0, removals: 0 },
  );
}

function truncateUtf8(value: string, maxBytes: number): string {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.byteLength <= maxBytes) return value;
  return `${buffer.subarray(0, maxBytes).toString("utf8")}\n\n[patch truncated at ${maxBytes} bytes]`;
}

function isCommandMissing(error: unknown): boolean {
  return Boolean(typeof error === "object" && error && "code" in error && error.code === "ENOENT");
}

function commandErrorDetails(error: unknown): string {
  if (typeof error === "object" && error) {
    const maybe = error as { stderr?: unknown; stdout?: unknown; message?: unknown };
    return String(maybe.stderr || maybe.stdout || maybe.message || error).trim();
  }
  return String(error);
}
