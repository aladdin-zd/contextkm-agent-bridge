import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppConfig, GoogleClientsMode } from "./config.js";
import { createServer } from "./server.js";
import { DEFAULT_SECRET_PATH_DENYLIST } from "./security.js";
import { freePort } from "./testing/free_port.js";

const GEMINI_REDIRECT = "https://oauth-redirect.googleusercontent.com/r/test-gemini-app";
const CHATGPT_REDIRECT = "https://chatgpt.com/aip/oauth/callback";
const OWNER_TOKEN = "1234567890123456";
const WRITE_TOOLS = ["create_task", "replace_in_file", "write_file", "run_shell", "apply_task_changes", "approve_followup", "cancel_task"];

async function makeConfig(googleClients?: GoogleClientsMode): Promise<AppConfig> {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-root-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "codexbridge-worktrees-"));
  return {
    appName: "ContextKM Agent Bridge",
    appSlug: "contextkm-agent-bridge",
    appDescription: "test",
    privacyPolicyUrl: "https://contextkm.com/privacy-agent-bridge",
    supportUrl: "https://contextkm.com",
    publicReviewMode: false,
    sessionMcpEnabled: true,
    directFileToolsEnabled: true,
    shellToolEnabled: true,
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
    host: "127.0.0.1",
    port: 0,
    publicBaseUrl: "http://127.0.0.1:7677",
    allowedHosts: ["127.0.0.1", "localhost"],
    allowedRoots: [root],
    configDir: stateDir,
    stateDir,
    worktreeRoot,
    authMode: "oauth",
    ownerToken: OWNER_TOKEN,
    accessTokenTtlSeconds: 3600,
    refreshTokenTtlSeconds: 3600,
    scopes: ["codexbridge"],
    oauthResourceAliases: [],
    trustTunnelMcp: false,
    // Deliberately without Google hosts: they must be added by googleClients mode.
    allowedRedirectHosts: ["chatgpt.com", "localhost", "127.0.0.1"],
    ...(googleClients ? { googleClients } : {}),
    runner: "mock",
    codexCommand: "codex",
    codexArgs: ["exec", "{{prompt}}"],
    logRequests: false,
  };
}

async function withServer(config: AppConfig, fn: (base: string) => Promise<void>) {
  const { app, store } = createServer(config);
  const listener = app.listen(await freePort(), "127.0.0.1");
  try {
    await new Promise<void>((resolve) => listener.once("listening", resolve));
    const address = listener.address() as AddressInfo;
    await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    store.close();
    await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
  }
}

async function register(base: string, redirectUri: string, authMethod = "client_secret_post") {
  return fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Gemini",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: authMethod,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
}

/** Full OAuth flow without the RFC 8707 resource parameter, as Gemini custom apps may do. */
async function authorizeWithoutResource(base: string, redirectUri: string, authMethod?: string): Promise<string> {
  const registered = await register(base, redirectUri, authMethod);
  assert.equal(registered.status, 201);
  const client = (await registered.json()) as { client_id: string; client_secret?: string };
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const params = {
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
  };

  const prompt = await fetch(`${base}/authorize?${new URLSearchParams(params)}`);
  assert.equal(prompt.status, 200);
  const html = await prompt.text();
  assert.match(html, /name="resource" value="http:\/\/127\.0\.0\.1:7677\/mcp"/);

  const approved = await fetch(`${base}/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...params, owner_token: OWNER_TOKEN }),
    redirect: "manual",
  });
  assert.equal(approved.status, 302);
  const location = new URL(approved.headers.get("location") ?? "");
  assert.equal(`${location.origin}${location.pathname}`, redirectUri);
  assert.equal(location.searchParams.get("state"), "xyz");
  const code = location.searchParams.get("code");
  assert.ok(code);

  const token = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      client_id: client.client_id,
      ...(client.client_secret ? { client_secret: client.client_secret } : {}),
    }),
  });
  assert.equal(token.status, 200, await token.clone().text());
  const tokenBody = (await token.json()) as { access_token: string };
  return tokenBody.access_token;
}

async function mcpPost(base: string, accessToken: string, body: unknown, sessionId?: string) {
  return fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      authorization: `Bearer ${accessToken}`,
      "mcp-protocol-version": "2025-06-18",
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function rpcResult(response: Response): Promise<any> {
  const text = await response.text();
  const json = text.trimStart().startsWith("{")
    ? text
    : text.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("");
  return JSON.parse(json);
}

async function openSession(base: string, accessToken: string): Promise<string> {
  const init = await mcpPost(base, accessToken, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
  });
  assert.equal(init.status, 200);
  const sessionId = init.headers.get("mcp-session-id");
  assert.ok(sessionId);
  await init.text();
  await mcpPost(base, accessToken, { jsonrpc: "2.0", method: "notifications/initialized" }, sessionId);
  return sessionId;
}

async function listTools(base: string, accessToken: string): Promise<string[]> {
  const sessionId = await openSession(base, accessToken);
  const list = await mcpPost(base, accessToken, { jsonrpc: "2.0", id: 2, method: "tools/list" }, sessionId);
  assert.equal(list.status, 200);
  const body = await rpcResult(list);
  return (body.result.tools as { name: string }[]).map((tool) => tool.name);
}

const READ_TOOLS = ["get_task", "glob", "grep", "list_tasks", "ls", "open_workspace", "read", "read_task_log", "show_changes"];

test("gemini client authorizes without resource and gets read tools plus create_file", async () => {
  await withServer(await makeConfig(), async (base) => {
    const metadata = await fetch(`${base}/.well-known/oauth-authorization-server`);
    assert.equal(metadata.status, 200);
    const meta = (await metadata.json()) as { registration_endpoint?: string; response_types_supported: string[] };
    assert.ok(meta.registration_endpoint);
    assert.ok(meta.response_types_supported.includes("code"));

    const accessToken = await authorizeWithoutResource(base, GEMINI_REDIRECT);
    const tools = await listTools(base, accessToken);
    assert.deepEqual([...tools].sort(), [...READ_TOOLS, "create_file"].sort());
    for (const tool of WRITE_TOOLS) assert.ok(!tools.includes(tool), `${tool} must be hidden`);
    assert.ok(!tools.includes("send_codex_session_message"));
  });
});

test("googleClients read-only hides create_file too", async () => {
  await withServer(await makeConfig("read-only"), async (base) => {
    const accessToken = await authorizeWithoutResource(base, GEMINI_REDIRECT);
    const tools = await listTools(base, accessToken);
    assert.deepEqual([...tools].sort(), READ_TOOLS);
  });
});

test("chatgpt with write_file does not also get create_file (tool count limit)", async () => {
  await withServer(await makeConfig(), async (base) => {
    const accessToken = await authorizeWithoutResource(base, CHATGPT_REDIRECT, "none");
    const tools = await listTools(base, accessToken);
    assert.ok(tools.includes("write_file"));
    assert.ok(!tools.includes("create_file"));
  });
});

test("gemini read-only session rejects calls to write tools", async () => {
  await withServer(await makeConfig(), async (base) => {
    const accessToken = await authorizeWithoutResource(base, GEMINI_REDIRECT);
    const sessionId = await openSession(base, accessToken);
    const call = await mcpPost(
      base,
      accessToken,
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "write_file", arguments: { workspaceId: "x", path: "a.txt", content: "x" } } },
      sessionId,
    );
    const body = await rpcResult(call);
    const failed = body.error !== undefined || body.result?.isError === true;
    assert.ok(failed, JSON.stringify(body));
  });
});

test("chatgpt client keeps write tools while gemini is read-only", async () => {
  await withServer(await makeConfig(), async (base) => {
    const accessToken = await authorizeWithoutResource(base, CHATGPT_REDIRECT, "none");
    const tools = await listTools(base, accessToken);
    assert.ok(tools.includes("write_file"));
    assert.ok(tools.includes("run_shell"));
  });
});

test("googleClients full gives gemini the normal tool set", async () => {
  await withServer(await makeConfig("full"), async (base) => {
    const accessToken = await authorizeWithoutResource(base, GEMINI_REDIRECT);
    const tools = await listTools(base, accessToken);
    assert.ok(tools.includes("write_file"));
  });
});

test("googleClients off rejects gemini client registration", async () => {
  await withServer(await makeConfig("off"), async (base) => {
    const registered = await register(base, GEMINI_REDIRECT);
    assert.equal(registered.status, 400);
  });
});

test("mcp session cannot be reused with another client's token", async () => {
  await withServer(await makeConfig(), async (base) => {
    const chatgptToken = await authorizeWithoutResource(base, CHATGPT_REDIRECT, "none");
    const geminiToken = await authorizeWithoutResource(base, GEMINI_REDIRECT);
    const chatgptSession = await openSession(base, chatgptToken);
    const hijack = await mcpPost(base, geminiToken, { jsonrpc: "2.0", id: 9, method: "tools/list" }, chatgptSession);
    assert.equal(hijack.status, 403);
  });
});
