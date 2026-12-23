import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AppConfig } from "./config.js";
import { CodexBridgeStore } from "./db.js";
import { createLocalPublicToolExecutor } from "./public_tools.js";
import { MockRunnerAdapter } from "./runner.js";
import { LOCAL_APPROVAL_FLAG } from "./runtime_flags.js";
import { DEFAULT_SECRET_PATH_DENYLIST } from "./security.js";
import { TaskService } from "./tasks.js";
import { WorkspaceService } from "./workspaces.js";

const execFileAsync = promisify(execFile);

test("mock delegated task reaches review and exposes a diff", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-repo-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "codexbridge-worktrees-"));
  await writeFile(join(root, "README.md"), "# Demo\n", "utf8");
  await git(root, ["init"]);
  await git(root, ["add", "README.md"]);
  await git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial"]);

  const config = testConfig(root, stateDir, worktreeRoot);
  const store = new CodexBridgeStore(stateDir);
  const workspaces = new WorkspaceService(config, store);
  const tasks = new TaskService(config, store, workspaces, new MockRunnerAdapter());
  store.upsertFolderPermission({ path: root, canView: true, canEdit: true, canDelete: false });

  const opened = await workspaces.openWorkspace(root);
  const created = await tasks.createTask({
    workspaceId: opened.workspace.id,
    prompt: "write a tiny marker file",
  });

  let task = created;
  for (let i = 0; i < 20 && task.state === "running"; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    task = await tasks.getTask(created.id);
  }

  assert.equal(task.state, "needs_review");
  const diff = await tasks.showChanges(task.id);
  assert.equal(diff.summary.files, 1);
  assert.match(diff.patch, /contextkm-agent-bridge-mock-output.txt/);

  store.close();
});

test("reviewed task changes can be applied back to the source checkout", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-repo-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "codexbridge-worktrees-"));
  await writeFile(join(root, "README.md"), "# Demo\n", "utf8");
  await git(root, ["init"]);
  await git(root, ["add", "README.md"]);
  await git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial"]);

  const config = testConfig(root, stateDir, worktreeRoot);
  const store = new CodexBridgeStore(stateDir);
  const workspaces = new WorkspaceService(config, store);
  const tasks = new TaskService(config, store, workspaces, new MockRunnerAdapter());
  store.upsertFolderPermission({ path: root, canView: true, canEdit: true, canDelete: false });

  const opened = await workspaces.openWorkspace(root);
  const created = await tasks.createTask({
    workspaceId: opened.workspace.id,
    prompt: "write a source-visible marker",
  });

  let task = created;
  for (let i = 0; i < 20 && task.state === "running"; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    task = await tasks.getTask(created.id);
  }
  assert.equal(task.state, "needs_review");

  const applied = await tasks.applyChangesToSource(task.id);
  assert.equal(applied.task.state, "approved");
  assert.equal(applied.summary.files, 1);
  const sourceContent = await readFile(join(root, "contextkm-agent-bridge-mock-output.txt"), "utf8");
  assert.match(sourceContent, /write a source-visible marker/);

  store.close();
});

test("task waits for local approval before runner starts", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-repo-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "codexbridge-worktrees-"));
  await writeFile(join(root, "README.md"), "# Demo\n", "utf8");
  await git(root, ["init"]);
  await git(root, ["add", "README.md"]);
  await git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial"]);

  const config = { ...testConfig(root, stateDir, worktreeRoot), requireLocalApproval: true };
  const store = new CodexBridgeStore(stateDir);
  const workspaces = new WorkspaceService(config, store);
  const tasks = new TaskService(config, store, workspaces, new MockRunnerAdapter());
  store.upsertFolderPermission({ path: root, canView: true, canEdit: true, canDelete: false });
  const opened = await workspaces.openWorkspace(root);

  const created = await tasks.createTask({
    workspaceId: opened.workspace.id,
    prompt: "write after local approval",
  });
  assert.equal(created.state, "awaiting_local_approval");

  let task = await tasks.approveLocalTask(created.id);
  for (let i = 0; i < 20 && task.state === "running"; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    task = await tasks.getTask(created.id);
  }
  assert.equal(task.state, "needs_review");

  store.close();
});

test("runtime approval mode can auto-start tasks without local approval", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-repo-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "codexbridge-worktrees-"));
  await writeFile(join(root, "README.md"), "# Demo\n", "utf8");
  await git(root, ["init"]);
  await git(root, ["add", "README.md"]);
  await git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial"]);

  const config = { ...testConfig(root, stateDir, worktreeRoot), requireLocalApproval: true };
  const store = new CodexBridgeStore(stateDir);
  const workspaces = new WorkspaceService(config, store);
  const tasks = new TaskService(config, store, workspaces, new MockRunnerAdapter());
  store.upsertFolderPermission({ path: root, canView: true, canEdit: true, canDelete: false });
  store.setSecurityFlag(LOCAL_APPROVAL_FLAG, "0");
  const opened = await workspaces.openWorkspace(root);

  const created = await tasks.createTask({
    workspaceId: opened.workspace.id,
    prompt: "auto-start marker",
  });
  assert.equal(created.state, "running");

  let task = created;
  for (let i = 0; i < 20 && task.state === "running"; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    task = await tasks.getTask(created.id);
  }
  assert.equal(task.state, "needs_review");

  store.close();
});

test("public read-only tools deny secret paths and redact returned text", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-root-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "codexbridge-worktrees-"));
  await writeFile(join(root, ".env"), "OPENAI_API_KEY=sk-proj-secretsecretsecretsecret\n", "utf8");
  await writeFile(join(root, "notes.txt"), "hello password=supersecret12345\n", "utf8");

  const config = testConfig(root, stateDir, worktreeRoot);
  const store = new CodexBridgeStore(stateDir);
  const workspaces = new WorkspaceService(config, store);
  const tasks = new TaskService(config, store, workspaces, new MockRunnerAdapter());
  const executor = createLocalPublicToolExecutor({ config, workspaces, tasks });
  store.upsertFolderPermission({ path: root, canView: true, canEdit: false, canDelete: false });
  const opened = await workspaces.openWorkspace(root);
  const workspaceId = opened.workspace.id;

  await assert.rejects(
    () => executor.execute("read", { workspaceId, path: ".env" }),
    /secret path policy/,
  );
  const glob = await executor.execute("glob", { workspaceId, pattern: "*" }) as { files: string[] };
  assert.deepEqual(glob.files, ["notes.txt"]);
  const read = await executor.execute("read", { workspaceId, path: "notes.txt" }) as { content: string };
  assert.match(read.content, /\[REDACTED_SECRET\]/);
  assert.doesNotMatch(read.content, /supersecret12345/);

  store.close();
});

test("folder permissions gate workspace exposure and delegated edit tasks", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-root-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "codexbridge-worktrees-"));
  await writeFile(join(root, "README.md"), "# Demo\n", "utf8");
  await git(root, ["init"]);
  await git(root, ["add", "README.md"]);
  await git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial"]);

  const config = testConfig(root, stateDir, worktreeRoot);
  const store = new CodexBridgeStore(stateDir);
  const workspaces = new WorkspaceService(config, store);
  const tasks = new TaskService(config, store, workspaces, new MockRunnerAdapter());

  await assert.rejects(
    () => workspaces.openWorkspace(root),
    /not exposed to GPT/,
  );

  store.upsertFolderPermission({ path: root, label: "view only", canView: true, canEdit: false, canDelete: false });
  const opened = await workspaces.openWorkspace(root);
  await assert.rejects(
    () => tasks.createTask({ workspaceId: opened.workspace.id, prompt: "try to edit" }),
    /not exposed for delegated edit tasks/,
  );

  const updated = store.upsertFolderPermission({
    path: root,
    label: "edit allowed",
    canView: true,
    canEdit: true,
    canDelete: false,
  });
  assert.equal(updated.canView, true);
  assert.equal(updated.canEdit, true);
  assert.equal(updated.canDelete, false);

  const created = await tasks.createTask({ workspaceId: opened.workspace.id, prompt: "write a marker" });
  assert.equal(created.runnerKind, "mock");

  store.close();
});

function testConfig(root: string, stateDir: string, worktreeRoot: string): AppConfig {
  return {
    appName: "ContextKM Agent Bridge",
    appSlug: "contextkm-agent-bridge",
    appDescription: "Delegate coding tasks from ChatGPT to a local Codex runner.",
    privacyPolicyUrl: "https://contextkm.com/privacy-agent-bridge",
    supportUrl: "https://contextkm.com",
    host: "127.0.0.1",
    port: 7677,
    publicBaseUrl: "http://127.0.0.1:7677",
    allowedHosts: ["127.0.0.1", "localhost"],
    allowedRoots: [root],
    configDir: stateDir,
    stateDir,
    worktreeRoot,
    authMode: "oauth",
    ownerToken: "1234567890123456",
    accessTokenTtlSeconds: 3600,
    refreshTokenTtlSeconds: 3600,
    scopes: ["codexbridge"],
    oauthResourceAliases: [],
    trustTunnelMcp: false,
    allowedRedirectHosts: ["localhost", "127.0.0.1"],
    runner: "mock",
    codexCommand: "codex",
    codexArgs: ["exec", "{{prompt}}"],
    publicReviewMode: false,
    sessionMcpEnabled: true,
    directFileToolsEnabled: false,
    shellToolEnabled: false,
    bridgeMode: "local",
    relayRequestTimeoutMs: 120_000,
    relayPollTimeoutMs: 25_000,
    maxRelayJobAgeMs: 300_000,
    requireLocalApproval: false,
    secretPathDenylist: DEFAULT_SECRET_PATH_DENYLIST,
    maxTaskRuntimeMs: 120_000,
    maxTaskLogBytes: 128_000,
    maxPatchBytes: 250_000,
    maxShellRuntimeMs: 120_000,
    maxShellOutputBytes: 200_000,
    maxFollowupRounds: 3,
    allowAdministratorAgent: false,
    logRequests: false,
  };
}

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd, windowsHide: true });
}
