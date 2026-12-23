import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.js";

test("config loads from env with required owner token and Windows-safe roots", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-config-root-"));
  const state = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const config = loadConfig({
    CODEXBRIDGE_CONFIG_DIR: state,
    CODEXBRIDGE_OWNER_TOKEN: "1234567890123456",
    CODEXBRIDGE_ALLOWED_ROOTS: root,
    CODEXBRIDGE_PUBLIC_BASE_URL: "https://example.test/",
    CODEXBRIDGE_OAUTH_RESOURCE_ALIASES: "https://tunnel-service.gateway.unified-0.internal.api.openai.org/v1/mcp/tunnel_test",
    CODEXBRIDGE_TRUST_TUNNEL_MCP: "1",
    CODEXBRIDGE_RUNNER: "mock",
    OPENAI_API_KEY: "sk-testlocalkey12345678901234567890",
  });

  assert.equal(config.publicBaseUrl, "https://example.test");
  assert.deepEqual(config.allowedRoots, [root]);
  assert.deepEqual(config.oauthResourceAliases, [
    "https://tunnel-service.gateway.unified-0.internal.api.openai.org/v1/mcp/tunnel_test",
  ]);
  assert.equal(config.runner, "mock");
  assert.equal(config.authMode, "oauth");
  assert.equal(config.trustTunnelMcp, true);
  assert.equal(config.appName, "ContextKM Agent Bridge");
  assert.equal(config.bridgeMode, "local");
  assert.equal(config.sessionMcpEnabled, true);
  assert.equal(config.requireLocalApproval, true);
  assert.equal(config.maxFollowupRounds, 3);
  assert.equal(config.secretPathDenylist.includes(".env"), true);
  assert.equal(config.openaiApiKey, "sk-testlocalkey12345678901234567890");
});

test("config rejects missing owner token", async () => {
  const state = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  assert.throws(
    () =>
      loadConfig({
        CODEXBRIDGE_CONFIG_DIR: state,
      }),
    /CODEXBRIDGE_OWNER_TOKEN/,
  );
});

test("hosted agent config can load without owner token", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-config-root-"));
  const state = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const config = loadConfig(
    {
      CODEXBRIDGE_CONFIG_DIR: state,
      CODEXBRIDGE_ALLOWED_ROOTS: root,
      CODEXBRIDGE_RELAY_URL: "https://agent.contextkm.com",
      CODEXBRIDGE_RUNNER: "mock",
    },
    { ownerTokenRequired: false },
  );

  assert.equal(config.authMode, "oauth");
  assert.equal(config.ownerToken, undefined);
  assert.equal(config.relayUrl, "https://agent.contextkm.com");
});

test("tunnel auth mode does not require owner token", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-config-root-"));
  const state = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const config = loadConfig({
    CODEXBRIDGE_CONFIG_DIR: state,
    CODEXBRIDGE_AUTH_MODE: "tunnel",
    CODEXBRIDGE_ALLOWED_ROOTS: root,
    CODEXBRIDGE_RUNNER: "mock",
  });

  assert.equal(config.authMode, "tunnel");
  assert.equal(config.ownerToken, undefined);
});

test("public review mode disables session MCP tools by default", async () => {
  const root = await mkdtemp(join(tmpdir(), "codexbridge-config-root-"));
  const state = await mkdtemp(join(tmpdir(), "codexbridge-state-"));
  const config = loadConfig({
    CODEXBRIDGE_CONFIG_DIR: state,
    CODEXBRIDGE_OWNER_TOKEN: "1234567890123456",
    CODEXBRIDGE_ALLOWED_ROOTS: root,
    CODEXBRIDGE_RUNNER: "mock",
    CODEXBRIDGE_PUBLIC_REVIEW_MODE: "1",
  });

  assert.equal(config.publicReviewMode, true);
  assert.equal(config.sessionMcpEnabled, false);
});
