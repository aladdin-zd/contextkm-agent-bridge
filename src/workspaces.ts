import { opendir, readFile, stat } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { AccessDeniedError, assertAllowedPath, isPathInsideRoot, resolveAllowedPath } from "./paths.js";
import type { AppConfig } from "./config.js";
import type { BridgePrincipal, FolderPermissionRecord, WorkspaceRecord } from "./types.js";
import { CodexBridgeStore } from "./db.js";

const CONTEXT_FILE_NAMES = new Set(["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]);
const SKIPPED_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", ".cache", ".codexbridge"]);

export type OpenWorkspaceResult = {
  workspace: WorkspaceRecord;
  permission: FolderPermissionRecord;
  agentsFiles: Array<{ path: string; content: string }>;
  availableAgentsFiles: Array<{ path: string }>;
};

export class WorkspaceService {
  constructor(
    private readonly config: AppConfig,
    private readonly store: CodexBridgeStore,
  ) {}

  async openWorkspace(path: string, principal?: Partial<BridgePrincipal>): Promise<OpenWorkspaceResult> {
    const root = assertAllowedPath(path, this.config.allowedRoots);
    const permission = this.requireFolderPermission(root, "view");
    const rootStats = await stat(root).catch(() => undefined);
    if (!rootStats?.isDirectory()) throw new Error(`Workspace root must be a directory: ${path}`);
    const workspace = this.store.createWorkspace(root, principal);
    const agentsFiles = await this.loadRootAgentsFiles(root);
    const availableAgentsFiles = await this.findAvailableAgentsFiles(root, agentsFiles.map((file) => file.path));
    return { workspace, permission, agentsFiles, availableAgentsFiles };
  }

  getWorkspace(workspaceId: string): WorkspaceRecord {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) throw new Error(`Unknown workspaceId: ${workspaceId}`);
    assertAllowedPath(workspace.root, this.config.allowedRoots);
    return workspace;
  }

  resolveWorkspacePath(workspace: WorkspaceRecord, inputPath: string): string {
    const resolved = resolveAllowedPath(inputPath, workspace.root, [workspace.root]);
    if (!isPathInsideRoot(resolved, workspace.root)) throw new Error(`Path is outside workspace: ${inputPath}`);
    return resolved;
  }

  requireFolderPermission(path: string, capability: "view" | "edit" | "delete"): FolderPermissionRecord {
    const resolved = assertAllowedPath(path, this.config.allowedRoots);
    const permission = this.store.findFolderPermissionForPath(resolved);
    if (!permission) {
      throw new AccessDeniedError(`Folder is not exposed to GPT: ${path}`);
    }
    if (capability === "view" && !permission.canView) {
      throw new AccessDeniedError(`Folder is not exposed for view access: ${path}`);
    }
    if (capability === "edit" && !permission.canEdit) {
      throw new AccessDeniedError(`Folder is not exposed for delegated edit tasks: ${path}`);
    }
    if (capability === "delete" && !permission.canDelete) {
      throw new AccessDeniedError(`Folder is not exposed for file deletion: ${path}`);
    }
    return permission;
  }

  formatWorkspacePath(path: string, root: string): string {
    const rel = relative(root, path);
    if (rel === "" || rel === ".." || rel.startsWith("..") || rel.includes(`..${sep}`)) {
      return path.split(sep).join("/");
    }
    return rel.split(sep).join("/");
  }

  private async loadRootAgentsFiles(root: string): Promise<Array<{ path: string; content: string }>> {
    const files: Array<{ path: string; content: string }> = [];
    for (const name of CONTEXT_FILE_NAMES) {
      const path = join(root, name);
      if (dirname(path) !== root) continue;
      const content = await readFile(path, "utf8").catch(() => undefined);
      if (content !== undefined) files.push({ path, content });
    }
    return files;
  }

  private async findAvailableAgentsFiles(root: string, loaded: string[]): Promise<Array<{ path: string }>> {
    const loadedSet = new Set(loaded);
    const discovered: Array<{ path: string }> = [];
    await walk(root, async (path, name) => {
      if (!CONTEXT_FILE_NAMES.has(name)) return;
      if (!loadedSet.has(path)) discovered.push({ path });
    });
    return discovered.sort((a, b) => a.path.localeCompare(b.path));
  }
}

async function walk(directory: string, visit: (path: string, name: string) => Promise<void>): Promise<void> {
  const entries = await opendir(directory).catch(() => undefined);
  if (!entries) return;
  for await (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) await walk(path, visit);
      continue;
    }
    if (entry.isFile()) await visit(path, entry.name);
  }
}
