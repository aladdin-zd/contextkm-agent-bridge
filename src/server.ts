import { randomUUID, timingSafeEqual } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isIP } from "node:net";
import { fileURLToPath } from "node:url";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { checkResourceAllowed, resourceUrlFromServerUrl } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { loadConfig, type AppConfig } from "./config.js";
import { CodexBridgeStore } from "./db.js";
import { SingleUserOAuthProvider } from "./auth.js";
import { createRunner } from "./runner.js";
import { TaskService } from "./tasks.js";
import { WorkspaceService } from "./workspaces.js";
import { DASHBOARD_BUILD_ID, registerDashboard } from "./dashboard.js";
import { CodexSessionService } from "./codex_sessions.js";
import {
  createLocalPublicToolExecutor,
  jsonToolResult,
  readOnlyPublicToolExecutor,
  registerPublicTools,
  registeredPublicToolNames,
  type PublicToolExecutor,
} from "./public_tools.js";
import { RelayBroker, RelayPublicToolExecutor, registerRelayAgentRoutes } from "./relay.js";
import { effectiveRequireLocalApproval, effectiveSessionMcpEnabled } from "./runtime_flags.js";
import { registerPublicPages } from "./public_pages.js";
import type { BridgePrincipal } from "./types.js";

type ServerContext = {
  config: AppConfig;
  store: CodexBridgeStore;
  workspaces: WorkspaceService;
  tasks: TaskService;
  codexSessions: CodexSessionService;
  publicTools: PublicToolExecutor;
  /** Limited session (e.g. Gemini clients): only read tools are registered and callable. */
  readOnly?: boolean;
  /** Limited session may also create new .md/.txt files (create_file). */
  allowCreate?: boolean;
};

export function createMcpServer(context: ServerContext): McpServer {
  const server = new McpServer(
    {
      name: context.config.appSlug,
      title: `${context.config.appName} MCP`,
      version: "0.1.0",
      description: context.config.appDescription,
    },
    {
      instructions: context.readOnly
        ? context.allowCreate
          ? `Use ${context.config.appName} to inspect local folders the owner exposed: open a workspace, then use read, ls, glob and grep. You may also save NEW .md or .txt files with create_file in folders where the owner allowed it; existing files can never be edited, overwritten or deleted, and shell commands are not available.`
          : `Use ${context.config.appName} to inspect local folders the owner exposed. This session is read-only: open a workspace, then use read, ls, glob and grep. Writing, editing and shell commands are not available.`
        : context.config.directFileToolsEnabled
          ? `Use ${context.config.appName} as a delegated coding workspace. Open a workspace, read files, directly edit exposed folders, and run bounded shell commands only when folder edit permission is granted. Where only create permission is granted, write_file can still save new .md or .txt files.`
          : `Use ${context.config.appName} as a delegated coding workspace. Open a workspace, create tasks for the local Codex runner, poll task status, read logs, and review diffs. Do not expect direct write/edit/shell tools.`,
    },
  );

  registerPublicTools(
    server,
    context.readOnly ? readOnlyPublicToolExecutor(context.publicTools, context.allowCreate) : context.publicTools,
    publicToolOptions(context.config, context.readOnly, context.allowCreate),
  );

  // Exact-session tools expose chat history and can resume runs; never offer them to read-only sessions.
  if (!context.readOnly && effectiveSessionMcpEnabled(context.config, context.store)) {
  server.registerTool(
    "list_codex_sessions",
    {
      title: "List approved Codex sessions",
      description: "List approved local Codex/Codex Desktop sessions. Unapproved sessions are never returned through MCP.",
      inputSchema: { limit: z.number().int().positive().max(100).optional() },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ limit }) => jsonToolResult({ sessions: await context.codexSessions.listApprovedSessions(limit) }),
  );

  server.registerTool(
    "read_codex_session",
    {
      title: "Read approved Codex session",
      description: "Read bounded, redacted recent visible turns from an approved local Codex session.",
      inputSchema: {
        sessionId: z.string(),
        maxTurns: z.number().int().positive().max(100).optional(),
        includeOutputs: z.boolean().optional(),
        maxBytes: z.number().int().positive().max(500_000).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (input) => jsonToolResult(await context.codexSessions.readSession({ ...input, requireApproval: true })),
  );

  server.registerTool(
    "send_codex_session_message",
    {
      title: "Continue approved Codex session",
      description: "Resume the exact approved local Codex session with a new prompt. This may edit the session's original workspace.",
      inputSchema: { sessionId: z.string(), prompt: z.string().min(1) },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (input) => jsonToolResult(await context.codexSessions.sendMessage(input)),
  );

  server.registerTool(
    "get_codex_session_run",
    {
      title: "Get Codex session run",
      description: "Poll one exact-session continuation run and return its latest state.",
      inputSchema: { runId: z.string() },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ runId }) => jsonToolResult(await context.codexSessions.getRun(runId)),
  );

  server.registerTool(
    "read_codex_session_run_log",
    {
      title: "Read Codex session run log",
      description: "Read the tail of an exact-session continuation run log.",
      inputSchema: { runId: z.string(), maxBytes: z.number().int().positive().max(500_000).optional() },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ runId, maxBytes }) => jsonToolResult({ log: await context.codexSessions.readRunLog(runId, maxBytes) }),
  );

  server.registerTool(
    "cancel_codex_session_run",
    {
      title: "Cancel Codex session run",
      description: "Cancel a running exact-session continuation if possible.",
      inputSchema: { runId: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async ({ runId }) => jsonToolResult(await context.codexSessions.cancelRun(runId)),
  );
  }

  return server;
}

/** Clients re-open an expired session on their own, as they do after a restart. */
const SESSION_IDLE_MS = 4 * 60 * 60_000;

/** One session costs about 170 KB, and anyone can pair a device of their own. */
const MAX_SESSIONS_PER_OWNER = 16;
const MAX_SESSIONS = 1000;

type SessionOwner = { clientId?: string; userId?: string; deviceId?: string };

/** The least recently used session ids to close so that both limits hold. */
export function sessionsOverLimit(
  sessions: Array<{ id: string; owner: string; usedAt: number }>,
  maxPerOwner = MAX_SESSIONS_PER_OWNER,
  maxTotal = MAX_SESSIONS,
): string[] {
  const perOwner = new Map<string, number>();
  const closing: string[] = [];
  let kept = 0;
  // Newest first. Reversing before the stable sort makes the later of two equal times win.
  for (const { id, owner } of [...sessions].reverse().sort((a, b) => b.usedAt - a.usedAt)) {
    const count = perOwner.get(owner) ?? 0;
    if (count >= maxPerOwner || kept >= maxTotal) {
      closing.push(id);
      continue;
    }
    perOwner.set(owner, count + 1);
    kept += 1;
  }
  return closing;
}

/** Ids of sessions that were last used more than idleMs ago. */
export function idleSessionIds(lastUsed: Map<string, number>, now: number, idleMs = SESSION_IDLE_MS): string[] {
  return [...lastUsed].filter(([, usedAt]) => now - usedAt > idleMs).map(([id]) => id);
}

export function createServer(config: AppConfig = loadConfig()) {
  const allowedHosts = config.allowedHosts.includes("*") ? undefined : Array.from(new Set([config.host, ...config.allowedHosts]));
  const app = createMcpExpressApp({ host: config.host, ...(allowedHosts ? { allowedHosts } : {}) });
  app.set("trust proxy", "loopback");
  const clientIpHeader = config.clientIpHeader;
  if (clientIpHeader) {
    // Behind a CDN req.ip is the CDN's edge, which would make all visitors share one rate limit.
    app.use((req, _res, next) => {
      const ip = req.header(clientIpHeader)?.trim();
      const viaLocalProxy = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "");
      if (ip && isIP(ip) && viaLocalProxy) Object.defineProperty(req, "ip", { value: ip, configurable: true });
      next();
    });
  }
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json({ limit: "2mb" }));

  const mcpUrl = new URL("/mcp", config.publicBaseUrl);
  const resourceServerUrl = resourceUrlFromServerUrl(mcpUrl);
  const store = new CodexBridgeStore(config.stateDir);
  const oauthProvider = config.authMode === "oauth" ? new SingleUserOAuthProvider(config, mcpUrl, store) : undefined;
  const bearerAuth =
    oauthProvider &&
    requireBearerAuth({
      verifier: oauthProvider,
      requiredScopes: [config.scopes[0] ?? "codexbridge"],
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceServerUrl),
    });
  const workspaces = new WorkspaceService(config, store);
  const runner = createRunner(config);
  const tasks = new TaskService(config, store, workspaces, runner);
  const codexSessions = new CodexSessionService(config, store);
  const relayBroker = config.bridgeMode === "relay"
    ? new RelayBroker(Math.min(config.relayRequestTimeoutMs, config.maxRelayJobAgeMs), config.maxConnectedDevices)
    : undefined;
  const localPublicTools = createLocalPublicToolExecutor({ config, workspaces, tasks });
  const transports = new Map<string, StreamableHTTPServerTransport>();
  // Who opened each MCP session. Client ids are public, so the user and device must match as well.
  const sessionOwners = new Map<string, SessionOwner>();
  const sessionLastUsed = new Map<string, number>();
  setInterval(() => {
    for (const id of idleSessionIds(sessionLastUsed, Date.now())) {
      sessionLastUsed.delete(id);
      void transports.get(id)?.close();
    }
  }, 10 * 60_000).unref();
  // ChatGPT and Gemini call from shared addresses, so /mcp is limited per device, not per IP.
  const mcpLimit = rateLimit({
    windowMs: 60_000,
    limit: 240,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => principalFromAuth(req as express.Request)?.deviceId ?? "owner",
    message: { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Too many requests for this PC. Wait a minute." } },
  });
  const sessionInitLimit = rateLimit({
    windowMs: 60_000,
    limit: 60,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => ownerKey(sessionOwner(req)),
    message: { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Too many new MCP sessions. Wait a minute." } },
  });
  if (config.bridgeMode === "relay") {
    store.purgeAbandoned();
    setInterval(() => store.purgeAbandoned(), 60 * 60_000).unref();
    if (!clientIpHeader && !isLoopbackUrl(config.publicBaseUrl)) {
      console.warn(
        "CODEXBRIDGE_CLIENT_IP_HEADER is not set. Behind a CDN, all visitors then share the same rate limits; see docs/self-hosting.md.",
      );
    }
  }
  const startedAt = new Date();

  app.use((req, res, next) => {
    const started = performance.now();
    const requestId = randomUUID();
    const originalPath = safePath(req.originalUrl);
    const initialPath = req.path;
    res.locals.requestId = requestId;
    res.on("finish", () => {
      if (config.logRequests) {
        console.log(
          JSON.stringify({
            event: "http_request",
            requestId,
            method: req.method,
            path: initialPath,
            originalPath,
            baseUrl: req.baseUrl,
            status: res.statusCode,
            durationMs: Math.round(performance.now() - started),
          }),
        );
      }
    });
    next();
  });

  if (relayBroker) {
    registerRelayAgentRoutes(app, config, relayBroker, store);
  }

  registerPublicPages(app, config);

  // The control dashboard (/dashboard, /api/*) has no login of its own. Serve it only on
  // this machine: a local server, or a local agent that talks to a hosted relay
  // (relayUrl set). The hosted relay itself (public URL, no relayUrl) never serves it.
  const dashboardEnabled = () => isLoopbackUrl(config.publicBaseUrl) || Boolean(config.relayUrl);
  app.use((req, res, next) => {
    const dashboardPath = req.path === "/" || req.path === "/dashboard" || req.path.startsWith("/api/");
    if (dashboardPath && !dashboardEnabled()) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    next();
  });
  registerDashboard(app, {
    config,
    store,
    workspaces,
    tasks,
    codexSessions,
    runnerKind: runner.kind,
    startedAt,
    relayStats: () => relayBroker?.stats(),
  });

  if (oauthProvider) {
    app.use((req, _res, next) => {
      if (req.path === "/authorize") {
        const values = req.method === "POST" ? req.body : req.query;
        const clientId = stringField(values, "client_id");
        const redirectUri = stringField(values, "redirect_uri");
        if (config.logRequests) {
          console.log(
            JSON.stringify({
              event: "oauth_authorize_params",
              method: req.method,
              clientId,
              redirectUri: redirectUri?.slice(0, 512),
              responseType: stringField(values, "response_type"),
              codeChallenge: stringField(values, "code_challenge"),
              codeChallengeMethod: stringField(values, "code_challenge_method"),
              scope: stringField(values, "scope"),
              statePresent: Boolean(stringField(values, "state")),
              resource: stringField(values, "resource"),
            }),
          );
        }
        // Saves a client without a login, so a relay that strangers can reach must not do it.
        if (clientId && redirectUri && config.bridgeMode !== "relay") {
          oauthProvider.trustLegacyClient(clientId, redirectUri);
        }
      }
      next();
    });
    // Pairing codes are guessed here, so failed approvals are limited per visitor.
    app.post(
      "/authorize",
      rateLimit({
        windowMs: 15 * 60_000,
        limit: 20,
        skipSuccessfulRequests: true,
        standardHeaders: true,
        legacyHeaders: false,
        message: "Too many failed attempts. Wait 15 minutes and create a new pairing code.",
      }),
    );
    app.use(
      mcpAuthRouter({
        // ChatGPT and Gemini call these from a few shared addresses on behalf of all their users.
        clientRegistrationOptions: { rateLimit: { max: 300 } },
        tokenOptions: { rateLimit: { max: 3000 } },
        provider: oauthProvider,
        issuerUrl: new URL(config.publicBaseUrl),
        baseUrl: new URL(config.publicBaseUrl),
        resourceServerUrl,
        scopesSupported: config.scopes,
        resourceName: config.appName,
      }),
    );
  } else {
    app.get(new URL(getOAuthProtectedResourceMetadataUrl(mcpUrl)).pathname, (_req, res) => {
      res.json({
        resource: mcpUrl.href,
        scopes_supported: config.scopes,
        resource_name: config.appName,
      });
    });
  }

  // Public health is a bare liveness check; configuration details need the owner token
  // (or a local, non-OAuth server).
  const detailsAllowed = (req: express.Request) =>
    config.authMode !== "oauth" || hasOwnerBearer(req, config.ownerToken);

  app.get("/healthz", (req, res) => {
    if (!detailsAllowed(req)) {
      res.json({ ok: true, name: config.appSlug });
      return;
    }
    const sessionMcpEnabled = effectiveSessionMcpEnabled(config, store);
    res.json({
      ok: true,
      name: config.appSlug,
      appName: config.appName,
      runner: runner.kind,
      authMode: config.authMode,
      bridgeMode: config.bridgeMode,
      publicReviewMode: config.publicReviewMode,
      directFileToolsEnabled: config.directFileToolsEnabled,
      shellToolEnabled: config.shellToolEnabled,
      sessionMcpEnabled,
      sessionMcpConfigured: config.sessionMcpEnabled,
      trustTunnelMcp: config.trustTunnelMcp,
      dashboardBuild: DASHBOARD_BUILD_ID,
      mcpToolNames: mcpToolNames(config, sessionMcpEnabled),
      relay: relayBroker?.stats(),
      requireLocalApproval: effectiveRequireLocalApproval(config, store),
      requireLocalApprovalConfigured: config.requireLocalApproval,
      maxTaskRuntimeMs: config.maxTaskRuntimeMs,
      maxRelayJobAgeMs: config.maxRelayJobAgeMs,
      maxShellRuntimeMs: config.maxShellRuntimeMs,
      maxShellOutputBytes: config.maxShellOutputBytes,
      runnersDisabled: store.getSecurityFlag("runners_disabled") === "1",
    });
  });

  app.get("/debug/tools", (req, res) => {
    if (!detailsAllowed(req)) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const sessionMcpEnabled = effectiveSessionMcpEnabled(config, store);
    res.json({
      ok: true,
      mcpUrl: mcpUrl.href,
      bridgeMode: config.bridgeMode,
      publicReviewMode: config.publicReviewMode,
      directFileToolsEnabled: config.directFileToolsEnabled,
      shellToolEnabled: config.shellToolEnabled,
      sessionMcpEnabled,
      toolNames: mcpToolNames(config, sessionMcpEnabled),
    });
  });

  app.all("/mcp", async (req, res) => {
    if (bearerAuth && !config.trustTunnelMcp) {
      await new Promise<void>((resolve, reject) => {
        bearerAuth(req, res, (error) => (error ? reject(error) : resolve()));
      });
      if (res.headersSent) return;
      if (!req.auth?.resource || !checkResourceAllowed({ requestedResource: req.auth.resource, configuredResource: resourceServerUrl })) {
        sendJsonRpcError(res, 401, -32001, "Unauthorized");
        return;
      }
    } else if (bearerAuth && config.logRequests) {
      console.log(
        JSON.stringify({
          event: "mcp_tunnel_trust",
          method: req.method,
          sessionIdPresent: Boolean(req.header("mcp-session-id")),
        }),
      );
    }
    if (relayBroker && !(await withinLimit(mcpLimit, req, res))) return;
    const sessionId = req.header("mcp-session-id");
    const initializeRequest = req.method === "POST" && isInitializeRequest(req.body);
    let transport: StreamableHTTPServerTransport | undefined;
    if (sessionId) {
      transport = transports.get(sessionId);
      if (!transport) {
        sendJsonRpcError(res, 404, -32000, "Unknown MCP session");
        return;
      }
      if (req.auth && ownerKey(sessionOwners.get(sessionId) ?? {}) !== ownerKey(sessionOwner(req))) {
        sendJsonRpcError(res, 403, -32001, "MCP session belongs to a different client");
        return;
      }
      sessionLastUsed.set(sessionId, Date.now());
    } else if (initializeRequest) {
      if (req.auth && !(await withinLimit(sessionInitLimit, req, res))) return;
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (newSessionId) => {
          if (transport) transports.set(newSessionId, transport);
          sessionOwners.set(newSessionId, sessionOwner(req));
          sessionLastUsed.set(newSessionId, Date.now());
          const open = [...sessionOwners].map(([id, owner]) => ({
            id,
            // Count by device: its owner can register any number of client ids.
            owner: owner.deviceId ?? owner.clientId ?? "",
            usedAt: sessionLastUsed.get(id) ?? 0,
          }));
          for (const id of sessionsOverLimit(open)) void transports.get(id)?.close();
        },
      });
      transport.onclose = () => {
        if (transport?.sessionId) {
          transports.delete(transport.sessionId);
          sessionOwners.delete(transport.sessionId);
          sessionLastUsed.delete(transport.sessionId);
        }
      };
      const publicTools = relayBroker
        ? new RelayPublicToolExecutor(relayBroker, principalFromAuth(req))
        : localPublicTools;
      const readOnly = oauthProvider?.isReadOnlyClient(req.auth?.clientId) ?? false;
      const allowCreate = readOnly && (oauthProvider?.canCreateFiles(req.auth?.clientId) ?? false);
      if (config.logRequests) {
        console.log(JSON.stringify({ event: "mcp_session_init", clientId: req.auth?.clientId, readOnly, allowCreate }));
      }
      await createMcpServer({ config, store, workspaces, tasks, codexSessions, publicTools, readOnly, allowCreate }).connect(
        transport,
      );
    } else {
      sendJsonRpcError(res, 400, -32000, "No valid MCP session");
      return;
    }
    await transport.handleRequest(req, res, req.body);
  });

  return { app, config, store };
}

function publicToolOptions(config: AppConfig, readOnly = false, allowCreate = false) {
  if (readOnly) return { readOnly: true, allowCreate, includeTaskLogTools: true };
  return {
    includeApplyTaskChanges: !config.publicReviewMode,
    includeDirectFileTools: config.directFileToolsEnabled,
    // write_file also makes new files where only "create" is granted (writeOrCreateFile); keep the tool count within ChatGPT's limit.
    includeCreateFile: !config.directFileToolsEnabled,
    includeShellTool: config.shellToolEnabled,
    // ChatGPT currently appears to admit the first 12 MCP tools for this app.
    // When direct edits/shell are enabled, prefer local action tools over task-control/log helpers.
    includeTaskLogTools: !config.shellToolEnabled,
    includeTaskControlTools: !config.directFileToolsEnabled,
  };
}

function mcpToolNames(config: AppConfig, sessionMcpEnabled: boolean): string[] {
  return [
    ...registeredPublicToolNames(publicToolOptions(config)),
    ...(sessionMcpEnabled
      ? [
          "list_codex_sessions",
          "read_codex_session",
          "send_codex_session_message",
          "get_codex_session_run",
          "read_codex_session_run_log",
          "cancel_codex_session_run",
        ]
      : []),
  ];
}

function isLoopbackUrl(value: string): boolean {
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(value).hostname);
  } catch {
    return false;
  }
}

function hasOwnerBearer(req: express.Request, ownerToken: string | undefined): boolean {
  if (!ownerToken) return false;
  const header = req.header("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
  const a = Buffer.from(token);
  const b = Buffer.from(ownerToken);
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

function sendJsonRpcError(res: express.Response, status: number, code: number, message: string): void {
  res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id: null });
}

function safePath(value: string): string {
  try {
    return new URL(value, "http://codexbridge.local").pathname;
  } catch {
    return value.split("?")[0] ?? value;
  }
}

function stringField(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" ? field : undefined;
}

function principalFromAuth(req: express.Request): BridgePrincipal | undefined {
  const extra = (req.auth as { extra?: { userId?: unknown; deviceId?: unknown } } | undefined)?.extra;
  if (typeof extra?.userId !== "string" || typeof extra.deviceId !== "string") return undefined;
  return { userId: extra.userId, deviceId: extra.deviceId };
}

/** Runs a rate limiter inside a handler. When it returns false, the 429 answer has been sent. */
async function withinLimit(limiter: express.RequestHandler, req: express.Request, res: express.Response): Promise<boolean> {
  let allowed = false;
  await limiter(req, res, () => {
    allowed = true;
  });
  return allowed;
}

function sessionOwner(req: express.Request): SessionOwner {
  return { clientId: req.auth?.clientId, ...principalFromAuth(req) };
}

function ownerKey(owner: SessionOwner): string {
  return JSON.stringify([owner.clientId ?? null, owner.userId ?? null, owner.deviceId ?? null]);
}

async function isMainModule(): Promise<boolean> {
  if (!process.argv[1]) return false;
  return (await realpath(fileURLToPath(import.meta.url))) === (await realpath(process.argv[1]));
}

if (await isMainModule()) {
  const { app, config } = createServer();
  app.listen(config.port, config.host, () => {
    console.log(`${config.appName} listening on http://${config.host}:${config.port}/mcp`);
    console.log(`public MCP URL: ${new URL("/mcp", config.publicBaseUrl).href}`);
    console.log(`bridge mode: ${config.bridgeMode}`);
    console.log(`allowed roots: ${config.allowedRoots.join(", ")}`);
    console.log(`runner: ${config.runner}`);
  });
}
