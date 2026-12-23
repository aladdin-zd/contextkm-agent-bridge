import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "./config.js";
import { CodexSessionService, defaultResumeArgs } from "./codex_sessions.js";
import { CodexBridgeStore } from "./db.js";
import { DEFAULT_SECRET_PATH_DENYLIST } from "./security.js";

const SESSION_ID = "019eda3e-3529-75b0-81bb-d7eda1fa4f1e";

test("default Codex resume command keeps exec options before resume subcommand", () => {
  const args = defaultResumeArgs({
    sessionId: SESSION_ID,
    prompt: "continue",
  } as Parameters<typeof defaultResumeArgs>[0]);
  assert.deepEqual(args, [
    "--ask-for-approval",
    "never",
    "exec",
    "--sandbox",
    "workspace-write",
    "resume",
    SESSION_ID,
    "continue",
  ]);
});

test("approved Codex session reads only redacted visible turns", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-root-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const codexHome = await mkdtemp(join(tmpdir(), "codexbridge-codex-home-"));
  await writeFixtureSession(codexHome, root, SESSION_ID);
  const store = new CodexBridgeStore(stateDir);
  const service = new CodexSessionService(testConfig(root, stateDir), store, { codexHome });

  const approved = await service.approveSession(SESSION_ID);
  assert.equal(approved.sessionId, SESSION_ID);

  const preview = await service.readSession({ sessionId: SESSION_ID, maxTurns: 10 });
  const text = JSON.stringify(preview.turns);
  assert.match(text, /hello/);
  assert.match(text, /answer/);
  assert.match(text, /\[redacted-openai-key\]/);
  assert.doesNotMatch(text, /developer secret/);
  assert.doesNotMatch(text, /encrypted_content/);
  assert.doesNotMatch(text, /tool output/);
  assert.equal(preview.omitted.systemDeveloper > 0, true);
  assert.equal(preview.omitted.reasoning, 1);
  assert.equal(preview.omitted.toolOutput, 1);

  store.close();
});

test("unapproved Codex sessions are denied through approved read path", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-root-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const codexHome = await mkdtemp(join(tmpdir(), "codexbridge-codex-home-"));
  await writeFixtureSession(codexHome, root, SESSION_ID);
  const store = new CodexBridgeStore(stateDir);
  const service = new CodexSessionService(testConfig(root, stateDir), store, { codexHome });

  await assert.rejects(
    () => service.readSession({ sessionId: SESSION_ID }),
    /not approved/,
  );
  assert.deepEqual(await service.listApprovedSessions(), []);

  store.close();
});

test("Codex session approval rejects cwd outside allowed roots", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-root-"));
  const outside = await mkdtemp(join(tmpdir(), "codexbridge-outside-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const codexHome = await mkdtemp(join(tmpdir(), "codexbridge-codex-home-"));
  await writeFixtureSession(codexHome, outside, SESSION_ID);
  const store = new CodexBridgeStore(stateDir);
  const service = new CodexSessionService(testConfig(root, stateDir), store, { codexHome });

  await assert.rejects(
    () => service.approveSession(SESSION_ID),
    /outside allowed roots/,
  );

  store.close();
});

test("Codex session approval allows managed worktree cwd", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-root-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const codexHome = await mkdtemp(join(tmpdir(), "codexbridge-codex-home-"));
  const config = testConfig(root, stateDir);
  const worktreeCwd = join(config.worktreeRoot, "repo-task-worktree");
  await writeFixtureSession(codexHome, worktreeCwd, SESSION_ID);
  const store = new CodexBridgeStore(stateDir);
  const service = new CodexSessionService(config, store, { codexHome });

  const approved = await service.approveSession(SESSION_ID);

  assert.equal(approved.sessionId, SESSION_ID);
  assert.equal(approved.cwd, worktreeCwd);

  store.close();
});

test("Codex session continuation run uses fake resume command and reaches review", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-root-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const codexHome = await mkdtemp(join(tmpdir(), "codexbridge-codex-home-"));
  await writeFixtureSession(codexHome, root, SESSION_ID);
  const fakeRunner = join(stateDir, "fake-codex.cjs");
  await writeFile(
    fakeRunner,
    "console.log('fake resume ' + process.argv.slice(2).join(' '));\n",
    "utf8",
  );
  const store = new CodexBridgeStore(stateDir);
  const service = new CodexSessionService(testConfig(root, stateDir), store, {
    codexHome,
    codexCommand: process.execPath,
    resumeArgsBuilder: (run) => [fakeRunner, run.sessionId, run.prompt],
  });

  await service.approveSession(SESSION_ID);
  const created = await service.sendMessage({ sessionId: SESSION_ID, prompt: "continue exact session" });
  let run = created;
  for (let i = 0; i < 400 && run.state === "running"; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    run = await service.getRun(created.id);
  }

  assert.equal(run.state, "needs_review");
  assert.match(await service.readRunLog(run.id), /fake resume/);
  assert.match(run.runnerCommand, /fake-codex\.cjs/);

  store.close();
});

async function writeFixtureSession(codexHome: string, cwd: string, sessionId: string): Promise<void> {
  await mkdir(join(codexHome, "sessions", "2026", "06", "18"), { recursive: true });
  await writeFile(
    join(codexHome, "session_index.jsonl"),
    `${JSON.stringify({ id: sessionId, thread_name: "Fixture thread", updated_at: "2026-06-18T10:00:00.000Z" })}\n`,
    "utf8",
  );
  const rolloutPath = join(codexHome, "sessions", "2026", "06", "18", `rollout-fixture-${sessionId}.jsonl`);
  const lines = [
    {
      timestamp: "2026-06-18T10:00:00.000Z",
      type: "session_meta",
      payload: { id: sessionId, cwd, base_instructions: { text: "hidden base" } },
    },
    {
      timestamp: "2026-06-18T10:00:01.000Z",
      type: "response_item",
      payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "developer secret" }] },
    },
    {
      timestamp: "2026-06-18T10:00:02.000Z",
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hello sk-testsecret123456789012345" }] },
    },
    {
      timestamp: "2026-06-18T10:00:03.000Z",
      type: "response_item",
      payload: { type: "reasoning", encrypted_content: "ciphertext" },
    },
    {
      timestamp: "2026-06-18T10:00:04.000Z",
      type: "response_item",
      payload: { type: "function_call_output", output: "tool output should be hidden" },
    },
    {
      timestamp: "2026-06-18T10:00:05.000Z",
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "answer owner_token=supersecret" }] },
    },
  ];
  await writeFile(rolloutPath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
}

function testConfig(root: string, stateDir: string): AppConfig {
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
    worktreeRoot: join(stateDir, "worktrees"),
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
