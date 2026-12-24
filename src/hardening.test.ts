import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { AppConfig } from "./config.js";
import { CodexBridgeStore } from "./db.js";
import { effectiveSessionMcpEnabled } from "./runtime_flags.js";
import { randomPairingCode, RelayBroker } from "./relay.js";
import { DEFAULT_SECRET_PATH_DENYLIST } from "./security.js";
import { createServer, idleSessionIds, sessionsOverLimit } from "./server.js";
import { freePort } from "./testing/free_port.js";
import { tempDir } from "./testing/temp_dir.js";

const REDIRECT = "https://chatgpt.com/aip/oauth/callback";
const RESOURCE = "http://127.0.0.1:7677/mcp";
const VERIFIER = "a-test-verifier-that-is-long-enough-for-pkce-0123456789";

async function relayConfig(overrides: Partial<AppConfig> = {}): Promise<AppConfig> {
  const stateDir = await tempDir("codexbridge-state-");
  return {
    appName: "ContextKM Agent Bridge",
    appSlug: "contextkm-agent-bridge",
    appDescription: "test",
    privacyPolicyUrl: "https://contextkm.com/privacy",
    supportUrl: "https://contextkm.com",
    publicReviewMode: true,
    sessionMcpEnabled: false,
    directFileToolsEnabled: true,
    shellToolEnabled: true,
    bridgeMode: "relay",
    relayRequestTimeoutMs: 5_000,
    relayPollTimeoutMs: 1_000,
    maxRelayJobAgeMs: 300_000,
    requireLocalApproval: true,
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
    allowedRoots: [stateDir],
    configDir: stateDir,
    stateDir,
    worktreeRoot: join(stateDir, "worktrees"),
    authMode: "oauth",
    ownerToken: "1234567890123456",
    accessTokenTtlSeconds: 3600,
    refreshTokenTtlSeconds: 7200,
    scopes: ["codexbridge"],
    oauthResourceAliases: [],
    trustTunnelMcp: false,
    allowedRedirectHosts: ["chatgpt.com"],
    runner: "mock",
    codexCommand: "codex",
    codexArgs: ["exec", "{{prompt}}"],
    logRequests: false,
    ...overrides,
  };
}

async function withRelay<T>(
  config: AppConfig,
  run: (base: string, store: ReturnType<typeof createServer>["store"]) => Promise<T>,
): Promise<T> {
  const { app, store } = createServer(config);
  const listener = app.listen(await freePort(), "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  try {
    return await run(`http://127.0.0.1:${(listener.address() as AddressInfo).port}`, store);
  } finally {
    listener.closeAllConnections();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    store.close();
  }
}

const json = (body: unknown, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
  body: JSON.stringify(body),
});

async function register(base: string): Promise<string> {
  const response = await fetch(
    `${base}/register`,
    json({ client_name: "ChatGPT", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
  );
  assert.equal(response.status, 201);
  return ((await response.json()) as { client_id: string }).client_id;
}

function authorize(base: string, clientId: string, pairingCode: string, headers: Record<string, string> = {}) {
  return fetch(`${base}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers,
    body: new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"),
      code_challenge_method: "S256",
      scope: "codexbridge",
      resource: RESOURCE,
      pairing_code: pairingCode,
    }),
  });
}

type Tokens = { access_token: string; refresh_token: string };

function token(base: string, fields: Record<string, string>) {
  return fetch(`${base}/token`, { method: "POST", body: new URLSearchParams(fields) });
}

function initialize(base: string, accessToken: string) {
  return fetch(
    `${base}/mcp`,
    json(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      },
      { authorization: `Bearer ${accessToken}` },
    ),
  );
}

async function connect(base: string, sharedClientId?: string): Promise<{ clientId: string; deviceId: string; tokens: Tokens }> {
  const pairing = (await (await fetch(`${base}/agent/pairing/start`, json({}))).json()) as {
    pairingCode: string;
    deviceId: string;
  };
  const clientId = sharedClientId ?? (await register(base));
  const approved = await authorize(base, clientId, pairing.pairingCode);
  assert.equal(approved.status, 302);
  const code = new URL(approved.headers.get("location") ?? "").searchParams.get("code") ?? "";
  const issued = await token(base, {
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    code_verifier: VERIFIER,
    redirect_uri: REDIRECT,
  });
  assert.equal(issued.status, 200);
  return { clientId, deviceId: pairing.deviceId, tokens: (await issued.json()) as Tokens };
}

test("AI connections survive a relay restart, and tokens are stored only as hashes", async () => {
  const config = await relayConfig();
  const { clientId, tokens } = await withRelay(config, async (base) => {
    const connected = await connect(base);
    const onDisk = Buffer.concat(
      await Promise.all(["", "-wal"].map((suffix) => readFile(join(config.stateDir, `codexbridge.sqlite${suffix}`)))),
    );
    assert.equal(onDisk.includes(connected.tokens.access_token), false);
    assert.equal(onDisk.includes(connected.tokens.refresh_token), false);
    return connected;
  });

  await withRelay(config, async (base) => {
    assert.equal((await initialize(base, tokens.access_token)).status, 200);
    // An access token is not a refresh token, and a refresh token is not an access token.
    assert.equal((await initialize(base, tokens.refresh_token)).status, 401);
    const refresh = { grant_type: "refresh_token", client_id: clientId };
    assert.equal((await token(base, { ...refresh, refresh_token: tokens.access_token })).status, 400);

    const refreshed = await token(base, { ...refresh, refresh_token: tokens.refresh_token });
    assert.equal(refreshed.status, 200);
    assert.equal((await initialize(base, ((await refreshed.json()) as Tokens).access_token)).status, 200);
    // Refresh tokens work once.
    assert.equal((await token(base, { ...refresh, refresh_token: tokens.refresh_token })).status, 400);
  });
});

test("revoking a device ends its AI connections", async () => {
  await withRelay(await relayConfig(), async (base, store) => {
    const { clientId, deviceId, tokens } = await connect(base);
    assert.equal((await initialize(base, tokens.access_token)).status, 200);
    store.updateDeviceStatus(deviceId, "revoked");
    assert.equal((await initialize(base, tokens.access_token)).status, 401);
    const refresh = { grant_type: "refresh_token", client_id: clientId, refresh_token: tokens.refresh_token };
    assert.equal((await token(base, refresh)).status, 400);
  });
});

test("guessing pairing codes is limited per visitor, not for everyone behind the CDN", async () => {
  await withRelay(await relayConfig({ clientIpHeader: "cf-connecting-ip" }), async (base) => {
    const clientId = await register(base);
    const guess = (ip: string) => authorize(base, clientId, "WRONGCDE", { "cf-connecting-ip": ip });
    for (let attempt = 0; attempt < 20; attempt += 1) assert.equal((await guess("203.0.113.7")).status, 401);
    assert.equal((await guess("203.0.113.7")).status, 429);
    assert.equal((await guess("198.51.100.9")).status, 401);
  });
});

test("the visitor IP header is ignored unless it is configured", async () => {
  await withRelay(await relayConfig(), async (base) => {
    const start = (ip: string) => fetch(`${base}/agent/pairing/start`, json({}, { "cf-connecting-ip": ip }));
    for (let i = 0; i < 10; i += 1) assert.equal((await start(`203.0.113.${i}`)).status, 200);
    assert.equal((await start("203.0.113.99")).status, 429);
  });
});

test("an empty owner password never approves a connection", async () => {
  await withRelay(await relayConfig({ ownerToken: undefined }), async (base) => {
    assert.equal((await authorize(base, await register(base), "")).status, 401);
  });
});

test("pairing codes are 8 unambiguous characters", () => {
  const codes = Array.from({ length: 500 }, randomPairingCode);
  for (const code of codes) assert.match(code, /^[2-9A-HJ-NP-Z]{8}$/);
  assert.equal(new Set(codes).size, codes.length);
});

test("one device cannot queue unlimited requests or polls", async () => {
  const broker = new RelayBroker(200);
  const busy = { userId: "u1", deviceId: "d1" };
  const queued = Array.from({ length: 32 }, () => broker.request(busy, "ls", {}).catch(() => undefined));
  await assert.rejects(broker.request(busy, "ls", {}), /Too many requests/);
  const other = broker.request({ userId: "u2", deviceId: "d2" }, "ls", {});
  await assert.rejects(other, /timed out/);
  await Promise.all(queued);

  const polls = Array.from({ length: 5 }, () => broker.poll(busy, 300));
  assert.equal(await polls[0], null);
  assert.equal(broker.stats().waitingPolls, 3);
  await Promise.all(polls);
});

test("a full relay refuses new devices and jobs, and has room again later", async () => {
  const broker = new RelayBroker(300, 2, 2);
  const device = (id: string) => ({ userId: id, deviceId: id });
  const polls = [broker.poll(device("a"), 200), broker.poll(device("b"), 200)];
  await assert.rejects(broker.poll(device("c"), 200), /relay is full/);
  await Promise.all(polls);
  assert.equal(await broker.poll(device("c"), 50), null);
  const jobs = ["a", "b"].map((id) => broker.request(device(id), "ls", {}).catch(() => undefined));
  await assert.rejects(broker.request(device("c"), "ls", {}), /relay is full/);
  await Promise.all(jobs);
});

test("a full relay answers agents with 503, and one device cannot flood it", async () => {
  await withRelay(await relayConfig({ maxConnectedDevices: 1 }), async (base, store) => {
    const agent = async () => {
      const started = (await (await fetch(`${base}/agent/pairing/start`, json({}))).json()) as {
        deviceId: string;
        deviceToken: string;
      };
      store.updateDeviceStatus(started.deviceId, "active");
      return { authorization: `Bearer ${started.deviceToken}` };
    };
    const [first, second] = [await agent(), await agent()];
    const waiting = fetch(`${base}/agent/poll`, json({ waitMs: 1000 }, first));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const refused = await fetch(`${base}/agent/poll`, json({}, second));
    assert.equal(refused.status, 503);
    assert.equal(refused.headers.get("retry-after"), "30");
    assert.equal((await waiting).status, 200);

    const status = (headers: Record<string, string>) => fetch(`${base}/agent/status`, { headers }).then((r) => r.status);
    for (let i = 0; i < 599; i += 1) assert.equal(await status(first), 200);
    assert.equal(await status(first), 429);
    assert.equal(await status(second), 200);
  });
});

test("tool calls are limited per device", async () => {
  await withRelay(await relayConfig(), async (base) => {
    const busy = await connect(base);
    const other = await connect(base);
    const session = (await initialize(base, busy.tokens.access_token)).headers.get("mcp-session-id") ?? "";
    for (let i = 0; i < 239; i += 1) assert.equal((await listTools(base, busy.tokens.access_token, session)).status, 200);
    assert.equal((await listTools(base, busy.tokens.access_token, session)).status, 429);
    assert.equal((await initialize(base, other.tokens.access_token)).status, 200);
  });
});

test("only sessions idle past the limit are expired", () => {
  const lastUsed = new Map([["old", 0], ["fresh", 900]]);
  assert.deepEqual(idleSessionIds(lastUsed, 1_000, 500), ["old"]);
});

function listTools(base: string, accessToken: string, sessionId: string) {
  return fetch(
    `${base}/mcp`,
    json(
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { authorization: `Bearer ${accessToken}`, "mcp-session-id": sessionId, "mcp-protocol-version": "2025-03-26" },
    ),
  );
}

test("a session cannot be used from another device, even with the same client id", async () => {
  await withRelay(await relayConfig(), async (base) => {
    const victim = await connect(base);
    const attacker = await connect(base, victim.clientId);
    const session = (await initialize(base, victim.tokens.access_token)).headers.get("mcp-session-id") ?? "";
    assert.equal((await listTools(base, victim.tokens.access_token, session)).status, 200);
    assert.equal((await listTools(base, attacker.tokens.access_token, session)).status, 403);
  });
});

test("one device cannot fill the relay with sessions or push out other people's", async () => {
  await withRelay(await relayConfig(), async (base) => {
    const other = await connect(base);
    const otherSession = (await initialize(base, other.tokens.access_token)).headers.get("mcp-session-id") ?? "";
    const { tokens } = await connect(base);
    const sessions: string[] = [];
    for (let i = 0; i < 60; i += 1) {
      const response = await initialize(base, tokens.access_token);
      assert.equal(response.status, 200);
      sessions.push(response.headers.get("mcp-session-id") ?? "");
      await response.text();
    }
    assert.equal((await initialize(base, tokens.access_token)).status, 429);
    const open = await Promise.all(sessions.map(async (id) => (await listTools(base, tokens.access_token, id)).status));
    assert.deepEqual(open, [...Array(44).fill(404), ...Array(16).fill(200)]);
    assert.equal((await listTools(base, other.tokens.access_token, otherSession)).status, 200);
  });
});

test("the total session limit closes the least recently used ones", () => {
  const sessions = ["a", "b", "c"].map((id, i) => ({ id, owner: id, usedAt: i === 0 ? 9 : 1 }));
  assert.deepEqual(sessionsOverLimit(sessions, 16, 2), ["b"]);
});

test("strangers cannot store clients without registering, or store large ones", async () => {
  await withRelay(await relayConfig(), async (base, store) => {
    const id = "codexbridge-00000000-0000-4000-8000-000000000001";
    assert.equal((await authorize(base, id, "WRONGCDE")).status, 400);
    assert.equal(store.getOAuthClient(id), undefined);
    const large = { client_name: "x".repeat(5000), redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" };
    assert.equal((await fetch(`${base}/register`, json(large))).status, 400);
    const started = await fetch(`${base}/agent/pairing/start`, json({ deviceName: "n".repeat(5000) }));
    const { deviceId } = (await started.json()) as { deviceId: string };
    assert.equal(store.getDevice(deviceId)?.name?.length, 80);
  });
});

test("the clean-up removes unfinished pairings and keeps paired devices", async () => {
  await withRelay(await relayConfig(), async (base, store) => {
    const paired = await connect(base);
    const unusedClient = await register(base);
    const pending = (await (await fetch(`${base}/agent/pairing/start`, json({}))).json()) as { deviceId: string };
    store.purgeAbandoned();
    assert.ok(store.getDevice(pending.deviceId));
    store.purgeAbandoned(new Date(Date.now() + 60_000).toISOString());
    assert.equal(store.getDevice(pending.deviceId), undefined);
    assert.equal(store.getOAuthClient(unusedClient), undefined);
    assert.ok(store.getDevice(paired.deviceId));
    assert.ok(store.getOAuthClient(paired.clientId));
    assert.equal((await initialize(base, paired.tokens.access_token)).status, 200);
  });
});

test("a relay never offers tools that act on its own machine", async () => {
  const config = await relayConfig({ sessionMcpEnabled: true });
  const store = new CodexBridgeStore(config.stateDir);
  assert.equal(effectiveSessionMcpEnabled(config, store), false);
  store.close();
});
