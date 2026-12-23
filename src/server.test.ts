import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "./config.js";
import { createServer } from "./server.js";
import { DEFAULT_SECRET_PATH_DENYLIST } from "./security.js";
import { SESSION_MCP_FLAG } from "./runtime_flags.js";
import { freePort } from "./testing/free_port.js";

const appDefaults = {
  appName: "ContextKM Agent Bridge",
  appSlug: "contextkm-agent-bridge",
  appDescription: "Delegate coding tasks from ChatGPT to a local Codex runner.",
  privacyPolicyUrl: "https://contextkm.com/privacy-agent-bridge",
  supportUrl: "https://contextkm.com",
  publicReviewMode: false,
  sessionMcpEnabled: true,
  directFileToolsEnabled: false,
  shellToolEnabled: false,
  bridgeMode: "local" as const,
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
};

test("tunnel auth mode accepts MCP initialize without bearer token", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-root-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "codexbridge-worktrees-"));
  const config: AppConfig = {
    ...appDefaults,
    host: "127.0.0.1",
    port: 0,
    publicBaseUrl: "http://127.0.0.1:7677",
    allowedHosts: ["127.0.0.1", "localhost"],
    allowedRoots: [root],
    configDir: stateDir,
    stateDir,
    worktreeRoot,
    authMode: "tunnel",
    accessTokenTtlSeconds: 3600,
    refreshTokenTtlSeconds: 3600,
    scopes: ["codexbridge"],
    oauthResourceAliases: [],
    trustTunnelMcp: false,
    allowedRedirectHosts: ["localhost", "127.0.0.1"],
    runner: "mock",
    codexCommand: "codex",
    codexArgs: ["exec", "{{prompt}}"],
    logRequests: false,
  };
  const { app, store } = createServer(config);
  const listener = app.listen(await freePort(), "127.0.0.1");

  try {
    await new Promise<void>((resolve) => listener.once("listening", resolve));
    const address = listener.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "0.0.0" },
        },
      }),
    });

    assert.equal(response.status, 200);
    assert.match(await response.text(), /ContextKM Agent Bridge MCP/);

    const metadata = await fetch(`http://127.0.0.1:${address.port}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(metadata.status, 200);
    assert.deepEqual(await metadata.json(), {
      resource: "http://127.0.0.1:7677/mcp",
      scopes_supported: ["codexbridge"],
      resource_name: "ContextKM Agent Bridge",
    });
  } finally {
    store.close();
    await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
  }
});

test("oauth accepts configured tunnel resource alias during authorization", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-root-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "codexbridge-worktrees-"));
  const tunnelResource = "https://tunnel-service.gateway.unified-0.internal.api.openai.org/v1/mcp/tunnel_test";
  const config: AppConfig = {
    ...appDefaults,
    host: "127.0.0.1",
    port: 0,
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
    oauthResourceAliases: [tunnelResource],
    trustTunnelMcp: false,
    allowedRedirectHosts: ["chatgpt.com", "localhost", "127.0.0.1"],
    runner: "mock",
    codexCommand: "codex",
    codexArgs: ["exec", "{{prompt}}"],
    logRequests: false,
  };
  const { app, store } = createServer(config);
  const listener = app.listen(await freePort(), "127.0.0.1");

  try {
    await new Promise<void>((resolve) => listener.once("listening", resolve));
    const address = listener.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const registered = await fetch(`${base}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "ChatGPT",
        redirect_uris: ["https://chatgpt.com/aip/oauth/callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    assert.equal(registered.status, 201);
    const client = (await registered.json()) as { client_id: string };
    const authorize = new URL(`${base}/authorize`);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", client.client_id);
    authorize.searchParams.set("redirect_uri", "https://chatgpt.com/aip/oauth/callback");
    authorize.searchParams.set("code_challenge", "abc");
    authorize.searchParams.set("code_challenge_method", "S256");
    authorize.searchParams.set("scope", "codexbridge");
    authorize.searchParams.set("resource", tunnelResource);

    const response = await fetch(authorize);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /Connect ContextKM Agent Bridge/);
    assert.match(html, /codexbridge agent --relay-url https:\/\/tunnel-service\.gateway\.unified-0\.internal\.api\.openai\.org/);
    assert.match(html, /Owner password.*server admin only/s);
  } finally {
    store.close();
    await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
  }
});

test("oauth recovers cached legacy codexbridge client ids", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-root-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "codexbridge-worktrees-"));
  const config: AppConfig = {
    ...appDefaults,
    host: "127.0.0.1",
    port: 0,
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
    allowedRedirectHosts: ["chatgpt.com", "localhost", "127.0.0.1"],
    runner: "mock",
    codexCommand: "codex",
    codexArgs: ["exec", "{{prompt}}"],
    logRequests: false,
  };
  const { app, store } = createServer(config);
  const listener = app.listen(await freePort(), "127.0.0.1");

  try {
    await new Promise<void>((resolve) => listener.once("listening", resolve));
    const address = listener.address() as AddressInfo;
    const authorize = new URL(`http://127.0.0.1:${address.port}/authorize`);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", "codexbridge-00000000-0000-4000-8000-000000000001");
    authorize.searchParams.set("redirect_uri", "https://chatgpt.com/aip/oauth/callback");
    authorize.searchParams.set("code_challenge", "abc");
    authorize.searchParams.set("code_challenge_method", "S256");
    authorize.searchParams.set("scope", "codexbridge");
    authorize.searchParams.set("resource", "http://127.0.0.1:7677/mcp");

    const response = await fetch(authorize);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /Connect ContextKM Agent Bridge/);
    assert.match(html, /codexbridge agent --relay-url http:\/\/127.0.0.1:7677/);
    assert.match(html, /Owner password.*server admin only/s);
  } finally {
    store.close();
    await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
  }
});

test("relay device pairing activates through OAuth approval", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-root-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "codexbridge-worktrees-"));
  const config: AppConfig = {
    ...appDefaults,
    bridgeMode: "relay",
    host: "127.0.0.1",
    port: 0,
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
    allowedRedirectHosts: ["chatgpt.com", "localhost", "127.0.0.1"],
    runner: "mock",
    codexCommand: "codex",
    codexArgs: ["exec", "{{prompt}}"],
    logRequests: false,
  };
  const { app, store } = createServer(config);
  const listener = app.listen(await freePort(), "127.0.0.1");

  try {
    await new Promise<void>((resolve) => listener.once("listening", resolve));
    const address = listener.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const pairing = await fetch(`${base}/agent/pairing/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceName: "test-device" }),
    });
    assert.equal(pairing.status, 200);
    const pairingBody = (await pairing.json()) as {
      pairingCode: string;
      deviceToken: string;
      deviceId: string;
      resource: string;
    };
    assert.equal(pairingBody.resource, "http://127.0.0.1:7677/mcp");

    const pendingPoll = await fetch(`${base}/agent/poll`, {
      method: "POST",
      headers: { authorization: `Bearer ${pairingBody.deviceToken}`, "content-type": "application/json" },
      body: JSON.stringify({ waitMs: 1 }),
    });
    assert.equal(pendingPoll.status, 403);

    const registered = await fetch(`${base}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "ChatGPT",
        redirect_uris: ["https://chatgpt.com/aip/oauth/callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    assert.equal(registered.status, 201);
    const client = (await registered.json()) as { client_id: string };
    const body = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: "https://chatgpt.com/aip/oauth/callback",
      code_challenge: "abc",
      code_challenge_method: "S256",
      scope: "codexbridge",
      resource: "http://127.0.0.1:7677/mcp",
      pairing_code: pairingBody.pairingCode,
    });
    const approved = await fetch(`${base}/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
      redirect: "manual",
    });
    assert.equal(approved.status, 302);

    const status = await fetch(`${base}/agent/status`, {
      headers: { authorization: `Bearer ${pairingBody.deviceToken}` },
    });
    assert.equal(status.status, 200);
    const statusBody = (await status.json()) as { device: { status: string } };
    assert.equal(statusBody.device.status, "active");

    const reconnect = await fetch(`${base}/agent/pairing/reconnect`, {
      method: "POST",
      headers: { authorization: `Bearer ${pairingBody.deviceToken}`, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(reconnect.status, 200);
    const reconnectBody = (await reconnect.json()) as {
      pairingCode: string;
      deviceId: string;
      resource: string;
    };
    assert.equal(reconnectBody.deviceId, pairingBody.deviceId);
    assert.equal(reconnectBody.resource, "http://127.0.0.1:7677/mcp");

    const reconnectApproval = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: "https://chatgpt.com/aip/oauth/callback",
      code_challenge: "def",
      code_challenge_method: "S256",
      scope: "codexbridge",
      resource: "http://127.0.0.1:7677/mcp",
      pairing_code: reconnectBody.pairingCode,
    });
    const reconnectApproved = await fetch(`${base}/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: reconnectApproval,
      redirect: "manual",
    });
    assert.equal(reconnectApproved.status, 302);

    const reusedApproval = await fetch(`${base}/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: reconnectApproval,
      redirect: "manual",
    });
    assert.equal(reusedApproval.status, 401);
    const reusedHtml = await reusedApproval.text();
    assert.match(reusedHtml, /Pairing code was already used/);
    assert.match(reusedHtml, /close this page and return to your AI app/);
  } finally {
    store.close();
    await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
  }
});

test("oauth can trust tunneled MCP initialize without bearer token", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-root-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "codexbridge-worktrees-"));
  const config: AppConfig = {
    ...appDefaults,
    host: "127.0.0.1",
    port: 0,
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
    trustTunnelMcp: true,
    allowedRedirectHosts: ["chatgpt.com", "localhost", "127.0.0.1"],
    runner: "mock",
    codexCommand: "codex",
    codexArgs: ["exec", "{{prompt}}"],
    logRequests: false,
  };
  const { app, store } = createServer(config);
  const listener = app.listen(await freePort(), "127.0.0.1");

  try {
    await new Promise<void>((resolve) => listener.once("listening", resolve));
    const address = listener.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "0.0.0" },
        },
      }),
    });

    assert.equal(response.status, 200);
    assert.match(await response.text(), /ContextKM Agent Bridge MCP/);

    const metadata = await fetch(`http://127.0.0.1:${address.port}/.well-known/oauth-authorization-server`);
    assert.equal(metadata.status, 200);
  } finally {
    store.close();
    await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
  }
});

test("dashboard exposes local control center and status APIs", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-root-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "codexbridge-worktrees-"));
  const config: AppConfig = {
    ...appDefaults,
    host: "127.0.0.1",
    port: 0,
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
    trustTunnelMcp: true,
    allowedRedirectHosts: ["chatgpt.com", "localhost", "127.0.0.1"],
    runner: "mock",
    codexCommand: "codex",
    codexArgs: ["exec", "{{prompt}}"],
    logRequests: false,
  };
  const { app, store } = createServer(config);
  const listener = app.listen(await freePort(), "127.0.0.1");

  try {
    await new Promise<void>((resolve) => listener.once("listening", resolve));
    const address = listener.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;

    const dashboard = await fetch(`${base}/dashboard`);
    assert.equal(dashboard.status, 200);
    const dashboardHtml = await dashboard.text();
    assert.match(dashboardHtml, /ContextKM Agent Bridge Control Center/);
    assert.match(dashboardHtml, /Session bridge/);
    assert.match(dashboardHtml, /codexbridge-dashboard-build/);
    assert.match(dashboardHtml, /contextkm-agent-bridge-dashboard-2026-06-18-nav-v2/);
    assert.match(dashboardHtml, /data-nav="overview"/);
    assert.match(dashboardHtml, /data-nav="tasks"/);
    assert.match(dashboardHtml, /data-nav="review"/);
    assert.match(dashboardHtml, /data-nav="sessions"/);
    assert.match(dashboardHtml, /data-nav="devices"/);
    assert.match(dashboardHtml, /data-nav="security"/);
    assert.match(dashboardHtml, /data-nav="settings"/);
    assert.match(dashboardHtml, /data-view="overview"/);
    assert.match(dashboardHtml, /data-view="tasks"/);
    assert.match(dashboardHtml, /data-view="review"/);
    assert.match(dashboardHtml, /data-view="sessions"/);
    assert.match(dashboardHtml, /data-view="devices"/);
    assert.match(dashboardHtml, /data-view="security"/);
    assert.match(dashboardHtml, /data-view="settings"/);
    for (const id of [
      "taskRows",
      "deviceRows",
      "errorBanner",
      "errorBannerText",
      "mockBanner",
      "chipServer",
      "chipRunner",
      "chipTunnel",
      "applyTaskBtn",
      "startPairingBtn",
      "refreshHostedAgentBtn",
      "hostedAgentState",
      "hostedAgentCommand",
      "hostedAgentResource",
      "hostedAgentUpdated",
      "hostedAgentError",
      "pairingResult",
      "folderPermissionForm",
      "permissionPath",
      "permissionView",
      "permissionEdit",
      "permissionDelete",
      "folderPermissionRows",
      "manualApprovalBtn",
      "autoApprovalBtn",
      "enableSessionToolsBtn",
      "disableSessionToolsBtn",
    ]) {
      assert.match(dashboardHtml, new RegExp(`id="${id}"`));
    }
    assert.match(dashboardHtml, /\/api\/hosted-agent\/pairing\/start/);
    assert.doesNotMatch(dashboardHtml, /data-target=/);

    const status = await fetch(`${base}/api/status`);
    assert.equal(status.status, 200);
    const statusBody = (await status.json()) as {
      ok: boolean;
      runner: string;
      trustTunnelMcp: boolean;
      sessionMcpEnabled: boolean;
      sessionMcpConfigured: boolean;
      requireLocalApproval: boolean;
      requireLocalApprovalConfigured: boolean;
      openaiApiKeyConfigured: boolean;
      dashboardBuild: string;
      folderPermissionCount: number;
    };
    assert.equal(statusBody.ok, true);
    assert.equal(statusBody.runner, "mock");
    assert.equal(statusBody.trustTunnelMcp, true);
    assert.equal(statusBody.sessionMcpEnabled, true);
    assert.equal(statusBody.sessionMcpConfigured, true);
    assert.equal(statusBody.requireLocalApproval, false);
    assert.equal(statusBody.requireLocalApprovalConfigured, false);
    assert.equal(statusBody.openaiApiKeyConfigured, false);
    assert.equal(statusBody.dashboardBuild, "contextkm-agent-bridge-dashboard-2026-06-18-nav-v2");
    assert.equal(statusBody.folderPermissionCount, 0);

    const hostedAgent = await fetch(`${base}/api/hosted-agent/status`);
    assert.equal(hostedAgent.status, 200);
    const hostedAgentBody = (await hostedAgent.json()) as { resource: string; command: string; status: null | unknown };
    assert.equal(hostedAgentBody.resource, "https://agent.contextkm.com/mcp");
    assert.match(hostedAgentBody.command, /target\\release\\codexbridge\.exe agent --relay-url https:\/\/agent\.contextkm\.com/);
    assert.equal(hostedAgentBody.status, null);

    const download = await fetch(`${base}/download`);
    assert.equal(download.status, 200);
    const downloadHtml = await download.text();
    assert.match(downloadHtml, /ContextKM Agent Bridge Download/);
    assert.match(downloadHtml, /OpenAI API key/);
    assert.match(downloadHtml, /Not required for pairing/);
    assert.match(downloadHtml, /target\\release\\codexbridge\.exe ui/);
    assert.match(downloadHtml, /ChatGPT or Gemini/);
    assert.match(downloadHtml, /http:\/\/127\.0\.0\.1:7677\/mcp/);
    assert.match(downloadHtml, /Owner password field is for relay administrators only/);

    const windows = await fetch(`${base}/windows`, { redirect: "manual" });
    assert.equal(windows.status, 302);
    assert.equal(windows.headers.get("location"), "/download");

    const privacy = await fetch(`${base}/privacy`);
    assert.equal(privacy.status, 200);
    const privacyHtml = await privacy.text();
    assert.match(privacyHtml, /ContextKM Agent Bridge Privacy Policy/);
    assert.match(privacyHtml, /Data Not Intentionally Collected/);

    const privacyAlias = await fetch(`${base}/privacy-agent-bridge`, { redirect: "manual" });
    assert.equal(privacyAlias.status, 302);
    assert.equal(privacyAlias.headers.get("location"), "/privacy");

    const terms = await fetch(`${base}/terms`);
    assert.equal(terms.status, 200);
    const termsHtml = await terms.text();
    assert.match(termsHtml, /ContextKM Agent Bridge Terms of Service/);
    assert.match(termsHtml, /managed Git worktrees/);
    assert.match(termsHtml, /Delete and shell permissions are off by default/);
    assert.match(termsHtml, /can reach files outside the folder/);

    const pairing = await fetch(`${base}/api/security/pairing/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceName: "test laptop", userLabel: "test user" }),
    });
    assert.equal(pairing.status, 200);
    const pairingBody = (await pairing.json()) as {
      pairingCode: string;
      deviceToken: string;
      deviceId: string;
      status: string;
      expiresAt: string;
      resource: string;
    };
    assert.match(pairingBody.pairingCode, /^[A-Z0-9]{8}$/);
    assert.ok(pairingBody.deviceToken.length > 20);
    assert.match(pairingBody.deviceId, /^dev_/);
    assert.equal(pairingBody.status, "pending");
    assert.equal(pairingBody.resource, "http://127.0.0.1:7677/mcp");

    const manualApproval = await fetch(`${base}/api/security/local-approval/manual`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(manualApproval.status, 200);
    const manualStatus = await fetch(`${base}/api/status`);
    const manualStatusBody = (await manualStatus.json()) as { requireLocalApproval: boolean };
    assert.equal(manualStatusBody.requireLocalApproval, true);

    const autoApproval = await fetch(`${base}/api/security/local-approval/auto`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(autoApproval.status, 200);
    const autoStatus = await fetch(`${base}/api/status`);
    const autoStatusBody = (await autoStatus.json()) as { requireLocalApproval: boolean };
    assert.equal(autoStatusBody.requireLocalApproval, false);

    const disabledSessions = await fetch(`${base}/api/security/session-tools/disable`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(disabledSessions.status, 200);
    const disabledStatus = await fetch(`${base}/api/status`);
    const disabledStatusBody = (await disabledStatus.json()) as { sessionMcpEnabled: boolean };
    assert.equal(disabledStatusBody.sessionMcpEnabled, false);

    const enabledSessions = await fetch(`${base}/api/security/session-tools/enable`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(enabledSessions.status, 200);
    const enabledStatus = await fetch(`${base}/api/status`);
    const enabledStatusBody = (await enabledStatus.json()) as { sessionMcpEnabled: boolean };
    assert.equal(enabledStatusBody.sessionMcpEnabled, true);

    const workspaces = await fetch(`${base}/api/workspaces`);
    assert.equal(workspaces.status, 200);
    assert.deepEqual(await workspaces.json(), { workspaces: [] });

    const savedPermission = await fetch(`${base}/api/security/folder-permissions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: root, label: "test root", canView: true, canEdit: true, canDelete: false }),
    });
    assert.equal(savedPermission.status, 200);
    const savedPermissionBody = (await savedPermission.json()) as { id: string; path: string; canEdit: boolean; canDelete: boolean };
    assert.equal(savedPermissionBody.path, root);
    assert.equal(savedPermissionBody.canEdit, true);
    assert.equal(savedPermissionBody.canDelete, false);

    const permissions = await fetch(`${base}/api/security/folder-permissions`);
    assert.equal(permissions.status, 200);
    assert.equal(((await permissions.json()) as { permissions: unknown[] }).permissions.length, 1);

    const deletedPermission = await fetch(`${base}/api/security/folder-permissions/${encodeURIComponent(savedPermissionBody.id)}`, {
      method: "DELETE",
    });
    assert.equal(deletedPermission.status, 200);
  } finally {
    store.close();
    await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
  }
});

test("dashboard hosted pairing creates a code for the hosted ChatGPT resource", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-root-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "codexbridge-worktrees-"));
  const config: AppConfig = {
    ...appDefaults,
    bridgeMode: "relay",
    host: "127.0.0.1",
    port: 0,
    publicBaseUrl: "https://agent.contextkm.com",
    allowedHosts: ["127.0.0.1", "localhost", "agent.contextkm.com"],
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
    allowedRedirectHosts: ["chatgpt.com", "localhost", "127.0.0.1"],
    runner: "mock",
    codexCommand: "codex",
    codexArgs: ["exec", "{{prompt}}"],
    logRequests: false,
  };
  const { app, store } = createServer(config);
  const listener = app.listen(await freePort(), "127.0.0.1");
  const previousLaunch = process.env.CODEXBRIDGE_DASHBOARD_LAUNCH_HOSTED_AGENT;
  process.env.CODEXBRIDGE_DASHBOARD_LAUNCH_HOSTED_AGENT = "0";

  try {
    await new Promise<void>((resolve) => listener.once("listening", resolve));
    const address = listener.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    config.relayUrl = base;

    const pairing = await fetch(`${base}/api/hosted-agent/pairing/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceName: "dashboard test laptop" }),
    });
    assert.equal(pairing.status, 200);
    const pairingBody = (await pairing.json()) as {
      pairingCode: string;
      deviceToken?: string;
      deviceId: string;
      status: string;
      expiresAt: string;
      resource: string;
      agentLaunched: boolean;
    };
    assert.match(pairingBody.pairingCode, /^[A-Z0-9]{8}$/);
    assert.equal(pairingBody.resource, "https://agent.contextkm.com/mcp");
    assert.equal(pairingBody.status, "pending");
    assert.equal(pairingBody.agentLaunched, false);
    assert.equal("deviceToken" in pairingBody, false);

    const hostedStatus = await fetch(`${base}/api/hosted-agent/status`);
    assert.equal(hostedStatus.status, 200);
    const hostedStatusBody = (await hostedStatus.json()) as {
      resource: string;
      status: { state: string; resource: string; deviceId: string };
    };
    assert.equal(hostedStatusBody.resource, `${base}/mcp`);
    assert.equal(hostedStatusBody.status.state, "waiting_for_approval");
    assert.equal(hostedStatusBody.status.resource, "https://agent.contextkm.com/mcp");
    assert.equal(hostedStatusBody.status.deviceId, pairingBody.deviceId);

    const registered = await fetch(`${base}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "ChatGPT",
        redirect_uris: ["https://chatgpt.com/aip/oauth/callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    assert.equal(registered.status, 201);
    const client = (await registered.json()) as { client_id: string };
    const approval = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: "https://chatgpt.com/aip/oauth/callback",
      code_challenge: "abc",
      code_challenge_method: "S256",
      scope: "codexbridge",
      resource: "https://agent.contextkm.com/mcp",
      pairing_code: pairingBody.pairingCode,
    });
    const approved = await fetch(`${base}/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: approval,
      redirect: "manual",
    });
    assert.equal(approved.status, 302);
  } finally {
    if (previousLaunch === undefined) delete process.env.CODEXBRIDGE_DASHBOARD_LAUNCH_HOSTED_AGENT;
    else process.env.CODEXBRIDGE_DASHBOARD_LAUNCH_HOSTED_AGENT = previousLaunch;
    store.close();
    await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
  }
});

test("dashboard source rejects replacement characters and common mojibake", async () => {
  const source = await readFile(new URL("./dashboard.ts", import.meta.url), "utf8");
  for (const marker of ["\uFFFD", "â€”", "â€¦", "â€", "Ã—", "Â·"]) {
    assert.equal(source.includes(marker), false, `dashboard.ts contains mojibake marker ${JSON.stringify(marker)}`);
  }
});

test("public review mode exposes task tools but hides exact-session tools", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-root-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "codexbridge-worktrees-"));
  const config: AppConfig = {
    ...appDefaults,
    publicReviewMode: true,
    sessionMcpEnabled: false,
    host: "127.0.0.1",
    port: 0,
    publicBaseUrl: "http://127.0.0.1:7677",
    allowedHosts: ["127.0.0.1", "localhost"],
    allowedRoots: [root],
    configDir: stateDir,
    stateDir,
    worktreeRoot,
    authMode: "tunnel",
    accessTokenTtlSeconds: 3600,
    refreshTokenTtlSeconds: 3600,
    scopes: ["codexbridge"],
    oauthResourceAliases: [],
    trustTunnelMcp: false,
    allowedRedirectHosts: ["localhost", "127.0.0.1"],
    runner: "mock",
    codexCommand: "codex",
    codexArgs: ["exec", "{{prompt}}"],
    logRequests: false,
  };
  const { app, store } = createServer(config);
  const listener = app.listen(await freePort(), "127.0.0.1");

  try {
    await new Promise<void>((resolve) => listener.once("listening", resolve));
    const address = listener.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const initialize = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "0.0.0" },
        },
      }),
    });
    assert.equal(initialize.status, 200);
    const sessionId = initialize.headers.get("mcp-session-id");
    assert.ok(sessionId);

    const tools = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-session-id": sessionId,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });

    assert.equal(tools.status, 200);
    const text = await tools.text();
    assert.match(text, /open_workspace/);
    assert.doesNotMatch(text, /apply_task_changes/);
    assert.doesNotMatch(text, /read_codex_session/);
    assert.doesNotMatch(text, /send_codex_session_message/);
  } finally {
    store.close();
    await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
  }
});

test("owner can toggle exact-session MCP tools for new MCP sessions", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-root-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "codexbridge-worktrees-"));
  const config: AppConfig = {
    ...appDefaults,
    publicReviewMode: true,
    sessionMcpEnabled: false,
    host: "127.0.0.1",
    port: 0,
    publicBaseUrl: "http://127.0.0.1:7677",
    allowedHosts: ["127.0.0.1", "localhost"],
    allowedRoots: [root],
    configDir: stateDir,
    stateDir,
    worktreeRoot,
    authMode: "tunnel",
    accessTokenTtlSeconds: 3600,
    refreshTokenTtlSeconds: 3600,
    scopes: ["codexbridge"],
    oauthResourceAliases: [],
    trustTunnelMcp: false,
    allowedRedirectHosts: ["localhost", "127.0.0.1"],
    runner: "mock",
    codexCommand: "codex",
    codexArgs: ["exec", "{{prompt}}"],
    logRequests: false,
  };
  const { app, store } = createServer(config);
  const listener = app.listen(await freePort(), "127.0.0.1");

  async function listToolText(base: string): Promise<string> {
    const initialize = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "0.0.0" },
        },
      }),
    });
    assert.equal(initialize.status, 200);
    const sessionId = initialize.headers.get("mcp-session-id");
    assert.ok(sessionId);

    const tools = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-session-id": sessionId,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    assert.equal(tools.status, 200);
    return tools.text();
  }

  try {
    await new Promise<void>((resolve) => listener.once("listening", resolve));
    const address = listener.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;

    assert.doesNotMatch(await listToolText(base), /read_codex_session/);

    store.setSecurityFlag(SESSION_MCP_FLAG, "1");
    const enabledTools = await listToolText(base);
    assert.match(enabledTools, /read_codex_session/);
    assert.match(enabledTools, /send_codex_session_message/);

    store.setSecurityFlag(SESSION_MCP_FLAG, "0");
    const disabledTools = await listToolText(base);
    assert.doesNotMatch(disabledTools, /read_codex_session/);
    assert.doesNotMatch(disabledTools, /send_codex_session_message/);
  } finally {
    store.close();
    await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
  }
});

test("debug tools reports direct file tools when enabled", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-root-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "codexbridge-worktrees-"));
  const config: AppConfig = {
    ...appDefaults,
    publicReviewMode: true,
    sessionMcpEnabled: false,
    directFileToolsEnabled: true,
    host: "127.0.0.1",
    port: 0,
    publicBaseUrl: "http://127.0.0.1:7677",
    allowedHosts: ["127.0.0.1", "localhost"],
    allowedRoots: [root],
    configDir: stateDir,
    stateDir,
    worktreeRoot,
    authMode: "tunnel",
    accessTokenTtlSeconds: 3600,
    refreshTokenTtlSeconds: 3600,
    scopes: ["codexbridge"],
    oauthResourceAliases: [],
    trustTunnelMcp: false,
    allowedRedirectHosts: ["localhost", "127.0.0.1"],
    runner: "mock",
    codexCommand: "codex",
    codexArgs: ["exec", "{{prompt}}"],
    logRequests: false,
  };
  const { app, store } = createServer(config);
  const listener = app.listen(await freePort(), "127.0.0.1");

  try {
    await new Promise<void>((resolve) => listener.once("listening", resolve));
    const address = listener.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const response = await fetch(`${base}/debug/tools`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { directFileToolsEnabled: boolean; toolNames: string[] };
    assert.equal(body.directFileToolsEnabled, true);
    assert.match(body.toolNames.join("\n"), /replace_in_file/);
    assert.match(body.toolNames.join("\n"), /write_file/);
    assert.doesNotMatch(body.toolNames.join("\n"), /apply_task_changes/);
  } finally {
    store.close();
    await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
  }
});

test("shell tool runs a bounded command inside an exposed workspace when enabled", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-root-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "codexbridge-worktrees-"));
  const config: AppConfig = {
    ...appDefaults,
    publicReviewMode: true,
    sessionMcpEnabled: false,
    directFileToolsEnabled: true,
    shellToolEnabled: true,
    host: "127.0.0.1",
    port: 0,
    publicBaseUrl: "http://127.0.0.1:7677",
    allowedHosts: ["127.0.0.1", "localhost"],
    allowedRoots: [root],
    configDir: stateDir,
    stateDir,
    worktreeRoot,
    authMode: "tunnel",
    accessTokenTtlSeconds: 3600,
    refreshTokenTtlSeconds: 3600,
    scopes: ["codexbridge"],
    oauthResourceAliases: [],
    trustTunnelMcp: false,
    allowedRedirectHosts: ["localhost", "127.0.0.1"],
    runner: "mock",
    codexCommand: "codex",
    codexArgs: ["exec", "{{prompt}}"],
    logRequests: false,
  };
  const { app, store } = createServer(config);
  store.upsertFolderPermission({ path: root, canView: true, canEdit: true, canDelete: false });
  const listener = app.listen(await freePort(), "127.0.0.1");

  try {
    await new Promise<void>((resolve) => listener.once("listening", resolve));
    const address = listener.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;
    const initialize = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "0.0.0" },
        },
      }),
    });
    assert.equal(initialize.status, 200);
    const sessionId = initialize.headers.get("mcp-session-id");
    assert.ok(sessionId);

    const tools = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-session-id": sessionId,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    assert.equal(tools.status, 200);
    const toolText = await tools.text();
    const toolNames = [...toolText.matchAll(/"name":"([^"]+)"/g)].map((match) => match[1]);
    assert.equal(toolNames.length, 12);
    assert.match(toolNames.join("\n"), /run_shell/);
    assert.match(toolNames.join("\n"), /write_file/);
    assert.doesNotMatch(toolNames.join("\n"), /read_task_log/);

    const opened = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-session-id": sessionId,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "open_workspace", arguments: { path: root } },
      }),
    });
    assert.equal(opened.status, 200);
    const openedPayload = JSON.parse(parseMcpJson(await opened.text()).result.content[0].text) as { workspaceId: string };

    const command = process.platform === "win32" ? "Write-Output shell-ok" : "printf shell-ok";
    const shell = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-session-id": sessionId,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "run_shell",
          arguments: { workspaceId: openedPayload.workspaceId, command, timeoutMs: 5_000 },
        },
      }),
    });
    assert.equal(shell.status, 200);
    const shellPayload = JSON.parse(parseMcpJson(await shell.text()).result.content[0].text) as {
      exitCode: number | null;
      stdout: string;
      timedOut: boolean;
    };
    assert.equal(shellPayload.exitCode, 0);
    assert.equal(shellPayload.timedOut, false);
    assert.match(shellPayload.stdout, /shell-ok/);

    await writeFile(join(root, "delete-guard.txt"), "keep", "utf8");
    const deleteCommand = process.platform === "win32" ? "Remove-Item .\\delete-guard.txt" : "rm ./delete-guard.txt";
    const blockedDelete = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-session-id": sessionId,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "run_shell",
          arguments: { workspaceId: openedPayload.workspaceId, command: deleteCommand, timeoutMs: 5_000 },
        },
      }),
    });
    assert.equal(blockedDelete.status, 200);
    const blockedDeleteText = await blockedDelete.text();
    const blockedDeletePayload = parseMcpJson(blockedDeleteText).result.content[0].text;
    assert.match(blockedDeletePayload, /file deletion|delete access/i);
    assert.equal(await readFile(join(root, "delete-guard.txt"), "utf8"), "keep");
  } finally {
    store.close();
    await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
  }
});

function parseMcpJson(text: string): {
  result: { content: Array<{ text: string }> };
} {
  const dataLines = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim());
  const payload = dataLines.length ? dataLines.join("\n") : text;
  const parsed = JSON.parse(payload) as { error?: { message: string }; result: { content: Array<{ text: string }> } };
  if (parsed.error) throw new Error(parsed.error.message);
  return parsed;
}

test("hosted relay hides dashboard, debug tools and health details", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-root-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "codexbridge-worktrees-"));
  const config: AppConfig = {
    ...appDefaults,
    bridgeMode: "relay",
    host: "127.0.0.1",
    port: 0,
    publicBaseUrl: "https://agent.example.test",
    allowedHosts: ["*"],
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
    allowedRedirectHosts: ["chatgpt.com"],
    runner: "mock",
    codexCommand: "codex",
    codexArgs: ["exec", "{{prompt}}"],
    logRequests: false,
  };
  const { app, store } = createServer(config);
  const listener = app.listen(await freePort(), "127.0.0.1");
  try {
    await new Promise<void>((resolve) => listener.once("listening", resolve));
    const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
    assert.equal((await fetch(`${base}/dashboard`)).status, 404);
    assert.equal((await fetch(`${base}/api/status`)).status, 404);
    assert.equal((await fetch(`${base}/debug/tools`)).status, 404);
    const health = (await (await fetch(`${base}/healthz`)).json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(health).sort(), ["name", "ok"]);
    const ownerHealth = (await (
      await fetch(`${base}/healthz`, { headers: { authorization: "Bearer 1234567890123456" } })
    ).json()) as Record<string, unknown>;
    assert.ok(Array.isArray(ownerHealth.mcpToolNames));
  } finally {
    store.close();
    await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
  }
});

test("local dashboard API rejects cross-site and non-JSON writes", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-root-"));
  const stateDir = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const worktreeRoot = await mkdtemp(join(tmpdir(), "codexbridge-worktrees-"));
  const config: AppConfig = {
    ...appDefaults,
    host: "127.0.0.1",
    port: 0,
    publicBaseUrl: "http://127.0.0.1:7677",
    allowedHosts: ["127.0.0.1", "localhost"],
    allowedRoots: [root],
    configDir: stateDir,
    stateDir,
    worktreeRoot,
    authMode: "tunnel",
    accessTokenTtlSeconds: 3600,
    refreshTokenTtlSeconds: 3600,
    scopes: ["codexbridge"],
    oauthResourceAliases: [],
    trustTunnelMcp: false,
    allowedRedirectHosts: ["localhost", "127.0.0.1"],
    runner: "mock",
    codexCommand: "codex",
    codexArgs: ["exec", "{{prompt}}"],
    logRequests: false,
  };
  const { app, store } = createServer(config);
  const listener = app.listen(await freePort(), "127.0.0.1");
  try {
    await new Promise<void>((resolve) => listener.once("listening", resolve));
    const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
    const form = await fetch(`${base}/api/security/runners/disable`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "x=1",
    });
    assert.equal(form.status, 415);
    const crossSite = await fetch(`${base}/api/security/runners/disable`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example", "sec-fetch-site": "cross-site" },
      body: "{}",
    });
    assert.equal(crossSite.status, 403);
    const sameSite = await fetch(`${base}/api/security/runners/disable`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(sameSite.status, 200);
  } finally {
    store.close();
    await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
  }
});
