import type express from "express";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AppConfig } from "./config.js";
import type { CodexBridgeStore } from "./db.js";
import { hashToken } from "./auth.js";
import { runDoctor } from "./doctor.js";
import { assertAllowedPath } from "./paths.js";
import {
  LOCAL_APPROVAL_FLAG,
  SESSION_MCP_FLAG,
  effectiveRequireLocalApproval,
  effectiveSessionMcpEnabled,
} from "./runtime_flags.js";
import type { TaskService } from "./tasks.js";
import type { TaskRecord, TaskState } from "./types.js";
import type { WorkspaceService } from "./workspaces.js";
import type { CodexSessionService } from "./codex_sessions.js";

type DashboardContext = {
  config: AppConfig;
  store: CodexBridgeStore;
  workspaces: WorkspaceService;
  tasks: TaskService;
  codexSessions: CodexSessionService;
  runnerKind: string;
  startedAt: Date;
  relayStats?: () => Record<string, unknown> | undefined;
};

export const DASHBOARD_BUILD_ID = "contextkm-agent-bridge-dashboard-2026-06-18-nav-v2";

export function registerDashboard(app: express.Express, context: DashboardContext): void {
  // CSRF/cross-site guard for the local dashboard API. The Host header is already pinned by
  // createMcpExpressApp (DNS rebinding); this stops other web pages from changing state:
  // cross-site fetches are rejected and POST must be JSON (HTML forms cannot send JSON, and a
  // cross-origin JSON fetch needs a CORS preflight this server never grants).
  app.use("/api", (req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD") return next();
    const site = req.header("sec-fetch-site");
    const origin = req.header("origin");
    const sameOrigin = origin === undefined || origin === `${req.protocol}://${req.get("host")}`;
    if ((site && site !== "same-origin" && site !== "none") || !sameOrigin) {
      res.status(403).json({ error: "Cross-site request blocked" });
      return;
    }
    if (req.method === "POST" && !req.is("application/json")) {
      res.status(415).json({ error: "JSON body required" });
      return;
    }
    next();
  });

  app.get("/", (_req, res) => res.redirect("/dashboard"));
  app.get("/favicon.ico", (_req, res) => res.status(204).end());
  app.get("/dashboard", (_req, res) => res.type("html").send(dashboardHtml(context.config)));

  app.get("/api/status", (_req, res) => {
    const tasks = context.tasks.listTasks();
    res.json({
      ok: true,
      name: context.config.appSlug,
      appName: context.config.appName,
      appDescription: context.config.appDescription,
      privacyPolicyUrl: context.config.privacyPolicyUrl,
      supportUrl: context.config.supportUrl,
      runner: context.runnerKind,
      runnerLabel: context.runnerKind === "mock" ? "Mock runner" : "Codex runner",
      runnerMeaning:
        context.runnerKind === "mock"
          ? "Test mode. No real Codex coding is spawned; ContextKM Agent Bridge writes a small verification file."
          : "Live mode. ContextKM Agent Bridge spawns the configured local Codex command in the managed worktree.",
      authMode: context.config.authMode,
      bridgeMode: context.config.bridgeMode,
      publicReviewMode: context.config.publicReviewMode,
      directFileToolsEnabled: context.config.directFileToolsEnabled,
      shellToolEnabled: context.config.shellToolEnabled,
      sessionMcpEnabled: effectiveSessionMcpEnabled(context.config, context.store),
      sessionMcpConfigured: context.config.sessionMcpEnabled,
      trustTunnelMcp: context.config.trustTunnelMcp,
      host: context.config.host,
      port: context.config.port,
      mcpUrl: new URL("/mcp", context.config.publicBaseUrl).href,
      localDashboardUrl: `http://${context.config.host}:${context.config.port}/dashboard`,
      publicBaseUrl: context.config.publicBaseUrl,
      allowedRoots: context.config.allowedRoots,
      allowedHosts: context.config.allowedHosts,
      stateDir: context.config.stateDir,
      worktreeRoot: context.config.worktreeRoot,
      codexCommand: context.config.codexCommand,
      codexArgs: context.config.codexArgs,
      openaiApiKeyConfigured: Boolean(context.config.openaiApiKey),
      logRequests: context.config.logRequests,
      requireLocalApproval: effectiveRequireLocalApproval(context.config, context.store),
      requireLocalApprovalConfigured: context.config.requireLocalApproval,
      secretPathDenylist: context.config.secretPathDenylist,
      maxTaskRuntimeMs: context.config.maxTaskRuntimeMs,
      maxTaskLogBytes: context.config.maxTaskLogBytes,
      maxPatchBytes: context.config.maxPatchBytes,
      maxShellRuntimeMs: context.config.maxShellRuntimeMs,
      maxShellOutputBytes: context.config.maxShellOutputBytes,
      maxFollowupRounds: context.config.maxFollowupRounds,
      maxRelayJobAgeMs: context.config.maxRelayJobAgeMs,
      runnersDisabled: context.store.getSecurityFlag("runners_disabled") === "1",
      folderPermissionCount: context.store.listFolderPermissions().length,
      uptimeSeconds: Math.round((Date.now() - context.startedAt.getTime()) / 1000),
      startedAt: context.startedAt.toISOString(),
      now: new Date().toISOString(),
      dashboardBuild: DASHBOARD_BUILD_ID,
      platform: process.platform,
      node: process.version,
      relay: context.relayStats?.(),
      counts: countTasks(tasks),
    });
  });

  app.get("/api/workspaces", (_req, res) => {
    res.json({ workspaces: context.store.listWorkspaces() });
  });

  app.get("/api/tasks", (req, res, next) => {
    try {
      const workspaceId = stringQuery(req.query.workspaceId);
      res.json({ tasks: context.tasks.listTasks(workspaceId) });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/events", (req, res) => {
    res.json({ events: context.store.listEvents(parseBoundedInt(req.query.limit, 100, 1, 500)) });
  });

  app.get("/api/security/devices", (_req, res) => {
    res.json({ devices: context.store.listDevices() });
  });

  app.get("/api/hosted-agent/status", (_req, res) => {
    const relayUrl = hostedRelayUrl(context.config);
    const statusFile = join(context.config.stateDir, "hosted-agent-status.json");
    const status = readHostedAgentStatus(statusFile);
    res.json({
      relayUrl,
      resource: new URL("/mcp", relayUrl).href,
      command: `target\\release\\codexbridge.exe agent --relay-url ${relayUrl}`,
      statusFile,
      status,
    });
  });

  app.post("/api/hosted-agent/pairing/start", asyncRoute(async (req, res) => {
    const relayUrl = hostedRelayUrl(context.config);
    const deviceName = optionalBodyString(req.body?.deviceName) ?? localDeviceName();
    const pairing = await startHostedRelayPairing(relayUrl, context.config, deviceName);
    const resource = pairing.resource ?? new URL("/mcp", relayUrl).href;
    const shouldLaunchAgent = process.env.CODEXBRIDGE_DASHBOARD_LAUNCH_HOSTED_AGENT !== "0";
    const launch = shouldLaunchAgent
      ? launchHostedAgentWithToken(context.config, relayUrl, pairing.deviceToken)
      : { agentLaunched: false, agentPid: null as number | null, logPath: null as string | null };

    writeHostedAgentStatus(context.config, {
      state: "waiting_for_approval",
      relayUrl,
      resource,
      deviceId: pairing.deviceId,
      expiresAt: pairing.expiresAt,
      pid: launch.agentPid ?? process.pid,
      generatedBy: "dashboard",
      agentLaunched: launch.agentLaunched,
      logPath: launch.logPath,
    });

    res.json({
      pairingCode: pairing.pairingCode,
      deviceId: pairing.deviceId,
      status: pairing.status,
      expiresAt: pairing.expiresAt,
      resource,
      agentLaunched: launch.agentLaunched,
      agentPid: launch.agentPid,
      logPath: launch.logPath,
    });
  }));

  app.post("/api/security/pairing/start", (req, res) => {
    const pairingCode = randomPairingCode();
    const deviceToken = randomBytes(32).toString("base64url");
    const pairing = context.store.startDevicePairing({
      codeHash: hashToken(pairingCode),
      tokenHash: hashToken(deviceToken),
      deviceName: optionalBodyString(req.body?.deviceName) ?? localDeviceName(),
      userLabel: optionalBodyString(req.body?.userLabel),
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    });
    res.json({
      pairingCode,
      deviceToken,
      deviceId: pairing.device.id,
      status: pairing.device.status,
      expiresAt: pairing.pairing.expiresAt,
      resource: new URL("/mcp", context.config.publicBaseUrl).href,
    });
  });

  app.get("/api/security/audit", (req, res) => {
    res.json({ events: context.store.listAuditEvents(parseBoundedInt(req.query.limit, 100, 1, 500)) });
  });

  app.get("/api/security/folder-permissions", (_req, res) => {
    res.json({ permissions: context.store.listFolderPermissions() });
  });

  app.post("/api/security/folder-permissions", (req, res) => {
    if (!req.body || typeof req.body.path !== "string" || !req.body.path.trim()) {
      res.status(400).json({ error: "path is required" });
      return;
    }
    const path = assertAllowedPath(req.body.path, context.config.allowedRoots);
    res.json(context.store.upsertFolderPermission({
      path,
      label: optionalBodyString(req.body.label),
      canView: booleanBody(req.body.canView),
      canEdit: booleanBody(req.body.canEdit),
      canDelete: booleanBody(req.body.canDelete),
    }));
  });

  app.post("/api/security/folder-permissions/:permissionId", (req, res) => {
    const existing = context.store.getFolderPermission(routeParam(req, "permissionId"));
    if (!existing) throw new Error("Unknown folder permission");
    const path = typeof req.body?.path === "string" && req.body.path.trim()
      ? assertAllowedPath(req.body.path, context.config.allowedRoots)
      : existing.path;
    res.json(context.store.upsertFolderPermission({
      id: existing.id,
      path,
      label: optionalBodyString(req.body?.label),
      canView: booleanBody(req.body?.canView),
      canEdit: booleanBody(req.body?.canEdit),
      canDelete: booleanBody(req.body?.canDelete),
    }));
  });

  app.delete("/api/security/folder-permissions/:permissionId", (req, res) => {
    res.json({ ok: context.store.deleteFolderPermission(routeParam(req, "permissionId")) });
  });

  app.post("/api/security/devices/:deviceId/revoke", (req, res) => {
    res.json(context.store.updateDeviceStatus(routeParam(req, "deviceId"), "revoked"));
  });

  app.post("/api/security/devices/:deviceId/pause", (req, res) => {
    res.json(context.store.updateDeviceStatus(routeParam(req, "deviceId"), "paused"));
  });

  app.post("/api/security/devices/:deviceId/resume", (req, res) => {
    res.json(context.store.updateDeviceStatus(routeParam(req, "deviceId"), "active"));
  });

  app.post("/api/security/devices/:deviceId/rotate", (req, res) => {
    const token = randomBytes(32).toString("base64url");
    const device = context.store.rotateDeviceToken(routeParam(req, "deviceId"), hashToken(token));
    res.json({ device, deviceToken: token });
  });

  app.post("/api/security/runners/disable", (_req, res) => {
    context.store.setSecurityFlag("runners_disabled", "1");
    context.store.addAuditEvent({ event: "runners_disabled", payload: {} });
    res.json({ ok: true, runnersDisabled: true });
  });

  app.post("/api/security/runners/enable", (_req, res) => {
    context.store.setSecurityFlag("runners_disabled", "0");
    context.store.addAuditEvent({ event: "runners_enabled", payload: {} });
    res.json({ ok: true, runnersDisabled: false });
  });

  app.post("/api/security/local-approval/manual", (_req, res) => {
    context.store.setSecurityFlag(LOCAL_APPROVAL_FLAG, "1");
    context.store.addAuditEvent({ event: "local_approval_manual", payload: {} });
    res.json({ ok: true, requireLocalApproval: true });
  });

  app.post("/api/security/local-approval/auto", (_req, res) => {
    context.store.setSecurityFlag(LOCAL_APPROVAL_FLAG, "0");
    context.store.addAuditEvent({ event: "local_approval_auto", payload: {} });
    res.json({ ok: true, requireLocalApproval: false });
  });

  app.post("/api/security/session-tools/enable", (_req, res) => {
    context.store.setSecurityFlag(SESSION_MCP_FLAG, "1");
    context.store.addAuditEvent({ event: "session_mcp_enabled", payload: {} });
    res.json({ ok: true, sessionMcpEnabled: true });
  });

  app.post("/api/security/session-tools/disable", (_req, res) => {
    context.store.setSecurityFlag(SESSION_MCP_FLAG, "0");
    context.store.addAuditEvent({ event: "session_mcp_disabled", payload: {} });
    res.json({ ok: true, sessionMcpEnabled: false });
  });

  app.get("/api/doctor", asyncRoute(async (_req, res) => {
    res.json({ checks: await runDoctor(context.config) });
  }));

  app.get("/api/codex-sessions", asyncRoute(async (req, res) => {
    res.json({
      sessions: await context.codexSessions.listLocalSessions(parseBoundedInt(req.query.limit, 50, 1, 200)),
    });
  }));

  app.post("/api/codex-sessions/:sessionId/approve", asyncRoute(async (req, res) => {
    res.json(await context.codexSessions.approveSession(routeParam(req, "sessionId")));
  }));

  app.post("/api/codex-sessions/:sessionId/revoke", asyncRoute(async (req, res) => {
    context.codexSessions.revokeSession(routeParam(req, "sessionId"));
    res.json({ ok: true });
  }));

  app.get("/api/codex-sessions/:sessionId/read", asyncRoute(async (req, res) => {
    res.json(await context.codexSessions.readSession({
      sessionId: routeParam(req, "sessionId"),
      maxTurns: parseBoundedInt(req.query.maxTurns, 16, 1, 100),
      maxBytes: parseBoundedInt(req.query.maxBytes, 120_000, 1, 500_000),
      includeOutputs: parseBooleanQuery(req.query.includeOutputs),
      requireApproval: false,
    }));
  }));

  app.post("/api/codex-sessions/:sessionId/send", asyncRoute(async (req, res) => {
    if (!req.body || typeof req.body.prompt !== "string" || !req.body.prompt.trim()) {
      res.status(400).json({ error: "prompt is required" });
      return;
    }
    res.json(await context.codexSessions.sendMessage({
      sessionId: routeParam(req, "sessionId"),
      prompt: req.body.prompt,
    }));
  }));

  app.get("/api/codex-session-runs/:runId", asyncRoute(async (req, res) => {
    res.json(await context.codexSessions.getRun(routeParam(req, "runId")));
  }));

  app.get("/api/codex-session-runs/:runId/log", asyncRoute(async (req, res) => {
    res.json({
      log: await context.codexSessions.readRunLog(
        routeParam(req, "runId"),
        parseBoundedInt(req.query.maxBytes, 80_000, 1, 500_000),
      ),
    });
  }));

  app.post("/api/codex-session-runs/:runId/cancel", asyncRoute(async (req, res) => {
    res.json(await context.codexSessions.cancelRun(routeParam(req, "runId")));
  }));

  app.get("/api/tasks/:taskId", asyncRoute(async (req, res) => {
    res.json(await context.tasks.getTask(routeParam(req, "taskId")));
  }));

  app.get("/api/tasks/:taskId/log", asyncRoute(async (req, res) => {
    res.json({
      log: await context.tasks.readTaskLog(
        routeParam(req, "taskId"),
        parseBoundedInt(req.query.maxBytes, 80_000, 1, 500_000),
      ),
    });
  }));

  app.get("/api/tasks/:taskId/changes", asyncRoute(async (req, res) => {
    res.json(await context.tasks.showChanges(
      routeParam(req, "taskId"),
      parseBoundedInt(req.query.patchMaxBytes, 120_000, 1, 1_000_000),
    ));
  }));

  app.post("/api/workspaces/open", asyncRoute(async (req, res) => {
    if (!req.body || typeof req.body.path !== "string") {
      res.status(400).json({ error: "path is required" });
      return;
    }
    const result = await context.workspaces.openWorkspace(req.body.path);
    res.json({
      workspaceId: result.workspace.id,
      root: result.workspace.root,
      permission: result.permission,
      agentsFiles: result.agentsFiles,
      availableAgentsFiles: result.availableAgentsFiles,
    });
  }));

  app.post("/api/tasks", asyncRoute(async (req, res) => {
    if (!req.body || typeof req.body.workspaceId !== "string" || typeof req.body.prompt !== "string") {
      res.status(400).json({ error: "workspaceId and prompt are required" });
      return;
    }
    const baseRef = typeof req.body.baseRef === "string" && req.body.baseRef.trim() ? req.body.baseRef : undefined;
    res.json(await context.tasks.createTask({
      workspaceId: req.body.workspaceId,
      prompt: req.body.prompt,
      baseRef,
    }));
  }));

  app.post("/api/tasks/:taskId/approve", asyncRoute(async (req, res) => {
    res.json(await context.tasks.approveFollowup({ taskId: routeParam(req, "taskId"), approve: true }));
  }));

  app.post("/api/tasks/:taskId/apply", asyncRoute(async (req, res) => {
    res.json(await context.tasks.applyChangesToSource(routeParam(req, "taskId")));
  }));

  app.post("/api/tasks/:taskId/local-approve", asyncRoute(async (req, res) => {
    res.json(await context.tasks.approveLocalTask(routeParam(req, "taskId")));
  }));

  app.post("/api/tasks/:taskId/followup", asyncRoute(async (req, res) => {
    if (!req.body || typeof req.body.prompt !== "string" || !req.body.prompt.trim()) {
      res.status(400).json({ error: "prompt is required" });
      return;
    }
    res.json(await context.tasks.approveFollowup({ taskId: routeParam(req, "taskId"), prompt: req.body.prompt }));
  }));

  app.post("/api/tasks/:taskId/cancel", asyncRoute(async (req, res) => {
    res.json(await context.tasks.cancelTask(routeParam(req, "taskId")));
  }));

  app.use("/api", (error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const message = error instanceof Error ? error.message : String(error);
    res.status(400).json({ error: message });
  });
}

function asyncRoute(
  handler: (req: express.Request, res: express.Response) => Promise<void>,
): express.RequestHandler {
  return (req, res, next) => {
    void handler(req, res).catch(next);
  };
}

function stringQuery(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function routeParam(req: express.Request, key: string): string {
  const value = req.params[key];
  if (typeof value !== "string" || !value.trim()) throw new Error(`${key} is required`);
  return value;
}

function parseBoundedInt(value: unknown, fallback: number, min: number, max: number): number {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function parseBooleanQuery(value: unknown): boolean {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === "string" && ["1", "true", "yes", "on"].includes(raw.toLowerCase());
}

function booleanBody(value: unknown): boolean {
  return value === true || value === "true" || value === "1" || value === "on";
}

function optionalBodyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function readHostedAgentStatus(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return { state: "crashed", error: "Hosted agent status file could not be read" };
  }
}

function writeHostedAgentStatus(config: AppConfig, status: Record<string, unknown>): void {
  const statusFile = join(config.stateDir, "hosted-agent-status.json");
  mkdirSync(dirname(statusFile), { recursive: true });
  writeFileSync(
    statusFile,
    `${JSON.stringify({ ...status, updatedAt: new Date().toISOString() }, null, 2)}\n`,
    "utf8",
  );
}

function hostedRelayUrl(config: AppConfig): string {
  return config.relayUrl ?? "https://agent.contextkm.com";
}

async function startHostedRelayPairing(
  relayUrl: string,
  config: AppConfig,
  deviceName: string,
): Promise<{
  pairingCode: string;
  deviceToken: string;
  deviceId: string;
  status: string;
  expiresAt: string;
  resource?: string;
}> {
  const response = await fetch(new URL("/agent/pairing/start", relayUrl), {
    method: "POST",
    headers: { "content-type": "application/json", ...cloudflareHeaders(config) },
    body: JSON.stringify({ deviceName }),
  });
  const body = await parseJsonResponse(response);
  if (!isHostedPairingResponse(body)) throw new Error("Hosted relay returned an invalid pairing response");
  return body;
}

function isHostedPairingResponse(value: unknown): value is {
  pairingCode: string;
  deviceToken: string;
  deviceId: string;
  status: string;
  expiresAt: string;
  resource?: string;
} {
  if (!value || typeof value !== "object") return false;
  const body = value as Record<string, unknown>;
  return typeof body.pairingCode === "string"
    && typeof body.deviceToken === "string"
    && typeof body.deviceId === "string"
    && typeof body.status === "string"
    && typeof body.expiresAt === "string"
    && (body.resource === undefined || typeof body.resource === "string");
}

function launchHostedAgentWithToken(
  config: AppConfig,
  relayUrl: string,
  deviceToken: string,
): { agentLaunched: boolean; agentPid: number | null; logPath: string } {
  const appRoot = process.cwd();
  const cliPath = join(appRoot, "dist", "cli.js");
  if (!existsSync(cliPath)) throw new Error(`Built CLI is missing: ${cliPath}. Run npm run build first.`);

  const runtimeDir = join(appRoot, ".runtime");
  mkdirSync(runtimeDir, { recursive: true });
  stopExistingHostedAgent(join(runtimeDir, "codexbridge-agent.pid"));

  const logPath = join(appRoot, "codexbridge-agent.log");
  const stdout = openSync(logPath, "a");
  const stderr = openSync(logPath, "a");
  try {
    const child = spawn(process.execPath, [cliPath, "agent", "--relay-url", relayUrl], {
      cwd: appRoot,
      detached: true,
      env: {
        ...process.env,
        CODEXBRIDGE_AGENT_TOKEN: deviceToken,
        CODEXBRIDGE_AUTH_MODE: "tunnel",
        CODEXBRIDGE_PUBLIC_BASE_URL: relayUrl,
        CODEXBRIDGE_RELAY_URL: relayUrl,
        CODEXBRIDGE_STATE_DIR: config.stateDir,
        CODEXBRIDGE_ALLOWED_ROOTS: config.allowedRoots.join(","),
        CODEXBRIDGE_WORKTREE_ROOT: config.worktreeRoot,
        CODEXBRIDGE_RUNNER: config.runner,
        CODEXBRIDGE_CODEX_COMMAND: config.codexCommand,
        CODEXBRIDGE_CODEX_ARGS_JSON: JSON.stringify(config.codexArgs),
        CODEXBRIDGE_PUBLIC_REVIEW_MODE: config.publicReviewMode ? "1" : "0",
        CODEXBRIDGE_SESSION_MCP_TOOLS: config.sessionMcpEnabled ? "1" : "0",
        CODEXBRIDGE_DIRECT_FILE_TOOLS: config.directFileToolsEnabled ? "1" : "0",
        CODEXBRIDGE_SHELL_TOOL: config.shellToolEnabled ? "1" : "0",
        CODEXBRIDGE_MAX_SHELL_RUNTIME_MS: String(config.maxShellRuntimeMs),
        CODEXBRIDGE_MAX_SHELL_OUTPUT_BYTES: String(config.maxShellOutputBytes),
        CODEXBRIDGE_REQUIRE_LOCAL_APPROVAL: config.requireLocalApproval ? "1" : "0",
      },
      stdio: ["ignore", stdout, stderr],
      windowsHide: true,
    });
    child.unref();
    const pid = child.pid ?? null;
    if (pid !== null) writeFileSync(join(runtimeDir, "codexbridge-agent.pid"), `${pid}\n`, "utf8");
    return { agentLaunched: true, agentPid: pid, logPath };
  } finally {
    closeSync(stdout);
    closeSync(stderr);
  }
}

function stopExistingHostedAgent(pidFile: string): void {
  if (!existsSync(pidFile)) return;
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // The PID file is best-effort; stale PIDs should not block creating a new pairing code.
  }
}

async function parseJsonResponse(response: Response): Promise<unknown> {
  const text = await response.text();
  const data = text ? JSON.parse(text) : {};
  if (!response.ok) {
    throw new Error(typeof data === "object" && data && "error" in data ? String(data.error) : response.statusText);
  }
  return data;
}

function cloudflareHeaders(config: AppConfig): Record<string, string> {
  if (!config.cloudflareAccessClientId || !config.cloudflareAccessClientSecret) return {};
  return {
    "CF-Access-Client-Id": config.cloudflareAccessClientId,
    "CF-Access-Client-Secret": config.cloudflareAccessClientSecret,
  };
}

function randomPairingCode(): string {
  return randomBytes(5).toString("base64url").replace(/[^A-Z0-9]/gi, "").slice(0, 8).toUpperCase().padEnd(8, "7");
}

function localDeviceName(): string {
  return `${process.platform}-${process.env.COMPUTERNAME ?? process.env.HOSTNAME ?? "local-agent"}`;
}

function countTasks(tasks: TaskRecord[]): Record<TaskState | "total", number> {
  const counts: Record<TaskState | "total", number> = {
    total: tasks.length,
    awaiting_local_approval: 0,
    queued: 0,
    running: 0,
    needs_review: 0,
    approved: 0,
    followup_requested: 0,
    failed: 0,
    cancelled: 0,
  };
  for (const task of tasks) counts[task.state] += 1;
  return counts;
}

function htmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function dashboardHtml(config: AppConfig): string {
  const appName = htmlEscape(config.appName);
  return String.raw`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="codexbridge-dashboard-build" content="${DASHBOARD_BUILD_ID}">
  <title>${appName} Control Center</title>
  <style>${dashboardCss()}</style>
</head>
<body>
  <div class="app">
    <aside class="rail">
      <div class="brand">
        <div class="mark" aria-hidden="true">◆</div>
        <div class="brand-text">
          <strong>${appName}</strong>
          <span>Control Center</span>
        </div>
      </div>

      <nav class="nav" aria-label="Primary">
        <button class="nav-btn active" data-nav="overview" type="button"><span class="nav-ico">⌂</span>Overview<span class="nav-count hidden" id="navAttention">0</span></button>
        <button class="nav-btn" data-nav="tasks" type="button"><span class="nav-ico">▤</span>Tasks</button>
        <button class="nav-btn" data-nav="review" type="button"><span class="nav-ico">◧</span>Review</button>
        <button class="nav-btn" data-nav="sessions" type="button"><span class="nav-ico">≣</span>Sessions</button>
        <button class="nav-btn" data-nav="devices" type="button"><span class="nav-ico">▣</span>Devices</button>
        <button class="nav-btn" data-nav="security" type="button"><span class="nav-ico">⛉</span>Security</button>
        <button class="nav-btn" data-nav="settings" type="button"><span class="nav-ico">⚙</span>Settings</button>
      </nav>

      <div class="rail-foot">
        <div class="rail-root">
          <label>Current root</label>
          <div id="railRoot" class="mono">Loading…</div>
        </div>
        <p>ChatGPT reaches only approved MCP tools. Runner work happens in managed Git worktrees; approval mode is controlled in Security.</p>
      </div>
    </aside>

    <div class="content">
      <header class="topbar">
        <div class="topbar-title">
          <h1 id="viewTitle">Overview</h1>
          <div class="muted" id="lastUpdated">Connecting…</div>
        </div>
        <div class="topbar-status">
          <span class="status-chip" id="chipServer"><span class="dot"></span><span>Server</span></span>
          <span class="status-chip" id="chipRunner"><span class="dot"></span><span>Runner</span></span>
          <span class="status-chip" id="chipTunnel"><span class="dot"></span><span>Tunnel</span></span>
          <button class="btn ghost" id="refreshBtn" type="button"><span class="spin hidden"></span>Refresh</button>
        </div>
      </header>

      <div class="banner error hidden" id="errorBanner" role="alert">
        <span id="errorBannerText"></span>
        <button class="banner-x" id="errorBannerClose" type="button" aria-label="Dismiss">×</button>
      </div>

      <main class="views">
        <!-- OVERVIEW -->
        <section class="view" data-view="overview">
          <div class="banner warn hidden" id="mockBanner" role="status">
            <div><strong>Mock runner active.</strong> <span id="mockBannerText"></span></div>
          </div>

          <h2 class="section-label">Needs your attention</h2>
          <div id="attentionZone" class="attention"></div>

          <h2 class="section-label">System</h2>
          <div class="grid metrics" id="metricGrid"></div>

          <div class="grid two">
            <div class="panel">
              <div class="panel-head"><h3>Connection chain</h3><button class="btn ghost sm" id="copyMcpBtn" type="button">Copy MCP URL</button></div>
              <div class="panel-body">
                <div class="chain" id="connectionChain"></div>
                <div class="kv-grid" id="connectionKv"></div>
              </div>
            </div>
            <div class="panel">
              <div class="panel-head"><h3>Recent activity</h3></div>
              <div class="panel-body"><div class="feed" id="overviewEvents"></div></div>
            </div>
          </div>
        </section>

        <!-- TASKS -->
        <section class="view hidden" data-view="tasks">
          <div class="grid two">
            <div class="panel">
              <div class="panel-head"><h3>Delegate a task</h3></div>
              <div class="panel-body">
                <form id="taskForm" class="form">
                  <div class="field">
                    <label for="workspacePath">Workspace path</label>
                    <input id="workspacePath" name="workspacePath" class="mono" placeholder="C:\path\to\your\repo" autocomplete="off">
                  </div>
                  <div class="field">
                    <label for="taskBaseRef">Base ref <span class="muted">(optional)</span></label>
                    <input id="taskBaseRef" name="taskBaseRef" class="mono" placeholder="HEAD" autocomplete="off">
                  </div>
                  <div class="field">
                    <label for="taskPrompt">Prompt for the local runner</label>
                    <textarea id="taskPrompt" name="taskPrompt" placeholder="Describe the change to run in an isolated worktree…"></textarea>
                  </div>
                  <div class="row">
                    <button class="btn primary" type="submit"><span class="spin hidden"></span>Create task</button>
                    <button class="btn" type="button" id="openOnlyBtn">Open workspace only</button>
                  </div>
                </form>
              </div>
            </div>
            <div class="panel">
              <div class="panel-head"><h3>Pipeline</h3><span class="muted sm">live counts by stage</span></div>
              <div class="panel-body"><div class="pipeline" id="pipeline"></div></div>
            </div>
          </div>

          <div class="panel">
            <div class="panel-head">
              <h3>Task board</h3>
              <div class="row">
                <button class="btn ghost sm" id="pollBtn" type="button"><span class="spin hidden"></span>Poll active</button>
              </div>
            </div>
            <div class="panel-body"><div class="board" id="taskBoard"></div></div>
          </div>
        </section>

        <!-- REVIEW -->
        <section class="view hidden" data-view="review">
          <div class="grid review">
            <div class="panel">
              <div class="panel-head"><h3>Transactions</h3></div>
              <div class="table-wrap">
                <table>
                  <thead><tr><th>Task</th><th>State</th><th>Workspace</th><th>Runner</th><th>Updated</th></tr></thead>
                  <tbody id="taskRows"></tbody>
                </table>
              </div>
            </div>
            <div class="panel">
              <div class="panel-head">
                <h3>Review workspace</h3>
                <div class="row">
                  <button class="btn primary sm" id="approveBtn" type="button" disabled>Approve</button>
                  <button class="btn sm" id="applyTaskBtn" type="button" disabled>Apply to source</button>
                  <button class="btn sm" id="followupBtn" type="button" disabled>Follow-up</button>
                  <button class="btn danger sm" id="cancelBtn" type="button" disabled>Cancel</button>
                </div>
              </div>
              <div class="panel-body">
                <div class="tabs" role="tablist" aria-label="Task detail">
                  <button class="tab active" role="tab" data-tab="summary" type="button">Summary</button>
                  <button class="tab" role="tab" data-tab="log" type="button">Log</button>
                  <button class="tab" role="tab" data-tab="patch" type="button">Patch</button>
                </div>
                <div id="taskDetail"></div>
              </div>
            </div>
          </div>
        </section>

        <!-- SESSIONS -->
        <section class="view hidden" data-view="sessions">
          <div class="grid two">
            <div class="panel">
              <div class="panel-head"><h3>Codex sessions</h3><button class="btn ghost sm" id="refreshSessionsBtn" type="button">Refresh</button></div>
              <div class="table-wrap">
                <table>
                  <thead><tr><th>Session</th><th>Approval</th><th>Workspace</th><th>Updated</th></tr></thead>
                  <tbody id="sessionRows"></tbody>
                </table>
              </div>
            </div>
            <div class="panel">
              <div class="panel-head">
                <h3>Session bridge</h3>
                <div class="row">
                  <button class="btn primary sm" id="approveSessionBtn" type="button" disabled>Approve</button>
                  <button class="btn danger sm" id="revokeSessionBtn" type="button" disabled>Revoke</button>
                </div>
              </div>
              <div class="panel-body">
                <div class="banner info compact">
                  <div><strong>Careful mode.</strong> Continuing an approved session resumes that exact Codex thread in its original workspace — separate from managed worktree tasks, and it may edit that original checkout.</div>
                </div>
                <div id="sessionDetail" class="empty">Select a local Codex session to preview and approve it.</div>
                <div class="row">
                  <button class="btn sm" id="readSessionBtn" type="button" disabled>Read preview</button>
                  <button class="btn ghost sm" id="copySessionIdBtn" type="button" disabled>Copy session ID</button>
                </div>
                <pre id="sessionPreview" class="code">No session preview loaded.</pre>
                <div class="field">
                  <label for="sessionPrompt">Prompt to send into this exact session</label>
                  <textarea id="sessionPrompt" placeholder="Ask Codex to continue this approved local session…"></textarea>
                </div>
                <div class="row">
                  <button class="btn primary sm" id="sendSessionBtn" type="button" disabled><span class="spin hidden"></span>Send</button>
                  <button class="btn sm" id="pollSessionRunBtn" type="button" disabled>Poll run</button>
                  <button class="btn danger sm" id="cancelSessionRunBtn" type="button" disabled>Cancel run</button>
                </div>
                <pre id="sessionRunLog" class="code">No continuation run yet.</pre>
              </div>
            </div>
          </div>
        </section>

        <!-- DEVICES -->
        <section class="view hidden" data-view="devices">
          <div class="panel">
            <div class="panel-head">
              <h3>Hosted ChatGPT connection</h3>
              <button class="btn ghost sm" id="refreshHostedAgentBtn" type="button">Refresh</button>
            </div>
            <div class="panel-body">
              <div class="kv-grid">
                <div><span>Agent state</span><strong id="hostedAgentState">Unknown</strong></div>
                <div><span>Resource</span><strong><code class="mono" id="hostedAgentResource">https://agent.contextkm.com/mcp</code></strong></div>
              </div>
              <div class="callout">
                <strong>Start or reconnect hosted ChatGPT</strong>
                <code class="mono" id="hostedAgentCommand">target\release\codexbridge.exe agent --relay-url https://agent.contextkm.com</code>
                <span id="hostedAgentUpdated" class="muted sm">No hosted agent status yet.</span>
                <span id="hostedAgentError" class="danger-text sm"></span>
              </div>
            </div>
          </div>
          <div class="panel">
            <div class="panel-head">
              <h3>Paired devices</h3>
              <div class="row">
                <button class="btn sm" id="startPairingBtn" type="button">New hosted pairing code</button>
                <button class="btn ghost sm" id="refreshDevicesBtn" type="button">Refresh</button>
              </div>
            </div>
            <div class="panel-body">
              <div class="callout" id="pairingResult">
                <strong>No active pairing code.</strong>
                <span>Generate a hosted code here, then paste it into the ChatGPT connector approval page. The code expires after 10 minutes and is shown only once.</span>
              </div>
            </div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>Device</th><th>Status</th><th>User</th><th>Last seen</th><th>Actions</th></tr></thead>
                <tbody id="deviceRows"></tbody>
              </table>
            </div>
          </div>
        </section>

        <!-- SECURITY -->
        <section class="view hidden" data-view="security">
          <div class="grid two">
            <div class="panel">
              <div class="panel-head"><h3>Execution policy</h3></div>
              <div class="panel-body">
                <div class="kv-grid" id="policyGrid"></div>
                <h4>Task approval mode</h4>
                <p class="muted sm">Manual mode asks you before Codex starts each new task. Auto mode starts approved-folder tasks immediately in managed worktrees.</p>
                <div class="row">
                  <button class="btn" id="manualApprovalBtn" type="button">Manual mode</button>
                  <button class="btn primary" id="autoApprovalBtn" type="button">Auto mode</button>
                </div>
                <div class="divider"></div>
                <div class="row">
                  <button class="btn danger" id="disableRunnersBtn" type="button">Disable runners</button>
                  <button class="btn" id="enableRunnersBtn" type="button">Enable runners</button>
                </div>
                <div class="divider"></div>
                <h4>Session bridge</h4>
                <p class="muted sm">Private mode only. When enabled, GPT can list, read, and send prompts into approved Codex sessions through MCP. Public review should keep this disabled.</p>
                <div class="row">
                  <button class="btn" id="enableSessionToolsBtn" type="button">Enable session bridge</button>
                  <button class="btn danger" id="disableSessionToolsBtn" type="button">Disable session bridge</button>
                </div>
              </div>
            </div>
            <div class="panel">
              <div class="panel-head"><h3>Security checklist</h3></div>
              <div class="panel-body">
                <div class="kv-grid" id="securityGrid"></div>
                <p class="muted sm">Cloudflare should provide DNS, Full/Strict TLS, WAF rate limits for /mcp and OAuth routes, and optional Access/service-token protection for /agent/* only.</p>
              </div>
            </div>
          </div>
          <div class="panel">
            <div class="panel-head"><h3>Audit log</h3></div>
            <div class="panel-body"><div class="feed" id="auditList"></div></div>
          </div>
          <div class="panel">
            <div class="panel-head">
              <h3>Exposed folders</h3>
              <button class="btn ghost sm" id="refreshPermissionsBtn" type="button">Refresh</button>
            </div>
            <div class="panel-body">
              <form id="folderPermissionForm" class="form">
                <div class="grid two tight">
                  <div class="field">
                    <label for="permissionPath">Folder path</label>
                    <input id="permissionPath" class="mono" placeholder="C:\Users\you\projects\my-project" autocomplete="off">
                  </div>
                  <div class="field">
                    <label for="permissionLabel">Label <span class="muted">(optional)</span></label>
                    <input id="permissionLabel" placeholder="Production app, docs repo, sandbox..." autocomplete="off">
                  </div>
                </div>
                <div class="permission-switches" aria-label="Folder permissions">
                  <label><input id="permissionView" type="checkbox" checked> <span>View files</span></label>
                  <label><input id="permissionEdit" type="checkbox"> <span>Run edit tasks</span></label>
                  <label><input id="permissionDelete" type="checkbox"> <span>Allow file deletion</span></label>
                </div>
                <div class="row">
                  <button class="btn primary" id="savePermissionBtn" type="submit">Expose folder</button>
                  <button class="btn hidden" id="cancelPermissionEditBtn" type="button">Cancel edit</button>
                </div>
                <p class="muted sm">Allowed roots are the outer fence. Exposed folders are what GPT can actually open. Edit tasks run in managed worktrees and still require review.</p>
              </form>
              <div class="table-wrap" style="margin-top:var(--s4)">
                <table>
                  <thead><tr><th>Folder</th><th>Permissions</th><th>Updated</th><th>Actions</th></tr></thead>
                  <tbody id="folderPermissionRows"></tbody>
                </table>
              </div>
            </div>
          </div>
        </section>

        <!-- SETTINGS -->
        <section class="view hidden" data-view="settings">
          <div class="grid two">
            <div class="panel">
              <div class="panel-head"><h3>Doctor checks</h3><button class="btn ghost sm" id="doctorBtn" type="button"><span class="spin hidden"></span>Run doctor</button></div>
              <div class="panel-body"><div class="feed" id="doctorList"></div></div>
            </div>
            <div class="panel">
              <div class="panel-head"><h3>Configuration</h3></div>
              <div class="panel-body">
                <div class="kv-grid" id="settingsGrid"></div>
                <div class="kv"><label>Allowed roots</label><div id="allowedRoots"></div></div>
                <div class="kv"><label>Launch command</label><code id="launchCommand" class="mono">—</code></div>
              </div>
            </div>
          </div>
        </section>
      </main>
    </div>
  </div>

  <div class="modal-root hidden" id="modalRoot" role="dialog" aria-modal="true"></div>
  <div class="toast" id="toast" role="status" aria-live="polite"></div>

  <script>${dashboardScript()}</script>
</body>
</html>`;
}

function dashboardCss(): string {
  return String.raw`
    :root {
      color-scheme: dark;
      --bg: #0b0e14;
      --surface: #131722;
      --surface-2: #1a2030;
      --surface-3: #222a3d;
      --border: #2a3244;
      --border-soft: #1e2636;
      --ink: #e7eaf2;
      --muted: #8b94a8;
      --faint: #5c6577;
      --accent: #4c8dff;
      --accent-ink: #0b0e14;
      --accent-soft: rgba(76,141,255,0.14);
      --good: #3ecf8e; --good-soft: rgba(62,207,142,0.13);
      --info: #4c8dff; --info-soft: rgba(76,141,255,0.13);
      --warn: #f0b429; --warn-soft: rgba(240,180,41,0.13);
      --bad: #f0616d; --bad-soft: rgba(240,97,109,0.13);
      --review: #b08cff; --review-soft: rgba(176,140,255,0.13);
      --s1: 4px; --s2: 8px; --s3: 12px; --s4: 16px; --s5: 24px; --s6: 32px;
      --r-sm: 8px; --r-md: 10px; --r-lg: 14px;
      --ease: 150ms cubic-bezier(.2,.7,.3,1);
      --shadow: 0 1px 2px rgba(0,0,0,0.4), 0 12px 32px rgba(0,0,0,0.28);
      --mono: "Cascadia Mono", "SFMono-Regular", Consolas, ui-monospace, monospace;
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
      font-size: 14px;
    }

    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; background: var(--bg); color: var(--ink); }
    h1,h2,h3,h4 { margin: 0; font-weight: 700; letter-spacing: -0.01em; }
    h1 { font-size: 22px; }
    h3 { font-size: 15px; }
    p { margin: 0; }
    button, input, textarea, select { font: inherit; color: inherit; }
    .mono, code, pre { font-family: var(--mono); }
    .muted { color: var(--muted); }
    .danger-text { color: var(--bad); }
    .sm { font-size: 12px; }
    .hidden { display: none !important; }
    .row { display: flex; flex-wrap: wrap; gap: var(--s2); align-items: center; }
    .tight { gap: var(--s3); }
    .divider { height: 1px; background: var(--line); margin: var(--s1) 0; }
    ::-webkit-scrollbar { width: 10px; height: 10px; }
    ::-webkit-scrollbar-thumb { background: var(--surface-3); border-radius: 999px; }
    :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 6px; }

    .app { display: grid; grid-template-columns: 248px minmax(0,1fr); min-height: 100vh; }

    .rail {
      background: linear-gradient(180deg, #0d111a 0%, #0b0e14 100%);
      border-right: 1px solid var(--border-soft);
      position: sticky; top: 0; height: 100vh;
      padding: var(--s5) var(--s4);
      display: flex; flex-direction: column; gap: var(--s5);
    }
    .brand { display: grid; grid-template-columns: 36px 1fr; gap: var(--s3); align-items: center; }
    .mark {
      width: 36px; height: 36px; border-radius: var(--r-md);
      background: linear-gradient(135deg, var(--accent), #2f6fe0);
      color: #fff; display: grid; place-items: center; font-size: 16px;
      box-shadow: 0 6px 18px rgba(76,141,255,0.35);
    }
    .brand-text strong { display: block; font-size: 15px; line-height: 1.1; }
    .brand-text span { display: block; color: var(--muted); font-size: 12px; margin-top: 2px; }

    .nav { display: grid; gap: 3px; }
    .nav-btn {
      border: 0; background: transparent; color: var(--muted);
      display: flex; align-items: center; gap: var(--s3);
      min-height: 38px; padding: 0 var(--s3); border-radius: var(--r-sm);
      text-align: left; cursor: pointer; transition: var(--ease); font-size: 14px;
    }
    .nav-ico { width: 18px; text-align: center; opacity: 0.85; font-size: 14px; }
    .nav-btn:hover { background: var(--surface-2); color: var(--ink); }
    .nav-btn.active { background: var(--accent-soft); color: var(--ink); box-shadow: inset 2px 0 0 var(--accent); }
    .nav-count {
      margin-left: auto; background: var(--warn); color: #1a1300;
      font-size: 11px; font-weight: 800; min-width: 18px; height: 18px;
      border-radius: 999px; display: grid; place-items: center; padding: 0 5px;
    }

    .rail-foot { margin-top: auto; display: grid; gap: var(--s3); color: var(--faint); font-size: 12px; line-height: 1.5; }
    .rail-root { background: var(--surface); border: 1px solid var(--border-soft); border-radius: var(--r-sm); padding: var(--s3); }
    .rail-root label { display: block; color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 4px; }
    .rail-root .mono { font-size: 12px; color: var(--ink); overflow-wrap: anywhere; }

    .content { min-width: 0; display: flex; flex-direction: column; }
    .topbar {
      position: sticky; top: 0; z-index: 5;
      display: flex; justify-content: space-between; align-items: center; gap: var(--s4);
      padding: var(--s4) var(--s5);
      background: rgba(11,14,20,0.85); backdrop-filter: blur(8px);
      border-bottom: 1px solid var(--border-soft);
    }
    .topbar-status { display: flex; flex-wrap: wrap; gap: var(--s2); align-items: center; justify-content: flex-end; }
    .status-chip {
      display: inline-flex; align-items: center; gap: var(--s2);
      border: 1px solid var(--border); background: var(--surface);
      border-radius: 999px; padding: 5px 11px; font-size: 12px; white-space: nowrap;
    }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--faint); flex: 0 0 auto; }
    .dot.good { background: var(--good); box-shadow: 0 0 0 3px var(--good-soft); }
    .dot.info { background: var(--info); box-shadow: 0 0 0 3px var(--info-soft); }
    .dot.warn { background: var(--warn); box-shadow: 0 0 0 3px var(--warn-soft); }
    .dot.bad { background: var(--bad); box-shadow: 0 0 0 3px var(--bad-soft); }
    .dot.review { background: var(--review); box-shadow: 0 0 0 3px var(--review-soft); }

    .views { padding: var(--s5); display: grid; gap: var(--s5); align-content: start; }
    .section-label { font-size: 12px; text-transform: uppercase; letter-spacing: 0.07em; color: var(--muted); font-weight: 700; }
    .view { display: grid; gap: var(--s5); }
    .callout {
      display: grid; gap: var(--s2); padding: var(--s3);
      border: 1px solid var(--border); border-radius: var(--r-sm);
      background: var(--surface); color: var(--muted);
    }
    .callout strong { color: var(--ink); }

    .grid { display: grid; gap: var(--s4); min-width: 0; }
    .two { grid-template-columns: repeat(2, minmax(0,1fr)); align-items: start; }
    .review { grid-template-columns: minmax(0,0.85fr) minmax(0,1.15fr); align-items: start; }
    .metrics { grid-template-columns: repeat(5, minmax(140px,1fr)); }

    .panel { background: var(--surface); border: 1px solid var(--border); border-radius: var(--r-lg); box-shadow: var(--shadow); overflow: hidden; min-width: 0; }
    .panel-head { display: flex; justify-content: space-between; align-items: center; gap: var(--s3); padding: var(--s4) var(--s4); border-bottom: 1px solid var(--border-soft); min-height: 56px; }
    .panel-body { padding: var(--s4); display: grid; gap: var(--s4); }

    .metric { background: var(--surface); border: 1px solid var(--border); border-radius: var(--r-md); padding: var(--s4); display: grid; gap: var(--s1); align-content: start; min-height: 92px; }
    .metric label { color: var(--muted); font-size: 12px; }
    .metric strong { font-size: 26px; line-height: 1.05; overflow-wrap: anywhere; }
    .metric .sub { color: var(--muted); font-size: 12px; }
    .metric.emphasis { background: linear-gradient(135deg, var(--accent-soft), transparent); border-color: rgba(76,141,255,0.35); }
    .metric.runner-mock { background: linear-gradient(135deg, var(--warn-soft), transparent); border-color: rgba(240,180,41,0.4); }
    .metric.runner-codex { background: linear-gradient(135deg, var(--good-soft), transparent); border-color: rgba(62,207,142,0.4); }

    .btn {
      border: 1px solid var(--border); background: var(--surface-2); color: var(--ink);
      min-height: 36px; border-radius: var(--r-sm); padding: 0 var(--s3);
      cursor: pointer; display: inline-flex; align-items: center; gap: var(--s2);
      white-space: nowrap; transition: var(--ease); font-size: 13px;
    }
    .btn:hover { background: var(--surface-3); border-color: #34405a; }
    .btn.sm { min-height: 30px; font-size: 12px; }
    .btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); font-weight: 600; }
    .btn.primary:hover { background: #5f9bff; }
    .btn.ghost { background: transparent; }
    .btn.danger { color: var(--bad); border-color: rgba(240,97,109,0.4); background: var(--bad-soft); }
    .btn.danger:hover { background: rgba(240,97,109,0.2); }
    .btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .spin { width: 13px; height: 13px; border-radius: 50%; border: 2px solid currentColor; border-top-color: transparent; animation: spin 0.7s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }

    .badge {
      display: inline-flex; align-items: center; gap: 5px;
      border-radius: 999px; padding: 3px 9px; font-size: 11px; font-weight: 700; white-space: nowrap;
      background: var(--surface-3); color: var(--muted);
    }
    .badge::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
    .badge.queued, .badge.followup_requested, .badge.awaiting_local_approval, .badge.pending { background: var(--warn-soft); color: var(--warn); }
    .badge.running { background: var(--info-soft); color: var(--info); }
    .badge.needs_review { background: var(--review-soft); color: var(--review); }
    .badge.approved, .badge.active { background: var(--good-soft); color: var(--good); }
    .badge.failed, .badge.cancelled, .badge.revoked { background: var(--bad-soft); color: var(--bad); }

    .banner { display: flex; gap: var(--s3); align-items: flex-start; justify-content: space-between; border-radius: var(--r-md); padding: var(--s3) var(--s4); line-height: 1.5; border: 1px solid var(--border); }
    .banner.compact { padding: var(--s3); }
    .banner.info { background: var(--info-soft); border-color: rgba(76,141,255,0.35); }
    .banner.warn { background: var(--warn-soft); border-color: rgba(240,180,41,0.4); color: #f4d68a; }
    .banner.error { background: var(--bad-soft); border-color: rgba(240,97,109,0.45); color: #f6a9af; margin: 0 var(--s5); }
    .banner-x { border: 0; background: transparent; color: inherit; font-size: 18px; cursor: pointer; line-height: 1; }

    .attention { display: grid; gap: var(--s3); grid-template-columns: repeat(auto-fill, minmax(320px,1fr)); }
    .att-card { background: var(--surface); border: 1px solid var(--border); border-left: 3px solid var(--warn); border-radius: var(--r-md); padding: var(--s4); display: grid; gap: var(--s2); }
    .att-card .att-kind { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--warn); font-weight: 700; }
    .att-card .att-body { color: var(--muted); font-size: 13px; line-height: 1.45; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
    .att-clear { display: flex; align-items: center; gap: var(--s3); background: var(--good-soft); border: 1px solid rgba(62,207,142,0.3); border-radius: var(--r-md); padding: var(--s4); color: var(--good); font-weight: 600; }

    .chain { display: grid; grid-template-columns: repeat(4, minmax(0,1fr)); gap: var(--s2); margin-bottom: var(--s4); }
    .node { border: 1px solid var(--border-soft); background: var(--surface-2); border-radius: var(--r-sm); padding: var(--s3); display: grid; gap: 6px; }
    .node .node-top { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); }
    .node strong { font-size: 13px; overflow-wrap: anywhere; }
    .node .caption { color: var(--faint); font-size: 11px; line-height: 1.4; overflow-wrap: anywhere; }

    .kv-grid { display: grid; grid-template-columns: repeat(2, minmax(0,1fr)); gap: var(--s2); }
    .kv { border: 1px solid var(--border-soft); background: var(--surface-2); border-radius: var(--r-sm); padding: var(--s3); min-width: 0; }
    .kv label { display: block; color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; margin-bottom: 4px; }
    .kv code, .kv .mono { display: block; font-size: 12px; overflow-wrap: anywhere; color: var(--ink); }

    .pipeline { display: grid; grid-template-columns: repeat(2, 1fr); gap: var(--s2); }
    .stage { border: 1px solid var(--border-soft); background: var(--surface-2); border-radius: var(--r-sm); padding: var(--s3); display: grid; gap: 2px; }
    .stage .stage-top { display: flex; justify-content: space-between; align-items: baseline; }
    .stage strong { font-size: 13px; }
    .stage .stage-n { font-size: 20px; font-weight: 800; }
    .stage .muted { font-size: 11px; }

    .board { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px,1fr)); gap: var(--s3); }
    .lane { background: var(--surface-2); border: 1px solid var(--border-soft); border-radius: var(--r-md); padding: var(--s3); display: grid; gap: var(--s2); align-content: start; min-height: 140px; }
    .lane-title { display: flex; justify-content: space-between; font-size: 12px; font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .task-card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--r-sm); padding: var(--s3); cursor: pointer; display: grid; gap: 6px; transition: var(--ease); }
    .task-card:hover { border-color: #38445e; }
    .task-card.active { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
    .task-id { font-size: 12px; color: var(--muted); overflow-wrap: anywhere; }
    .task-prompt { color: var(--ink); font-size: 13px; line-height: 1.4; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }

    .table-wrap { overflow: auto; }
    table { width: 100%; min-width: 640px; border-collapse: collapse; }
    th, td { text-align: left; vertical-align: top; padding: 11px var(--s3); border-bottom: 1px solid var(--border-soft); font-size: 13px; }
    th { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; position: sticky; top: 0; background: var(--surface); }
    tbody tr[data-id] { cursor: pointer; transition: var(--ease); }
    tbody tr[data-id]:hover { background: var(--surface-2); }
    tbody tr.selected { background: var(--accent-soft); }

    .form { display: grid; gap: var(--s3); }
    .field { display: grid; gap: 6px; }
    .field label { color: var(--muted); font-size: 12px; }
    input, textarea, select { width: 100%; border: 1px solid var(--border); border-radius: var(--r-sm); padding: 10px 11px; background: var(--surface-2); color: var(--ink); min-width: 0; transition: var(--ease); }
    input:focus, textarea:focus { border-color: var(--accent); background: var(--surface); }
    input::placeholder, textarea::placeholder { color: var(--faint); }
    textarea { min-height: 120px; resize: vertical; }
    .permission-switches {
      display: flex; flex-wrap: wrap; gap: var(--s2);
      margin: var(--s2) 0;
    }
    .permission-switches label {
      min-height: 34px; display: inline-flex; align-items: center; gap: 8px;
      padding: 0 var(--s3); border: 1px solid var(--border);
      border-radius: var(--r-sm); background: var(--surface-2);
      color: var(--ink); cursor: pointer; user-select: none;
    }
    .permission-switches input { accent-color: var(--accent); width: auto; }

    pre.code { margin: 0; border-radius: var(--r-md); padding: var(--s3); background: #0a0d14; border: 1px solid var(--border-soft); color: #d7dcea; max-height: 360px; overflow: auto; white-space: pre-wrap; line-height: 1.5; font-size: 12px; }
    .diff { margin: 0; border-radius: var(--r-md); border: 1px solid var(--border-soft); background: #0a0d14; max-height: 420px; overflow: auto; font-size: 12px; line-height: 1.5; font-family: var(--mono); }
    .diff .dl { display: block; padding: 0 var(--s3); white-space: pre-wrap; word-break: break-all; }
    .diff .add { background: rgba(62,207,142,0.12); color: #9fe9c4; }
    .diff .del { background: rgba(240,97,109,0.12); color: #f4a6ac; }
    .diff .hunk { color: var(--review); background: rgba(176,140,255,0.08); }
    .diff .ctx { color: var(--muted); }

    .empty { border: 1px dashed var(--border); background: var(--surface-2); border-radius: var(--r-md); padding: var(--s4); color: var(--muted); line-height: 1.5; font-size: 13px; }

    .tabs { display: flex; gap: var(--s1); border-bottom: 1px solid var(--border-soft); }
    .tab { border: 0; background: transparent; color: var(--muted); padding: 8px var(--s3); cursor: pointer; border-bottom: 2px solid transparent; margin-bottom: -1px; transition: var(--ease); font-size: 13px; }
    .tab:hover { color: var(--ink); }
    .tab.active { color: var(--ink); border-bottom-color: var(--accent); }

    .feed { display: grid; gap: var(--s1); }
    .feed-row { display: grid; grid-template-columns: 138px minmax(0,1fr); gap: var(--s3); padding: 9px 0; border-bottom: 1px solid var(--border-soft); font-size: 13px; }
    .feed-row:last-child { border-bottom: 0; }
    .feed-row .when { color: var(--faint); font-size: 12px; }
    .feed-row strong { font-weight: 600; }
    .feed-row .meta { color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }

    .toast { position: fixed; right: var(--s5); bottom: var(--s5); max-width: min(420px, calc(100vw - 36px)); background: var(--surface-3); color: var(--ink); border: 1px solid var(--border); border-radius: var(--r-md); padding: 11px var(--s4); box-shadow: var(--shadow); opacity: 0; transform: translateY(10px); transition: var(--ease); pointer-events: none; overflow-wrap: anywhere; z-index: 50; }
    .toast.show { opacity: 1; transform: translateY(0); }

    .modal-root { position: fixed; inset: 0; background: rgba(5,7,12,0.66); display: grid; place-items: center; z-index: 60; padding: var(--s4); }
    .modal { background: var(--surface); border: 1px solid var(--border); border-radius: var(--r-lg); box-shadow: var(--shadow); width: min(520px, 100%); display: grid; gap: var(--s4); padding: var(--s5); }
    .modal h3 { font-size: 16px; }
    .modal .modal-actions { display: flex; justify-content: flex-end; gap: var(--s2); }

    @media (prefers-reduced-motion: reduce) { * { transition: none !important; animation: none !important; } }

    @media (max-width: 1180px) {
      .metrics { grid-template-columns: repeat(2, minmax(140px,1fr)); }
      .two, .review { grid-template-columns: 1fr; }
      .chain { grid-template-columns: repeat(2, 1fr); }
    }
    @media (max-width: 760px) {
      .app { grid-template-columns: 1fr; }
      .rail { position: static; height: auto; }
      .nav { grid-auto-flow: column; overflow-x: auto; }
      .nav-btn { white-space: nowrap; }
      .rail-foot { display: none; }
      .topbar { flex-direction: column; align-items: flex-start; }
      .views { padding: var(--s4); }
      .kv-grid, .chain, .pipeline { grid-template-columns: 1fr; }
      .feed-row { grid-template-columns: 1fr; }
    }
  `;
}

function dashboardScript(): string {
  return String.raw`
    const VIEWS = ["overview", "tasks", "review", "sessions", "devices", "security", "settings"];
    const VIEW_TITLES = { overview: "Overview", tasks: "Tasks", review: "Review", sessions: "Sessions", devices: "Devices", security: "Security", settings: "Settings" };

    const state = {
      status: null,
      tasks: [],
      events: [],
      auditEvents: [],
      workspaces: [],
      devices: [],
      hostedAgent: null,
      folderPermissions: [],
      codexSessions: [],
      doctor: [],
      route: "overview",
      loaded: false,
      selectedTaskId: null,
      selectedDetail: null,
      selectedSessionId: null,
      selectedSessionPreview: null,
      selectedSessionRun: null,
      selectedSessionRunLog: "",
      editingPermissionId: null,
      lastPairing: null,
      activeTab: "summary"
    };

    const lanes = [
      ["awaiting_local_approval", "Local approval"],
      ["queued", "Queued"],
      ["running", "Running"],
      ["needs_review", "Needs review"],
      ["followup_requested", "Follow-up"],
      ["approved", "Approved"],
      ["failed", "Failed"],
      ["cancelled", "Cancelled"]
    ];

    const $ = (id) => document.getElementById(id);

    /* ---------- router ---------- */
    function currentRoute() {
      const h = (location.hash || "").replace(/^#\/?/, "");
      return VIEWS.indexOf(h) >= 0 ? h : "overview";
    }
    function navigate(route) {
      location.hash = "#/" + (VIEWS.indexOf(route) >= 0 ? route : "overview");
    }
    function applyRoute() {
      state.route = currentRoute();
      document.querySelectorAll("[data-view]").forEach((sec) => sec.classList.toggle("hidden", sec.dataset.view !== state.route));
      document.querySelectorAll("[data-nav]").forEach((btn) => {
        const on = btn.dataset.nav === state.route;
        btn.classList.toggle("active", on);
        if (on) btn.setAttribute("aria-current", "page"); else btn.removeAttribute("aria-current");
      });
      $("viewTitle").textContent = VIEW_TITLES[state.route] || "Overview";
    }
    window.addEventListener("hashchange", applyRoute);
    document.querySelectorAll("[data-nav]").forEach((btn) => btn.addEventListener("click", () => navigate(btn.dataset.nav)));
    document.querySelectorAll("[data-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.activeTab = btn.dataset.tab;
        document.querySelectorAll("[data-tab]").forEach((t) => t.classList.toggle("active", t === btn));
        renderTaskDetail();
      });
      btn.addEventListener("keydown", (event) => {
        const tabs = Array.from(document.querySelectorAll("[data-tab]"));
        const i = tabs.indexOf(btn);
        if (event.key === "ArrowRight") tabs[(i + 1) % tabs.length].focus();
        if (event.key === "ArrowLeft") tabs[(i - 1 + tabs.length) % tabs.length].focus();
      });
    });

    /* ---------- wiring ---------- */
    $("refreshBtn").addEventListener("click", () => withSpin($("refreshBtn"), () => refreshAll(true)));
    $("pollBtn").addEventListener("click", () => withSpin($("pollBtn"), pollActiveTasks));
    $("doctorBtn").addEventListener("click", () => withSpin($("doctorBtn"), () => loadDoctor(true)));
    $("copyMcpBtn").addEventListener("click", () => copyText(state.status ? state.status.mcpUrl : "", "MCP URL copied"));
    $("refreshSessionsBtn").addEventListener("click", () => loadSessions(true));
    $("refreshDevicesBtn").addEventListener("click", () => loadSecurity(true));
    $("refreshHostedAgentBtn").addEventListener("click", () => loadHostedAgent(true));
    $("startPairingBtn").addEventListener("click", startPairingCode);
    $("refreshPermissionsBtn").addEventListener("click", () => loadSecurity(true));
    $("folderPermissionForm").addEventListener("submit", (event) => { event.preventDefault(); saveFolderPermission(); });
    $("cancelPermissionEditBtn").addEventListener("click", resetPermissionForm);
    $("permissionEdit").addEventListener("change", syncPermissionChecks);
    $("permissionDelete").addEventListener("change", syncPermissionChecks);
    $("permissionView").addEventListener("change", syncPermissionChecks);
    $("disableRunnersBtn").addEventListener("click", () => confirmModal("Disable runners?", "ChatGPT-delegated tasks will not execute until you re-enable runners.", "Disable", true, () => setRunnersDisabled(true)));
    $("enableRunnersBtn").addEventListener("click", () => setRunnersDisabled(false));
    $("manualApprovalBtn").addEventListener("click", () => setLocalApprovalMode(true));
    $("autoApprovalBtn").addEventListener("click", () => confirmModal("Enable Auto mode?", "New tasks from ChatGPT will start Codex immediately for exposed folders with edit permission. Tasks still run in managed worktrees and remain reviewable before merge.", "Enable Auto", false, () => setLocalApprovalMode(false)));
    $("enableSessionToolsBtn").addEventListener("click", () => confirmModal("Enable session bridge tools?", "GPT will be able to list, read, and send prompts into approved Codex sessions through MCP. Existing session approvals still apply.", "Enable", false, () => setSessionToolsEnabled(true)));
    $("disableSessionToolsBtn").addEventListener("click", () => setSessionToolsEnabled(false));
    $("approveSessionBtn").addEventListener("click", approveSelectedSession);
    $("revokeSessionBtn").addEventListener("click", revokeSelectedSession);
    $("readSessionBtn").addEventListener("click", () => readSelectedSession(true));
    $("copySessionIdBtn").addEventListener("click", () => copyText(state.selectedSessionId || "", "Session ID copied"));
    $("sendSessionBtn").addEventListener("click", () => withSpin($("sendSessionBtn"), sendSelectedSessionMessage));
    $("pollSessionRunBtn").addEventListener("click", () => pollSelectedSessionRun(true));
    $("cancelSessionRunBtn").addEventListener("click", cancelSelectedSessionRun);
    $("openOnlyBtn").addEventListener("click", openWorkspaceOnly);
    $("taskForm").addEventListener("submit", (event) => { event.preventDefault(); withSpin(event.submitter, createTaskFromForm); });
    $("approveBtn").addEventListener("click", () => taskAction("approve"));
    $("applyTaskBtn").addEventListener("click", () => confirmModal("Apply changes to source?", "This writes the reviewed worktree diff into the original source checkout. Git will check the patch before applying it.", "Apply", false, applySelectedTaskChanges));
    $("cancelBtn").addEventListener("click", () => confirmModal("Cancel task?", "This stops the runner and marks the task cancelled.", "Cancel task", true, () => taskAction("cancel")));
    $("followupBtn").addEventListener("click", requestFollowup);
    $("errorBannerClose").addEventListener("click", () => $("errorBanner").classList.add("hidden"));

    async function withSpin(button, fn) {
      const spin = button && button.querySelector ? button.querySelector(".spin") : null;
      if (spin) spin.classList.remove("hidden");
      if (button) button.disabled = true;
      try { await fn(); } finally {
        if (spin) spin.classList.add("hidden");
        if (button) button.disabled = false;
      }
    }

    /* ---------- data ---------- */
    async function refreshAll(showToast) {
      const [status, workspaces, tasks, events, sessions, devices, hostedAgent, permissions, audit] = await Promise.all([
        getJson("/api/status"),
        getJson("/api/workspaces"),
        getJson("/api/tasks"),
        getJson("/api/events?limit=80"),
        getJson("/api/codex-sessions?limit=80"),
        getJson("/api/security/devices"),
        getJson("/api/hosted-agent/status"),
        getJson("/api/security/folder-permissions"),
        getJson("/api/security/audit?limit=80")
      ]);
      state.status = status;
      state.workspaces = workspaces.workspaces || [];
      state.tasks = tasks.tasks || [];
      state.events = events.events || [];
      state.codexSessions = sessions.sessions || [];
      state.devices = devices.devices || [];
      state.hostedAgent = hostedAgent;
      state.folderPermissions = permissions.permissions || [];
      state.auditEvents = audit.events || [];
      state.loaded = true;
      render();
      if (state.selectedTaskId) await loadTaskDetail(state.selectedTaskId, false);
      if (state.selectedSessionRun && state.selectedSessionRun.state === "running") await pollSelectedSessionRun(false);
      if (showToast) toast("Dashboard refreshed");
    }

    async function loadSessions(showToast) {
      const sessions = await getJson("/api/codex-sessions?limit=80");
      state.codexSessions = sessions.sessions || [];
      renderSessions();
      if (showToast) toast("Codex sessions refreshed");
    }

    async function loadSecurity(showToast) {
      const [devices, hostedAgent, permissions, audit] = await Promise.all([
        getJson("/api/security/devices"),
        getJson("/api/hosted-agent/status"),
        getJson("/api/security/folder-permissions"),
        getJson("/api/security/audit?limit=80")
      ]);
      state.devices = devices.devices || [];
      state.hostedAgent = hostedAgent;
      state.folderPermissions = permissions.permissions || [];
      state.auditEvents = audit.events || [];
      renderDevices();
      renderFolderPermissions();
      renderSecurity();
      renderAttention();
      if (showToast) toast("Security controls refreshed");
    }

    async function loadHostedAgent(showToast) {
      state.hostedAgent = await getJson("/api/hosted-agent/status");
      renderHostedAgent();
      if (showToast) toast("Hosted agent status refreshed");
    }

    async function loadDoctor(showToast) {
      const data = await getJson("/api/doctor");
      state.doctor = data.checks || [];
      renderDoctor();
      if (showToast) toast("Doctor checks refreshed");
    }

    async function pollActiveTasks() {
      const active = state.tasks.filter((task) => task.state === "queued" || task.state === "running");
      await Promise.all(active.map((task) => getJson("/api/tasks/" + encodeURIComponent(task.id)).catch(() => null)));
      await refreshAll(false);
      toast(active.length ? "Polled " + active.length + " active task(s)" : "No active tasks");
    }

    async function openWorkspaceOnly() {
      const path = $("workspacePath").value.trim();
      if (!path) return toast("Workspace path is required");
      const result = await postJson("/api/workspaces/open", { path });
      toast("Workspace opened: " + result.workspaceId);
      await refreshAll(false);
    }

    async function createTaskFromForm() {
      const path = $("workspacePath").value.trim();
      const prompt = $("taskPrompt").value.trim();
      const baseRef = $("taskBaseRef").value.trim();
      if (!path || !prompt) return toast("Workspace path and prompt are required");
      const workspace = await postJson("/api/workspaces/open", { path });
      const body = { workspaceId: workspace.workspaceId, prompt };
      if (baseRef) body.baseRef = baseRef;
      const task = await postJson("/api/tasks", body);
      state.selectedTaskId = task.id;
      $("taskPrompt").value = "";
      toast("Task created: " + shortId(task.id));
      await refreshAll(false);
      await loadTaskDetail(task.id, false);
      navigate("review");
    }

    async function taskAction(action) {
      if (!state.selectedTaskId) return;
      await postJson("/api/tasks/" + encodeURIComponent(state.selectedTaskId) + "/" + action, {});
      toast(action === "approve" ? "Task approved" : "Task cancelled");
      await refreshAll(false);
    }

    async function applySelectedTaskChanges() {
      if (!state.selectedTaskId) return;
      const result = await postJson("/api/tasks/" + encodeURIComponent(state.selectedTaskId) + "/apply", {});
      toast("Applied " + ((result.summary && result.summary.files) || 0) + " file(s) to source");
      await refreshAll(false);
      await loadTaskDetail(state.selectedTaskId, false);
    }

    async function approveLocalTask(taskId) {
      const task = await postJson("/api/tasks/" + encodeURIComponent(taskId) + "/local-approve", {});
      state.selectedTaskId = task.id;
      toast("Task locally approved");
      await refreshAll(false);
      await loadTaskDetail(task.id, false);
    }

    async function cancelTask(taskId) {
      await postJson("/api/tasks/" + encodeURIComponent(taskId) + "/cancel", {});
      toast("Task cancelled");
      await refreshAll(false);
    }

    async function setRunnersDisabled(disabled) {
      await postJson(disabled ? "/api/security/runners/disable" : "/api/security/runners/enable", {});
      toast(disabled ? "Runners disabled" : "Runners enabled");
      await refreshAll(false);
    }

    async function setLocalApprovalMode(manual) {
      await postJson(manual ? "/api/security/local-approval/manual" : "/api/security/local-approval/auto", {});
      toast(manual ? "Manual approval mode enabled" : "Auto approval mode enabled");
      await refreshAll(false);
    }

    async function setSessionToolsEnabled(enabled) {
      await postJson(enabled ? "/api/security/session-tools/enable" : "/api/security/session-tools/disable", {});
      toast(enabled ? "Session bridge tools enabled for new MCP connections" : "Session bridge tools disabled");
      await refreshAll(false);
    }

    async function setDeviceStatus(deviceId, action) {
      const result = await postJson("/api/security/devices/" + encodeURIComponent(deviceId) + "/" + action, {});
      if (action === "rotate" && result.deviceToken) {
        await copyText(result.deviceToken, "New device token copied");
      } else {
        toast("Device " + action + " complete");
      }
      await loadSecurity(false);
    }

    async function startPairingCode() {
      const result = await postJson("/api/hosted-agent/pairing/start", {});
      state.lastPairing = result;
      state.hostedAgent = await getJson("/api/hosted-agent/status");
      renderPairingResult();
      renderHostedAgent();
      await copyText(result.pairingCode || "", "Pairing code copied");
      await loadSecurity(false);
    }

    async function saveFolderPermission() {
      syncPermissionChecks();
      const path = $("permissionPath").value.trim();
      if (!path) return toast("Folder path is required");
      const body = {
        path,
        label: $("permissionLabel").value.trim(),
        canView: $("permissionView").checked,
        canEdit: $("permissionEdit").checked,
        canDelete: $("permissionDelete").checked
      };
      const url = state.editingPermissionId
        ? "/api/security/folder-permissions/" + encodeURIComponent(state.editingPermissionId)
        : "/api/security/folder-permissions";
      await postJson(url, body);
      toast(state.editingPermissionId ? "Folder permission updated" : "Folder exposed to GPT");
      resetPermissionForm();
      await loadSecurity(false);
    }

    function editFolderPermission(permissionId) {
      const permission = state.folderPermissions.find((item) => item.id === permissionId);
      if (!permission) return;
      state.editingPermissionId = permission.id;
      $("permissionPath").value = permission.path || "";
      $("permissionLabel").value = permission.label || "";
      $("permissionView").checked = Boolean(permission.canView);
      $("permissionEdit").checked = Boolean(permission.canEdit);
      $("permissionDelete").checked = Boolean(permission.canDelete);
      $("savePermissionBtn").textContent = "Save permission";
      $("cancelPermissionEditBtn").classList.remove("hidden");
      navigate("security");
    }

    async function deleteFolderPermission(permissionId) {
      const response = await fetch("/api/security/folder-permissions/" + encodeURIComponent(permissionId), { method: "DELETE" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || response.statusText);
      if (state.editingPermissionId === permissionId) resetPermissionForm();
      toast("Folder exposure revoked");
      await loadSecurity(false);
    }

    function resetPermissionForm() {
      state.editingPermissionId = null;
      $("folderPermissionForm").reset();
      $("permissionView").checked = true;
      $("permissionEdit").checked = false;
      $("permissionDelete").checked = false;
      $("savePermissionBtn").textContent = "Expose folder";
      $("cancelPermissionEditBtn").classList.add("hidden");
    }

    function syncPermissionChecks() {
      if ($("permissionDelete").checked) {
        $("permissionEdit").checked = true;
        $("permissionView").checked = true;
      }
      if ($("permissionEdit").checked) $("permissionView").checked = true;
      if (!$("permissionView").checked) {
        $("permissionEdit").checked = false;
        $("permissionDelete").checked = false;
      }
    }

    function requestFollowup() {
      if (!state.selectedTaskId) return;
      promptModal("Follow-up task", "Prompt for the local runner", "Describe the follow-up change…", "Create follow-up", async (prompt) => {
        if (!prompt || !prompt.trim()) return;
        const task = await postJson("/api/tasks/" + encodeURIComponent(state.selectedTaskId) + "/followup", { prompt });
        state.selectedTaskId = task.id;
        toast("Follow-up task created");
        await refreshAll(false);
        await loadTaskDetail(task.id, false);
      });
    }

    async function selectSession(sessionId, showToast) {
      state.selectedSessionId = sessionId;
      state.selectedSessionPreview = null;
      state.selectedSessionRunLog = "";
      renderSessions();
      await readSelectedSession(showToast || false);
    }

    async function approveSelectedSession() {
      if (!state.selectedSessionId) return;
      await postJson("/api/codex-sessions/" + encodeURIComponent(state.selectedSessionId) + "/approve", {});
      toast("Session approved for MCP");
      await loadSessions(false);
    }

    async function revokeSelectedSession() {
      if (!state.selectedSessionId) return;
      await postJson("/api/codex-sessions/" + encodeURIComponent(state.selectedSessionId) + "/revoke", {});
      toast("Session approval revoked");
      await loadSessions(false);
    }

    async function readSelectedSession(showToast) {
      if (!state.selectedSessionId) return;
      state.selectedSessionPreview = await getJson("/api/codex-sessions/" + encodeURIComponent(state.selectedSessionId) + "/read?maxTurns=16&maxBytes=120000");
      renderSessions();
      if (showToast) toast("Session preview loaded");
    }

    async function sendSelectedSessionMessage() {
      if (!state.selectedSessionId) return;
      const prompt = $("sessionPrompt").value.trim();
      if (!prompt) return toast("Session prompt is required");
      const run = await postJson("/api/codex-sessions/" + encodeURIComponent(state.selectedSessionId) + "/send", { prompt });
      state.selectedSessionRun = run;
      $("sessionPrompt").value = "";
      toast("Continuation run started");
      await pollSelectedSessionRun(false);
    }

    async function pollSelectedSessionRun(showToast) {
      if (!state.selectedSessionRun) return;
      const run = await getJson("/api/codex-session-runs/" + encodeURIComponent(state.selectedSessionRun.id));
      const log = await getJson("/api/codex-session-runs/" + encodeURIComponent(run.id) + "/log?maxBytes=80000").catch((error) => ({ log: error.message }));
      state.selectedSessionRun = run;
      state.selectedSessionRunLog = log.log || "";
      renderSessions();
      if (showToast) toast("Session run polled");
    }

    async function cancelSelectedSessionRun() {
      if (!state.selectedSessionRun) return;
      const run = await postJson("/api/codex-session-runs/" + encodeURIComponent(state.selectedSessionRun.id) + "/cancel", {});
      state.selectedSessionRun = run;
      await pollSelectedSessionRun(false);
      toast("Session run cancelled");
    }

    async function loadTaskDetail(taskId, showToast) {
      state.selectedTaskId = taskId;
      const task = await getJson("/api/tasks/" + encodeURIComponent(taskId));
      const [log, changes] = await Promise.all([
        getJson("/api/tasks/" + encodeURIComponent(taskId) + "/log?maxBytes=80000").catch((error) => ({ log: error.message })),
        getJson("/api/tasks/" + encodeURIComponent(taskId) + "/changes?patchMaxBytes=120000").catch((error) => ({ error: error.message }))
      ]);
      state.selectedDetail = { task, log: log.log || "", changes };
      renderTaskDetail();
      renderBoard();
      renderTaskTable();
      if (showToast) toast("Task loaded");
    }

    async function getJson(url) {
      const response = await fetch(url);
      const text = await response.text();
      const data = text ? JSON.parse(text) : {};
      if (!response.ok) throw new Error(data.error || response.statusText);
      return data;
    }

    async function postJson(url, body) {
      const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const text = await response.text();
      const data = text ? JSON.parse(text) : {};
      if (!response.ok) throw new Error(data.error || response.statusText);
      return data;
    }

    /* ---------- render ---------- */
    function render() {
      renderTopBar();
      renderAttention();
      renderMetrics();
      renderConnection();
      renderPipeline();
      renderBoard();
      renderTaskTable();
      renderTaskDetail();
      renderSessions();
      renderHostedAgent();
      renderDevices();
      renderPairingResult();
      renderFolderPermissions();
      renderSecurity();
      renderOverviewEvents();
      renderSettings();
    }

    function renderTopBar() {
      const status = state.status || {};
      $("lastUpdated").textContent = status.now ? "Updated " + formatDate(status.now) + " · " + (status.uptimeSeconds === undefined ? "" : formatDuration(status.uptimeSeconds)) : "No status yet";
      setChip("chipServer", status.ok ? "good" : "bad", status.ok ? (status.bridgeMode === "relay" ? "Relay running" : "Server running") : "Server offline");
      setChip("chipRunner", status.runner === "mock" ? "warn" : "good", status.runner === "mock" ? "Mock runner" : "Codex runner");
      setChip("chipTunnel", status.trustTunnelMcp ? "info" : "good", status.trustTunnelMcp ? "Tunnel trusted" : "OAuth checked");
      $("railRoot").textContent = (status.allowedRoots || [])[0] || "No allowed root";
      const workspacePath = (state.workspaces[0] && state.workspaces[0].root) || (status.allowedRoots || [])[0] || "";
      if (workspacePath && !$("workspacePath").value) $("workspacePath").value = workspacePath;
    }

    function setChip(id, tone, text) {
      const chip = $(id);
      const dot = chip.querySelector(".dot");
      dot.className = "dot " + tone;
      chip.querySelector("span:last-child").textContent = text;
    }

    function renderAttention() {
      const zone = $("attentionZone");
      const items = [];
      state.tasks.filter((t) => t.state === "awaiting_local_approval").forEach((task) => {
        items.push({ kind: "Task awaiting approval", title: shortId(task.id), body: task.prompt || "", actions: [
          { label: "Approve & run", primary: true, fn: () => approveLocalTask(task.id) },
          { label: "Cancel", danger: true, fn: () => confirmModal("Cancel task?", "This rejects the delegated task.", "Cancel task", true, () => cancelTask(task.id)) }
        ] });
      });
      state.devices.filter((d) => d.status === "pending").forEach((device) => {
        items.push({ kind: "Device pairing", title: device.name || device.id, body: "A device is waiting to be paired. Review it in Devices.", actions: [
          { label: "Review device", fn: () => navigate("devices") }
        ] });
      });
      if (state.loaded && !state.folderPermissions.length) {
        items.push({ kind: "No folders exposed", title: "GPT has no workspace access", body: "Add an exposed folder in Security before ChatGPT can open or inspect local files.", actions: [
          { label: "Open Security", primary: true, fn: () => navigate("security") }
        ] });
      }
      if (state.status && state.status.sessionMcpEnabled) {
        items.push({ kind: "Session bridge enabled", title: "Approved Codex sessions are MCP-visible", body: "Keep this off for public review. Manage approved sessions and turn the bridge off in Security when you finish private testing.", actions: [
          { label: "Review sessions", fn: () => navigate("sessions") },
          { label: "Open Security", fn: () => navigate("security") }
        ] });
      }

      const count = items.length;
      const nav = $("navAttention");
      nav.textContent = String(count);
      nav.classList.toggle("hidden", count === 0);

      if (!count) {
        zone.innerHTML = '<div class="att-clear"><span class="dot good"></span> All clear — nothing is waiting on you.</div>';
        return;
      }
      zone.innerHTML = "";
      items.forEach((item) => {
        const card = document.createElement("article");
        card.className = "att-card";
        card.innerHTML =
          '<div class="att-kind">' + escapeHtml(item.kind) + '</div>' +
          '<strong class="mono">' + escapeHtml(item.title) + '</strong>' +
          '<div class="att-body">' + escapeHtml(item.body) + '</div>' +
          '<div class="row"></div>';
        const row = card.querySelector(".row");
        item.actions.forEach((action) => {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "btn sm" + (action.primary ? " primary" : "") + (action.danger ? " danger" : "");
          button.textContent = action.label;
          button.addEventListener("click", action.fn);
          row.appendChild(button);
        });
        zone.appendChild(card);
      });
    }

    function renderMetrics() {
      const status = state.status || {};
      const counts = status.counts || {};
      const active = (counts.awaiting_local_approval || 0) + (counts.queued || 0) + (counts.running || 0);
      const runnerMock = status.runner === "mock";
      $("metricGrid").innerHTML =
        metricTile("emphasis", "Connection", status.ok ? "Online" : "Offline", status.uptimeSeconds === undefined ? "—" : formatDuration(status.uptimeSeconds)) +
        metricTile(runnerMock ? "runner-mock" : "runner-codex", "Runner mode", runnerMock ? "Mock" : (status.runner || "—"), runnerMock ? "test mode, fake coding" : "real local runner") +
        metricTile("", "Active", String(active), "queued or running") +
        metricTile("", "Needs review", String(counts.needs_review || 0), "waiting on you") +
        metricTile("", "Exposed folders", String((state.folderPermissions || []).length), "GPT-visible scopes") +
        metricTile("", "Total", String(counts.total || 0), "task transactions");

      $("mockBanner").classList.toggle("hidden", !runnerMock);
      if (runnerMock) $("mockBannerText").textContent = (status.runnerMeaning || "") + " Restart with CODEXBRIDGE_RUNNER=codex for real coding.";
    }

    function metricTile(cls, label, value, sub) {
      return '<div class="metric ' + cls + '"><label>' + escapeHtml(label) + '</label><strong>' + escapeHtml(value) + '</strong><span class="sub">' + escapeHtml(sub) + '</span></div>';
    }

    function renderConnection() {
      const status = state.status || {};
      $("connectionChain").innerHTML =
        chainNode("good", "Local server", status.ok ? "Running" : "Offline", status.bridgeMode === "relay" ? "Hosted relay waits for the Windows agent" : (status.localDashboardUrl || "-")) +
        chainNode("warn", "Tunnel / relay", status.bridgeMode === "relay" ? "Hosted relay" : (status.trustTunnelMcp ? "Trusted path" : "OAuth path"), status.publicBaseUrl || "-") +
        chainNode("info", "ChatGPT MCP", status.mcpUrl ? "Available" : "-", "Task tools only, no direct file writes") +
        chainNode("review", "Runner", status.runnerLabel || status.runner || "-", status.runnerMeaning || "-");
      $("connectionKv").innerHTML =
        kv("MCP endpoint", status.mcpUrl || "-") +
        kv("Dashboard", status.localDashboardUrl || "-") +
        kv("State directory", status.stateDir || "-") +
        kv("Worktree root", status.worktreeRoot || "-");
    }

    function chainNode(tone, label, value, caption) {
      return '<div class="node"><div class="node-top"><span class="dot ' + tone + '"></span>' + escapeHtml(label) + '</div><strong>' + escapeHtml(value) + '</strong><div class="caption">' + escapeHtml(caption) + '</div></div>';
    }
    function kv(label, value) {
      return '<div class="kv"><label>' + escapeHtml(label) + '</label><code>' + escapeHtml(value) + '</code></div>';
    }

    function renderPipeline() {
      const counts = state.status ? (state.status.counts || {}) : {};
      $("pipeline").innerHTML = lanes.map((entry) => {
        const key = entry[0], label = entry[1];
        return '<div class="stage"><div class="stage-top"><strong>' + escapeHtml(label) + '</strong><span class="stage-n">' + (counts[key] || 0) + '</span></div><div class="muted">' + escapeHtml(stageHint(key)) + '</div></div>';
      }).join("");
    }

    function renderBoard() {
      const board = $("taskBoard");
      const byState = {};
      lanes.forEach((entry) => byState[entry[0]] = []);
      state.tasks.forEach((task) => { (byState[task.state] = byState[task.state] || []).push(task); });
      board.innerHTML = "";
      lanes.forEach((entry) => {
        const key = entry[0], label = entry[1];
        const laneTasks = byState[key] || [];
        const lane = document.createElement("div");
        lane.className = "lane";
        lane.innerHTML = '<div class="lane-title"><span>' + escapeHtml(label) + '</span><span>' + laneTasks.length + '</span></div>';
        if (!laneTasks.length) lane.insertAdjacentHTML("beforeend", '<div class="empty">No tasks.</div>');
        laneTasks.forEach((task) => lane.appendChild(taskCard(task)));
        board.appendChild(lane);
      });
    }

    function taskCard(task) {
      const card = document.createElement("article");
      card.className = "task-card" + (task.id === state.selectedTaskId ? " active" : "");
      card.innerHTML =
        '<div class="task-id mono">' + escapeHtml(shortId(task.id)) + '</div>' +
        '<span class="badge ' + escapeHtml(task.state) + '">' + escapeHtml(labelForState(task.state)) + '</span>' +
        '<div class="task-prompt">' + escapeHtml(task.prompt || "") + '</div>' +
        '<div class="muted sm">' + escapeHtml(formatDate(task.updatedAt)) + '</div>';
      card.addEventListener("click", () => { loadTaskDetail(task.id, true); navigate("review"); });
      return card;
    }

    function renderTaskTable() {
      const rows = $("taskRows");
      if (!state.tasks.length) { rows.innerHTML = '<tr><td colspan="5" class="muted">No task transactions yet.</td></tr>'; return; }
      rows.innerHTML = "";
      state.tasks.forEach((task) => {
        const row = document.createElement("tr");
        row.dataset.id = task.id;
        if (task.id === state.selectedTaskId) row.className = "selected";
        row.innerHTML =
          '<td><div class="task-id mono">' + escapeHtml(shortId(task.id)) + '</div><div class="muted sm">' + escapeHtml(task.baseRef || "") + '</div></td>' +
          '<td><span class="badge ' + escapeHtml(task.state) + '">' + escapeHtml(labelForState(task.state)) + '</span></td>' +
          '<td>' + escapeHtml(compactPath(task.sourceRoot || "")) + '</td>' +
          '<td>' + escapeHtml(task.runnerKind || "-") + '</td>' +
          '<td class="muted sm">' + escapeHtml(formatDate(task.updatedAt)) + '</td>';
        row.addEventListener("click", () => loadTaskDetail(task.id, true));
        rows.appendChild(row);
      });
    }

    function renderTaskDetail() {
      const container = $("taskDetail");
      const detail = state.selectedDetail;
      if (!detail) {
        container.innerHTML = '<div class="empty">Select a task to inspect its prompt, log, changed files, and patch.</div>';
        $("approveBtn").disabled = true; $("applyTaskBtn").disabled = true; $("followupBtn").disabled = true; $("cancelBtn").disabled = true;
        return;
      }
      const task = detail.task;
      const changes = detail.changes || {};
      const summary = changes.summary || {};
      $("approveBtn").disabled = !(task.state === "needs_review" || task.state === "followup_requested");
      $("applyTaskBtn").disabled = !(task.state === "needs_review" || task.state === "approved");
      $("followupBtn").disabled = !(task.state === "needs_review" || task.state === "followup_requested" || task.state === "approved");
      $("cancelBtn").disabled = task.state === "approved" || task.state === "cancelled" || task.state === "failed";
      if (state.activeTab === "log") {
        container.innerHTML = '<pre class="code">' + escapeHtml(detail.log || "No log yet.") + '</pre>';
        return;
      }
      if (state.activeTab === "patch") {
        container.innerHTML = renderDiff(changes.patch || changes.error || "");
        return;
      }
      const files = (changes.files || []).map((file) =>
        '<tr><td class="mono">' + escapeHtml(file.path) + '</td><td>' + escapeHtml(file.type) + '</td><td style="color:var(--good)">+' + escapeHtml(file.additions) + '</td><td style="color:var(--bad)">-' + escapeHtml(file.removals) + '</td></tr>'
      ).join("");
      container.innerHTML =
        '<div class="panel-body" style="padding:var(--s4) 0">' +
          '<div class="kv-grid">' +
            '<div class="kv"><label>Task</label><code>' + escapeHtml(task.id) + '</code></div>' +
            '<div class="kv"><label>State</label><span class="badge ' + escapeHtml(task.state) + '">' + escapeHtml(labelForState(task.state)) + '</span></div>' +
            '<div class="kv"><label>Codex session</label><code>' + escapeHtml(task.codexSessionId || "-") + '</code></div>' +
            '<div class="kv"><label>Source</label><code>' + escapeHtml(task.sourceRoot || "-") + '</code></div>' +
            '<div class="kv"><label>Worktree</label><code>' + escapeHtml(task.worktreePath || "-") + '</code></div>' +
            '<div class="kv"><label>Diff summary</label><code>' + escapeHtml((summary.files || 0) + " files, +" + (summary.additions || 0) + " -" + (summary.removals || 0)) + '</code></div>' +
          '</div>' +
          '<div class="kv" style="margin-top:var(--s3)"><label>Prompt</label><div>' + escapeHtml(task.prompt || "") + '</div></div>' +
          '<div class="table-wrap" style="margin-top:var(--s3)"><table><thead><tr><th>File</th><th>Type</th><th>Add</th><th>Remove</th></tr></thead><tbody>' + (files || '<tr><td colspan="4" class="muted">No changed files.</td></tr>') + '</tbody></table></div>' +
        '</div>';
    }

    function renderDiff(patch) {
      if (!patch) return '<div class="empty">No patch available.</div>';
      const html = patch.split("\n").map((line) => {
        let cls = "ctx";
        if (line.indexOf("@@") === 0) cls = "hunk";
        else if (line.indexOf("+") === 0 && line.indexOf("+++") !== 0) cls = "add";
        else if (line.indexOf("-") === 0 && line.indexOf("---") !== 0) cls = "del";
        return '<span class="dl ' + cls + '">' + (escapeHtml(line) || "&nbsp;") + '</span>';
      }).join("");
      return '<div class="diff">' + html + '</div>';
    }

    function renderSessions() {
      const rows = $("sessionRows");
      const sessions = state.codexSessions || [];
      if (!sessions.length) {
        rows.innerHTML = '<tr><td colspan="4" class="muted">No local Codex sessions found in the session index.</td></tr>';
      } else {
        rows.innerHTML = "";
        sessions.forEach((session) => {
          const row = document.createElement("tr");
          row.dataset.id = session.sessionId;
          if (session.sessionId === state.selectedSessionId) row.className = "selected";
          row.innerHTML =
            '<td><div class="task-id mono">' + escapeHtml(shortId(session.sessionId)) + '</div><div>' + escapeHtml(session.threadName || "Untitled session") + '</div></td>' +
            '<td><span class="badge ' + (session.approved ? "approved" : "queued") + '">' + (session.approved ? "approved" : "local only") + '</span></td>' +
            '<td>' + escapeHtml(compactPath(session.cwd || "")) + '</td>' +
            '<td class="muted sm">' + escapeHtml(formatDate(session.updatedAt || session.approvedAt)) + '</td>';
          row.addEventListener("click", () => selectSession(session.sessionId, true));
          rows.appendChild(row);
        });
      }
      const selected = sessions.find((session) => session.sessionId === state.selectedSessionId);
      const approved = Boolean(selected && selected.approved);
      $("approveSessionBtn").disabled = !selected || approved;
      $("revokeSessionBtn").disabled = !selected || !approved;
      $("readSessionBtn").disabled = !selected;
      $("copySessionIdBtn").disabled = !selected;
      $("sendSessionBtn").disabled = !selected || !approved;
      $("pollSessionRunBtn").disabled = !state.selectedSessionRun;
      $("cancelSessionRunBtn").disabled = !state.selectedSessionRun || state.selectedSessionRun.state !== "running";
      if (!selected) {
        $("sessionDetail").className = "empty";
        $("sessionDetail").innerHTML = "Select a local Codex session to preview and approve it.";
        $("sessionPreview").textContent = "No session preview loaded.";
      } else {
        $("sessionDetail").className = "kv";
        $("sessionDetail").innerHTML =
          '<label>Selected session</label><code>' + escapeHtml(selected.sessionId) + '</code>' +
          '<div class="muted">' + escapeHtml(selected.threadName || "Untitled session") + '</div>' +
          '<div class="muted">' + escapeHtml(selected.cwd || "No cwd metadata") + '</div>';
        $("sessionPreview").textContent = formatSessionPreview(state.selectedSessionPreview);
      }
      $("sessionRunLog").textContent = formatSessionRunLog();
    }

    function formatSessionPreview(preview) {
      if (!preview) return "No session preview loaded.";
      const lines = [];
      lines.push("Session: " + preview.session.sessionId);
      lines.push("Thread: " + (preview.session.threadName || "Untitled session"));
      lines.push("Workspace: " + (preview.session.cwd || "-"));
      lines.push("Omitted: developer/system " + preview.omitted.systemDeveloper + ", reasoning " + preview.omitted.reasoning + ", tool output " + preview.omitted.toolOutput);
      if (preview.truncated) lines.push("Preview was truncated by byte cap.");
      lines.push("");
      (preview.turns || []).forEach((turn) => {
        lines.push("[" + turn.role + "] " + formatDate(turn.timestamp));
        lines.push(turn.text || "");
        if (turn.truncated) lines.push("[turn truncated]");
        lines.push("");
      });
      return lines.join("\n").trim() || "No visible user/assistant turns found.";
    }

    function formatSessionRunLog() {
      if (!state.selectedSessionRun) return "No continuation run yet.";
      const run = state.selectedSessionRun;
      const head = ["Run: " + run.id, "State: " + run.state, "Workspace: " + run.cwd, "Updated: " + formatDate(run.updatedAt), ""].join("\n");
      return head + (state.selectedSessionRunLog || "No run log yet.");
    }

    function renderDevices() {
      const rows = $("deviceRows");
      if (!state.devices.length) {
        rows.innerHTML = '<tr><td colspan="5" class="muted">No paired devices yet. Start the local agent to create a pairing code.</td></tr>';
        return;
      }
      rows.innerHTML = "";
      state.devices.forEach((device) => {
        const row = document.createElement("tr");
        const tone = device.status === "active" ? "active" : device.status === "revoked" ? "revoked" : device.status === "pending" ? "pending" : "queued";
        row.innerHTML =
          '<td><div class="task-id mono">' + escapeHtml(device.id) + '</div><div class="muted sm">' + escapeHtml(device.name || "Unnamed device") + '</div></td>' +
          '<td><span class="badge ' + tone + '">' + escapeHtml(device.status) + '</span></td>' +
          '<td class="mono sm">' + escapeHtml(shortId(device.userId || "")) + '</td>' +
          '<td class="muted sm">' + escapeHtml(formatDate(device.lastSeenAt || device.updatedAt)) + '</td>' +
          '<td><div class="row"></div></td>';
        const actions = row.querySelector(".row");
        actions.appendChild(actionButton(device.status === "paused" ? "Resume" : "Pause", device.status === "paused" ? "resume" : "pause", device.id, false));
        actions.appendChild(actionButton("Rotate", "rotate", device.id, false));
        actions.appendChild(actionButton("Revoke", "revoke", device.id, true));
        rows.appendChild(row);
      });
    }

    function renderHostedAgent() {
      const info = state.hostedAgent || {};
      const status = info.status || null;
      let rawState = status && status.state ? String(status.state) : "not_running";
      const updatedMs = status && status.updatedAt ? Date.parse(status.updatedAt) : 0;
      const stale = updatedMs > 0 && Date.now() - updatedMs > 90000 && ["starting", "waiting_for_approval", "paired_and_polling"].indexOf(rawState) >= 0;
      if (stale) rawState = "crashed";
      const labels = {
        starting: "Starting",
        waiting_for_approval: "Waiting for approval",
        paired_and_polling: "Paired and polling",
        error: "Agent error",
        crashed: "Crashed",
        not_running: "Not running"
      };
      $("hostedAgentState").textContent = labels[rawState] || labelForState(rawState);
      $("hostedAgentResource").textContent = info.resource || "https://agent.contextkm.com/mcp";
      $("hostedAgentCommand").textContent = info.command || "target\\release\\codexbridge.exe agent --relay-url https://agent.contextkm.com";
      $("hostedAgentUpdated").textContent = status && status.updatedAt
        ? "Last update " + formatDate(status.updatedAt) + (status.deviceId ? " · " + shortId(status.deviceId) : "")
        : "No hosted agent status yet.";
      $("hostedAgentError").textContent = stale ? "No recent status update from the local hosted agent." : (status && status.error ? String(status.error) : "");
    }

    function renderPairingResult() {
      const box = $("pairingResult");
      const pairing = state.lastPairing;
      const resource = pairing?.resource || state.status?.mcpUrl || "";
      const isLocalResource = /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/)/i.test(resource);
      const hostedCommand = "node dist\\cli.js agent --relay-url https://agent.contextkm.com";
      if (!pairing) {
        box.innerHTML =
          '<strong>No active pairing code.</strong>' +
          '<span>Generate a hosted code here and paste it into the ChatGPT connector approval page whose Resource is <code class="mono">https://agent.contextkm.com/mcp</code>.</span>' +
          '<span class="muted sm">This button starts the local hosted agent automatically. You can still run <code class="mono">' + escapeHtml(hostedCommand) + '</code> manually if you prefer the terminal flow.</span>';
        return;
      }
      box.innerHTML =
        '<strong>Pairing code: <code class="mono">' + escapeHtml(pairing.pairingCode || "") + '</code></strong>' +
        '<span>Resource: <code class="mono">' + escapeHtml(resource) + '</code></span>' +
        (isLocalResource
          ? '<span class="danger-text">Local-only code. Do not paste this into the hosted ChatGPT connector for <code class="mono">https://agent.contextkm.com/mcp</code>.</span>' +
            '<span>For the hosted connector, run <code class="mono">' + escapeHtml(hostedCommand) + '</code> and use the code printed by that command.</span>'
          : '<span>Use this code only on the ChatGPT connector approval page showing the exact same Resource before ' + escapeHtml(formatDate(pairing.expiresAt)) + '.</span>' +
            '<span class="muted sm">' + (pairing.agentLaunched ? 'Local hosted agent started and is waiting for approval.' : 'Hosted code created; start the local hosted agent if it is not already running.') + '</span>') +
        '<span class="mono">Device: ' + escapeHtml(shortId(pairing.deviceId || "")) + '</span>' +
        '<span class="muted sm">Leave Owner password blank unless you are the hosted relay administrator. Codes expire after 10 minutes and work once.</span>';
    }

    function actionButton(label, action, deviceId, danger) {
      const button = document.createElement("button");
      button.className = "btn sm" + (danger ? " danger" : "");
      button.type = "button";
      button.textContent = label;
      button.addEventListener("click", () => {
        if (action === "revoke") confirmModal("Revoke device?", "This permanently revokes access for this device.", "Revoke", true, () => setDeviceStatus(deviceId, action));
        else setDeviceStatus(deviceId, action);
      });
      return button;
    }

    function renderFolderPermissions() {
      const rows = $("folderPermissionRows");
      const permissions = state.folderPermissions || [];
      if (!permissions.length) {
        rows.innerHTML = '<tr><td colspan="4" class="muted">No folders exposed. GPT cannot open local workspaces until you add one here.</td></tr>';
        return;
      }
      rows.innerHTML = "";
      permissions.forEach((permission) => {
        const row = document.createElement("tr");
        row.innerHTML =
          '<td><div class="task-id mono">' + escapeHtml(compactPath(permission.path || "")) + '</div><div class="muted sm">' + escapeHtml(permission.label || "No label") + '</div></td>' +
          '<td>' + permissionBadges(permission) + '</td>' +
          '<td class="muted sm">' + escapeHtml(formatDate(permission.updatedAt)) + '</td>' +
          '<td><div class="row"></div></td>';
        const actions = row.querySelector(".row");
        const edit = document.createElement("button");
        edit.className = "btn sm";
        edit.type = "button";
        edit.textContent = "Edit";
        edit.addEventListener("click", () => editFolderPermission(permission.id));
        const revoke = document.createElement("button");
        revoke.className = "btn danger sm";
        revoke.type = "button";
        revoke.textContent = "Revoke";
        revoke.addEventListener("click", () => confirmModal("Revoke folder exposure?", "GPT will immediately lose access to this folder for new workspace opens, reads, and delegated tasks.", "Revoke", true, () => deleteFolderPermission(permission.id)));
        actions.appendChild(edit);
        actions.appendChild(revoke);
        rows.appendChild(row);
      });
    }

    function permissionBadges(permission) {
      const badges = [];
      if (permission.canView) badges.push('<span class="badge approved">view</span>');
      if (permission.canEdit) badges.push('<span class="badge running">edit tasks</span>');
      if (permission.canDelete) badges.push('<span class="badge failed">delete</span>');
      if (!badges.length) badges.push('<span class="badge cancelled">disabled</span>');
      return '<div class="row">' + badges.join("") + '</div>';
    }

    function renderSecurity() {
      const status = state.status || {};
      $("policyGrid").innerHTML =
        kv("Local approval", status.requireLocalApproval ? "required" : "auto-run") +
        kv("Max runtime", status.maxTaskRuntimeMs ? Math.round(status.maxTaskRuntimeMs / 1000) + "s" : "-") +
        kv("Max follow-ups", String(status.maxFollowupRounds || "-")) +
        kv("Exposed folders", String((state.folderPermissions || []).length)) +
        kv("Runner kill switch", status.runnersDisabled ? "disabled" : "enabled") +
        kv("Session bridge", status.sessionMcpEnabled ? "enabled" : "disabled");
      $("securityGrid").innerHTML =
        kv("Secret denylist", (status.secretPathDenylist || []).join(", ") || "-") +
        kv("Relay job age", status.maxRelayJobAgeMs ? Math.round(status.maxRelayJobAgeMs / 1000) + "s" : "-") +
        kv("Public mode", status.publicReviewMode ? "enabled" : "disabled") +
        kv("Session tools", status.sessionMcpEnabled ? "enabled" : "disabled");
      $("manualApprovalBtn").disabled = Boolean(status.requireLocalApproval);
      $("autoApprovalBtn").disabled = !status.requireLocalApproval;
      $("manualApprovalBtn").classList.toggle("primary", Boolean(status.requireLocalApproval));
      $("autoApprovalBtn").classList.toggle("primary", !status.requireLocalApproval);
      $("enableSessionToolsBtn").disabled = Boolean(status.sessionMcpEnabled);
      $("disableSessionToolsBtn").disabled = !status.sessionMcpEnabled;
      $("enableRunnersBtn").disabled = !status.runnersDisabled;
      $("disableRunnersBtn").disabled = Boolean(status.runnersDisabled);
      const audit = $("auditList");
      audit.innerHTML = state.auditEvents.length
        ? state.auditEvents.slice(0, 14).map((event) => feedRow(formatDate(event.createdAt), event.event, shortId(event.deviceId || event.userId || ""))).join("")
        : '<div class="empty">No audit events recorded yet.</div>';
    }

    function renderOverviewEvents() {
      const list = $("overviewEvents");
      list.innerHTML = state.events.length
        ? state.events.slice(0, 14).map((event) => feedRow(formatDate(event.createdAt), event.event, shortId(event.taskId))).join("")
        : '<div class="empty">No task events recorded yet.</div>';
    }

    function feedRow(when, title, meta) {
      return '<div class="feed-row"><div class="when">' + escapeHtml(when) + '</div><div><strong>' + escapeHtml(title) + '</strong><div class="meta mono">' + escapeHtml(meta) + '</div></div></div>';
    }

    function renderDoctor() {
      const list = $("doctorList");
      if (!state.doctor.length) { list.innerHTML = '<div class="empty">Run doctor to check Node, npm, Git, PowerShell, Codex, runner, and config.</div>'; return; }
      list.innerHTML = state.doctor.map((check) => {
        const optionalUnavailable = String(check.detail || "").indexOf("optional unavailable") >= 0;
        const tone = optionalUnavailable ? "queued" : (check.ok ? "approved" : "failed");
        const text = optionalUnavailable ? "warn" : (check.ok ? "ok" : "bad");
        return '<div class="feed-row"><div><span class="badge ' + tone + '">' + text + '</span></div><div><strong>' + escapeHtml(check.name) + '</strong><div class="meta">' + escapeHtml(check.detail) + '</div></div></div>';
      }).join("");
    }

    function renderSettings() {
      const status = state.status || {};
      const relay = status.relay || {};
      $("settingsGrid").innerHTML =
        kv("App", status.appName || "-") +
        kv("Bridge mode", status.bridgeMode || "-") +
        kv("Public review mode", String(Boolean(status.publicReviewMode))) +
        kv("Session MCP tools", status.sessionMcpEnabled ? "enabled" : "disabled") +
        kv("Auth mode", status.authMode || "-") +
        kv("Trust tunnel MCP", String(Boolean(status.trustTunnelMcp))) +
        kv("Relay queue", "pending " + (relay.pending || 0) + ", inflight " + (relay.inflight || 0)) +
        kv("Codex command", status.codexCommand || "-") +
        kv("OpenAI API key", status.openaiApiKeyConfigured ? "configured locally" : "not configured") +
        kv("Node runtime", status.node || "-");
      const roots = status.allowedRoots || [];
      $("allowedRoots").innerHTML = roots.length
        ? roots.map((root) => '<div><code class="mono">' + escapeHtml(root) + '</code></div>').join("")
        : '<span class="muted">No roots configured.</span>';
      const launch = status.stateDir
        ? "node dist/cli.js serve  # state: " + status.stateDir
        : "node dist/cli.js serve";
      $("launchCommand").textContent = launch;
    }

    /* ---------- modal ---------- */
    let lastFocus = null;
    function openModalNode(node) {
      lastFocus = document.activeElement;
      const root = $("modalRoot");
      root.innerHTML = "";
      root.appendChild(node);
      root.classList.remove("hidden");
      const focusable = node.querySelector("textarea, input, button");
      if (focusable) focusable.focus();
      root.addEventListener("keydown", modalKeydown);
      root.addEventListener("mousedown", modalBackdrop);
    }
    function closeModal() {
      const root = $("modalRoot");
      root.classList.add("hidden");
      root.innerHTML = "";
      root.removeEventListener("keydown", modalKeydown);
      root.removeEventListener("mousedown", modalBackdrop);
      if (lastFocus && lastFocus.focus) lastFocus.focus();
    }
    function modalBackdrop(event) { if (event.target === $("modalRoot")) closeModal(); }
    function modalKeydown(event) {
      if (event.key === "Escape") { closeModal(); return; }
      if (event.key !== "Tab") return;
      const items = $("modalRoot").querySelectorAll("textarea, input, button");
      if (!items.length) return;
      const first = items[0], last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
    function confirmModal(title, message, confirmLabel, danger, onConfirm) {
      const node = document.createElement("div");
      node.className = "modal";
      node.innerHTML = '<h3>' + escapeHtml(title) + '</h3><p class="muted">' + escapeHtml(message) + '</p>' +
        '<div class="modal-actions"><button class="btn" data-cancel type="button">Dismiss</button><button class="btn ' + (danger ? "danger" : "primary") + '" data-confirm type="button">' + escapeHtml(confirmLabel) + '</button></div>';
      node.querySelector("[data-cancel]").addEventListener("click", closeModal);
      node.querySelector("[data-confirm]").addEventListener("click", async () => { closeModal(); await onConfirm(); });
      openModalNode(node);
    }
    function promptModal(title, label, placeholder, confirmLabel, onConfirm) {
      const node = document.createElement("div");
      node.className = "modal";
      node.innerHTML = '<h3>' + escapeHtml(title) + '</h3>' +
        '<div class="field"><label>' + escapeHtml(label) + '</label><textarea data-input placeholder="' + escapeHtml(placeholder) + '"></textarea></div>' +
        '<div class="modal-actions"><button class="btn" data-cancel type="button">Dismiss</button><button class="btn primary" data-confirm type="button">' + escapeHtml(confirmLabel) + '</button></div>';
      node.querySelector("[data-cancel]").addEventListener("click", closeModal);
      node.querySelector("[data-confirm]").addEventListener("click", async () => {
        const value = node.querySelector("[data-input]").value;
        closeModal();
        await onConfirm(value);
      });
      openModalNode(node);
    }

    /* ---------- helpers ---------- */
    function stageHint(key) {
      const hints = { awaiting_local_approval: "owner consent", queued: "waiting start", running: "runner active", needs_review: "inspect diff", followup_requested: "iterate", approved: "accepted", failed: "errored", cancelled: "stopped" };
      return hints[key] || "";
    }
    function labelForState(value) { return String(value || "-").replace(/_/g, " "); }
    function shortId(id) { if (!id) return "-"; return id.length > 18 ? id.slice(0, 18) + "…" : id; }
    function compactPath(path) {
      if (!path) return "-";
      const parts = path.split(/[\\/]/).filter(Boolean);
      if (parts.length <= 3) return path;
      return "…/" + parts.slice(-3).join("/");
    }
    function formatDate(value) {
      if (!value) return "-";
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return value;
      return date.toLocaleString();
    }
    function formatDuration(seconds) {
      const mins = Math.floor(seconds / 60);
      const hrs = Math.floor(mins / 60);
      if (hrs > 0) return hrs + "h " + (mins % 60) + "m uptime";
      if (mins > 0) return mins + "m uptime";
      return seconds + "s uptime";
    }
    function escapeHtml(value) {
      return String(value === undefined || value === null ? "" : value)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
    }
    async function copyText(text, message) {
      if (!text) return toast("Nothing to copy");
      try { await navigator.clipboard.writeText(text); toast(message); } catch (e) { toast(text); }
    }
    let toastTimer = null;
    function toast(message) {
      const node = $("toast");
      node.textContent = message;
      node.classList.add("show");
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => node.classList.remove("show"), 2600);
    }
    function showError(message) {
      $("errorBannerText").textContent = message;
      $("errorBanner").classList.remove("hidden");
    }
    window.addEventListener("error", (event) => showError(event.message || "Dashboard error"));
    window.addEventListener("unhandledrejection", (event) => showError(event.reason && event.reason.message ? event.reason.message : "Dashboard request failed"));

    /* ---------- boot ---------- */
    applyRoute();
    refreshAll(false).then(() => loadDoctor(false)).catch((error) => showError(error.message || "Failed to load dashboard"));
    setInterval(() => refreshAll(false).catch(() => {}), 30000);
  `;
}
