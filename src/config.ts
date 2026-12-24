import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { expandHomePath, normalizePath } from "./paths.js";
import { DEFAULT_SECRET_PATH_DENYLIST } from "./security.js";

export type RunnerKind = "codex" | "mock";
export type AuthMode = "oauth" | "tunnel";
export type BridgeMode = "local" | "relay";
/**
 * What Google (Gemini) clients get: off = cannot register; read-only = read tools;
 * create = read tools + create_file (new .md/.txt only); full = same tools as ChatGPT.
 */
export type GoogleClientsMode = "off" | "read-only" | "create" | "full";

export type AppConfig = {
  appName: string;
  appSlug: string;
  appDescription: string;
  privacyPolicyUrl: string;
  supportUrl: string;
  host: string;
  port: number;
  publicBaseUrl: string;
  allowedHosts: string[];
  allowedRoots: string[];
  configDir: string;
  stateDir: string;
  worktreeRoot: string;
  authMode: AuthMode;
  ownerToken?: string;
  openaiApiKey?: string;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  scopes: string[];
  oauthResourceAliases: string[];
  trustTunnelMcp: boolean;
  allowedRedirectHosts: string[];
  /**
   * Gemini (Google Connected Apps) OAuth clients. "read-only" (default) admits them
   * but exposes only read tools; "full" gives them the normal tool set; "off" rejects them.
   */
  googleClients?: GoogleClientsMode;
  /**
   * Header holding the visitor's IP (e.g. cf-connecting-ip behind Cloudflare), used for rate
   * limits. Set it only when the reverse proxy guarantees that visitors cannot forge it.
   */
  clientIpHeader?: string;
  runner: RunnerKind;
  codexCommand: string;
  codexArgs: string[];
  publicReviewMode: boolean;
  sessionMcpEnabled: boolean;
  directFileToolsEnabled: boolean;
  shellToolEnabled: boolean;
  bridgeMode: BridgeMode;
  agentToken?: string;
  relayUrl?: string;
  relayRequestTimeoutMs: number;
  relayPollTimeoutMs: number;
  maxRelayJobAgeMs: number;
  /** How many PCs may be connected to a relay at once. */
  maxConnectedDevices?: number;
  requireLocalApproval: boolean;
  secretPathDenylist: string[];
  maxTaskRuntimeMs: number;
  maxTaskLogBytes: number;
  maxPatchBytes: number;
  maxShellRuntimeMs: number;
  maxShellOutputBytes: number;
  maxFollowupRounds: number;
  allowAdministratorAgent: boolean;
  cloudflareAccessClientId?: string;
  cloudflareAccessClientSecret?: string;
  logRequests: boolean;
};

type ConfigFile = Partial<
  Pick<
    AppConfig,
    | "host"
    | "port"
    | "publicBaseUrl"
    | "allowedHosts"
    | "allowedRoots"
    | "stateDir"
    | "worktreeRoot"
    | "authMode"
    | "oauthResourceAliases"
    | "trustTunnelMcp"
    | "runner"
    | "codexCommand"
    | "codexArgs"
    | "publicReviewMode"
    | "sessionMcpEnabled"
    | "directFileToolsEnabled"
    | "shellToolEnabled"
    | "bridgeMode"
    | "agentToken"
    | "relayUrl"
    | "requireLocalApproval"
    | "secretPathDenylist"
    | "maxTaskRuntimeMs"
    | "maxTaskLogBytes"
    | "maxPatchBytes"
    | "maxShellRuntimeMs"
    | "maxShellOutputBytes"
    | "maxFollowupRounds"
    | "allowAdministratorAgent"
  >
>;

type AuthFile = {
  ownerToken?: string;
  openaiApiKey?: string;
};

export type LoadConfigOptions = {
  ownerTokenRequired?: boolean;
};

export function defaultConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return normalizePath(env.CODEXBRIDGE_CONFIG_DIR ?? join(homedir(), ".codexbridge"));
}

export function configPath(configDir = defaultConfigDir()): string {
  return join(configDir, "config.json");
}

export function authPath(configDir = defaultConfigDir()): string {
  return join(configDir, "auth.json");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, options: LoadConfigOptions = {}): AppConfig {
  const configDir = defaultConfigDir(env);
  const fileConfig = readJsonFile<ConfigFile>(configPath(configDir), {});
  const auth = readJsonFile<AuthFile>(authPath(configDir), {});
  const host = env.HOST ?? fileConfig.host ?? "127.0.0.1";
  const port = parsePort(env.PORT ?? stringValue(fileConfig.port), 7677);
  const publicBaseUrl = parsePublicBaseUrl(
    env.CODEXBRIDGE_PUBLIC_BASE_URL ??
      fileConfig.publicBaseUrl ??
      `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`,
  );
  const allowedRoots = parsePathList(
    env.CODEXBRIDGE_ALLOWED_ROOTS,
    fileConfig.allowedRoots,
    [process.cwd()],
  );
  const stateDir = normalizePath(
    env.CODEXBRIDGE_STATE_DIR ?? fileConfig.stateDir ?? join(homedir(), ".local", "share", "codexbridge"),
  );
  const worktreeRoot = normalizePath(
    env.CODEXBRIDGE_WORKTREE_ROOT ?? fileConfig.worktreeRoot ?? join(homedir(), ".codexbridge", "worktrees"),
  );
  const runner = parseRunner(env.CODEXBRIDGE_RUNNER ?? fileConfig.runner ?? "codex");
  const authMode = parseAuthMode(env.CODEXBRIDGE_AUTH_MODE ?? fileConfig.authMode ?? "oauth");
  const publicReviewMode = parseBoolean(
    env.CODEXBRIDGE_PUBLIC_REVIEW_MODE ?? stringValue(fileConfig.publicReviewMode),
    false,
  );
  const bridgeMode = parseBridgeMode(env.CODEXBRIDGE_BRIDGE_MODE ?? fileConfig.bridgeMode ?? "local");
  const agentToken = parseOptionalSecret(env.CODEXBRIDGE_AGENT_TOKEN ?? fileConfig.agentToken, "CODEXBRIDGE_AGENT_TOKEN");
  const ownerTokenRequired = options.ownerTokenRequired ?? authMode === "oauth";
  const ownerToken =
    ownerTokenRequired
      ? parseRequiredSecret(env.CODEXBRIDGE_OWNER_TOKEN ?? auth.ownerToken, "CODEXBRIDGE_OWNER_TOKEN")
      : parseOptionalSecret(env.CODEXBRIDGE_OWNER_TOKEN ?? auth.ownerToken, "CODEXBRIDGE_OWNER_TOKEN");
  const openaiApiKey = parseOptionalPlainSecret(
    env.OPENAI_API_KEY ?? env.CODEXBRIDGE_OPENAI_API_KEY ?? auth.openaiApiKey,
  );
  const derivedHosts = [
    "localhost",
    "127.0.0.1",
    "::1",
    host,
    new URL(publicBaseUrl).hostname,
    ...(fileConfig.allowedHosts ?? []),
  ];
  return {
    appName: env.CODEXBRIDGE_APP_NAME ?? "ContextKM Agent Bridge",
    appSlug: env.CODEXBRIDGE_APP_SLUG ?? "contextkm-agent-bridge",
    appDescription:
      env.CODEXBRIDGE_APP_DESCRIPTION ??
      "Delegate coding tasks from ChatGPT to a local Codex runner, then review logs and diffs safely.",
    privacyPolicyUrl: parsePublicBaseUrl(
      env.CODEXBRIDGE_PRIVACY_POLICY_URL ?? new URL("/privacy", publicBaseUrl).href,
    ),
    supportUrl: parsePublicBaseUrl(env.CODEXBRIDGE_SUPPORT_URL ?? "https://codreo.tech"),
    host,
    port,
    publicBaseUrl,
    allowedHosts: parseStringList(env.CODEXBRIDGE_ALLOWED_HOSTS, undefined, derivedHosts),
    allowedRoots,
    configDir,
    stateDir,
    worktreeRoot,
    authMode,
    ownerToken,
    openaiApiKey,
    accessTokenTtlSeconds: parsePositiveInt(env.CODEXBRIDGE_ACCESS_TOKEN_TTL_SECONDS, 3600),
    refreshTokenTtlSeconds: parsePositiveInt(env.CODEXBRIDGE_REFRESH_TOKEN_TTL_SECONDS, 30 * 24 * 60 * 60),
    scopes: parseStringList(env.CODEXBRIDGE_OAUTH_SCOPES, undefined, ["codexbridge"]),
    oauthResourceAliases: parseUrlList(env.CODEXBRIDGE_OAUTH_RESOURCE_ALIASES, fileConfig.oauthResourceAliases, []),
    // Skips the login on /mcp, so it is never honoured on a relay.
    trustTunnelMcp:
      bridgeMode !== "relay" &&
      parseBoolean(env.CODEXBRIDGE_TRUST_TUNNEL_MCP ?? stringValue(fileConfig.trustTunnelMcp), false),
    allowedRedirectHosts: parseStringList(env.CODEXBRIDGE_OAUTH_ALLOWED_REDIRECT_HOSTS, undefined, [
      "chatgpt.com",
      "localhost",
      "127.0.0.1",
    ]),
    googleClients: parseGoogleClientsMode(env.CODEXBRIDGE_GOOGLE_CLIENTS),
    clientIpHeader: env.CODEXBRIDGE_CLIENT_IP_HEADER?.trim().toLowerCase() || undefined,
    runner,
    codexCommand: env.CODEXBRIDGE_CODEX_COMMAND ?? fileConfig.codexCommand ?? defaultCodexCommand(),
    codexArgs: parseCodexArgs(env.CODEXBRIDGE_CODEX_ARGS_JSON, fileConfig.codexArgs),
    publicReviewMode,
    sessionMcpEnabled: parseBoolean(
      env.CODEXBRIDGE_SESSION_MCP_TOOLS ?? stringValue(fileConfig.sessionMcpEnabled),
      !publicReviewMode,
    ),
    directFileToolsEnabled: parseBoolean(
      env.CODEXBRIDGE_DIRECT_FILE_TOOLS ?? stringValue(fileConfig.directFileToolsEnabled),
      false,
    ),
    shellToolEnabled: parseBoolean(
      env.CODEXBRIDGE_SHELL_TOOL ?? stringValue(fileConfig.shellToolEnabled),
      false,
    ),
    bridgeMode,
    agentToken,
    relayUrl: parseOptionalBaseUrl(env.CODEXBRIDGE_RELAY_URL ?? fileConfig.relayUrl),
    relayRequestTimeoutMs: parsePositiveInt(env.CODEXBRIDGE_RELAY_REQUEST_TIMEOUT_MS, 120_000),
    relayPollTimeoutMs: parsePositiveInt(env.CODEXBRIDGE_RELAY_POLL_TIMEOUT_MS, 25_000),
    maxRelayJobAgeMs: parsePositiveInt(env.CODEXBRIDGE_MAX_RELAY_JOB_AGE_MS, 5 * 60_000),
    maxConnectedDevices: parsePositiveInt(env.CODEXBRIDGE_MAX_CONNECTED_DEVICES, 1000),
    requireLocalApproval: parseBoolean(
      env.CODEXBRIDGE_REQUIRE_LOCAL_APPROVAL ?? stringValue(fileConfig.requireLocalApproval),
      true,
    ),
    secretPathDenylist: parseStringList(
      env.CODEXBRIDGE_SECRET_PATH_DENYLIST,
      fileConfig.secretPathDenylist,
      DEFAULT_SECRET_PATH_DENYLIST,
    ),
    maxTaskRuntimeMs: parsePositiveInt(
      env.CODEXBRIDGE_MAX_TASK_RUNTIME_MS ?? stringValue(fileConfig.maxTaskRuntimeMs),
      20 * 60_000,
    ),
    maxTaskLogBytes: parsePositiveInt(
      env.CODEXBRIDGE_MAX_TASK_LOG_BYTES ?? stringValue(fileConfig.maxTaskLogBytes),
      128_000,
    ),
    maxPatchBytes: parsePositiveInt(env.CODEXBRIDGE_MAX_PATCH_BYTES ?? stringValue(fileConfig.maxPatchBytes), 250_000),
    maxShellRuntimeMs: parsePositiveInt(
      env.CODEXBRIDGE_MAX_SHELL_RUNTIME_MS ?? stringValue(fileConfig.maxShellRuntimeMs),
      120_000,
    ),
    maxShellOutputBytes: parsePositiveInt(
      env.CODEXBRIDGE_MAX_SHELL_OUTPUT_BYTES ?? stringValue(fileConfig.maxShellOutputBytes),
      200_000,
    ),
    maxFollowupRounds: parsePositiveInt(
      env.CODEXBRIDGE_MAX_FOLLOWUP_ROUNDS ?? stringValue(fileConfig.maxFollowupRounds),
      3,
    ),
    allowAdministratorAgent: parseBoolean(
      env.CODEXBRIDGE_ALLOW_ADMINISTRATOR_AGENT ?? stringValue(fileConfig.allowAdministratorAgent),
      false,
    ),
    cloudflareAccessClientId: parseOptionalPlainSecret(env.CODEXBRIDGE_CF_ACCESS_CLIENT_ID),
    cloudflareAccessClientSecret: parseOptionalPlainSecret(env.CODEXBRIDGE_CF_ACCESS_CLIENT_SECRET),
    logRequests: parseBoolean(env.CODEXBRIDGE_LOG_REQUESTS, true),
  };
}

export function initConfig(input: {
  allowedRoots: string[];
  publicBaseUrl: string;
  port?: number;
  openaiApiKey?: string;
  force?: boolean;
}): { configFile: string; authFile: string; ownerToken: string } {
  const configDir = defaultConfigDir();
  mkdirSync(configDir, { recursive: true });
  const configFile = configPath(configDir);
  const authFile = authPath(configDir);
  if (!input.force && (existsSync(configFile) || existsSync(authFile))) {
    throw new Error(`ContextKM Agent Bridge config already exists in ${configDir}. Use --force to replace it.`);
  }
  const ownerToken = randomBytes(24).toString("base64url");
  const config: ConfigFile = {
    host: "127.0.0.1",
    port: input.port ?? 7677,
    publicBaseUrl: parsePublicBaseUrl(input.publicBaseUrl),
    allowedRoots: input.allowedRoots.map(normalizePath),
    runner: "codex",
  };
  writeJsonFile(configFile, config);
  writeJsonFile(authFile, { ownerToken, ...(input.openaiApiKey ? { openaiApiKey: input.openaiApiKey } : {}) });
  return { configFile, authFile, ownerToken };
}

export function getPersistedConfig(): ConfigFile {
  return readJsonFile<ConfigFile>(configPath(), {});
}

export function setPersistedConfig(key: string, value: string): void {
  const configDir = defaultConfigDir();
  mkdirSync(configDir, { recursive: true });
  const current = getPersistedConfig();
  const next: ConfigFile = { ...current };
  switch (key) {
    case "publicBaseUrl":
      next.publicBaseUrl = parsePublicBaseUrl(value);
      break;
    case "allowedRoots":
      next.allowedRoots = parsePathList(value, undefined, []);
      break;
    case "port":
      next.port = parsePort(value, 7677);
      break;
    case "runner":
      next.runner = parseRunner(value);
      break;
    case "authMode":
      next.authMode = parseAuthMode(value);
      break;
    case "oauthResourceAliases":
      next.oauthResourceAliases = parseUrlList(value, undefined, []);
      break;
    case "trustTunnelMcp":
      next.trustTunnelMcp = parseBoolean(value, false);
      break;
    case "codexCommand":
      next.codexCommand = value;
      break;
    case "publicReviewMode":
      next.publicReviewMode = parseBoolean(value, false);
      break;
    case "sessionMcpEnabled":
      next.sessionMcpEnabled = parseBoolean(value, false);
      break;
    case "directFileToolsEnabled":
      next.directFileToolsEnabled = parseBoolean(value, false);
      break;
    case "shellToolEnabled":
      next.shellToolEnabled = parseBoolean(value, false);
      break;
    case "bridgeMode":
      next.bridgeMode = parseBridgeMode(value);
      break;
    case "agentToken":
      next.agentToken = parseOptionalSecret(value, "agentToken");
      break;
    case "relayUrl":
      next.relayUrl = parseOptionalBaseUrl(value);
      break;
    case "requireLocalApproval":
      next.requireLocalApproval = parseBoolean(value, true);
      break;
    case "secretPathDenylist":
      next.secretPathDenylist = parseStringList(value, undefined, DEFAULT_SECRET_PATH_DENYLIST);
      break;
    case "maxTaskRuntimeMs":
      next.maxTaskRuntimeMs = parsePositiveInt(value, 20 * 60_000);
      break;
    case "maxTaskLogBytes":
      next.maxTaskLogBytes = parsePositiveInt(value, 128_000);
      break;
    case "maxPatchBytes":
      next.maxPatchBytes = parsePositiveInt(value, 250_000);
      break;
    case "maxShellRuntimeMs":
      next.maxShellRuntimeMs = parsePositiveInt(value, 120_000);
      break;
    case "maxShellOutputBytes":
      next.maxShellOutputBytes = parsePositiveInt(value, 200_000);
      break;
    case "maxFollowupRounds":
      next.maxFollowupRounds = parsePositiveInt(value, 3);
      break;
    case "allowAdministratorAgent":
      next.allowAdministratorAgent = parseBoolean(value, false);
      break;
    default:
      throw new Error(`Unsupported config key: ${key}`);
  }
  writeJsonFile(configPath(configDir), next);
}

function readJsonFile<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function writeJsonFile(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

function parsePort(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid port: ${value}`);
  }
  return parsed;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid positive integer: ${value}`);
  }
  return parsed;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function parseGoogleClientsMode(raw: string | undefined): GoogleClientsMode {
  const value = raw?.trim().toLowerCase();
  if (!value) return "create";
  if (value === "off" || value === "read-only" || value === "create" || value === "full") return value;
  throw new Error(`CODEXBRIDGE_GOOGLE_CLIENTS must be off, read-only, create or full (got "${raw}")`);
}

function parseStringList(
  raw: string | undefined,
  fileValue: string[] | undefined,
  fallback: string[],
): string[] {
  const values = raw
    ? raw.split(",").map((item) => item.trim()).filter(Boolean)
    : fileValue;
  const result = values && values.length > 0 ? values : fallback;
  return Array.from(new Set(result.map((item) => item.trim()).filter(Boolean)));
}

function parseUrlList(raw: string | undefined, fileValue: string[] | undefined, fallback: string[]): string[] {
  return parseStringList(raw, fileValue, fallback).map((item) => {
    const parsed = new URL(item);
    parsed.hash = "";
    return parsed.href.replace(/\/$/, "");
  });
}

function parsePathList(raw: string | undefined, fileValue: string[] | undefined, fallback: string[]): string[] {
  return parseStringList(raw, fileValue, fallback).map((item) => resolve(expandHomePath(item)));
}

function parsePublicBaseUrl(value: string): string {
  const parsed = new URL(value);
  parsed.hash = "";
  parsed.search = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.toString().replace(/\/$/, "");
}

function parseOptionalBaseUrl(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return parsePublicBaseUrl(trimmed);
}

function parseRequiredSecret(value: string | undefined, name: string): string {
  const secret = value?.trim();
  if (!secret) throw new Error(`${name} is required. Run codexbridge init.`);
  if (secret.length < 16) throw new Error(`${name} must be at least 16 characters.`);
  return secret;
}

function parseOptionalSecret(value: string | undefined, name: string): string | undefined {
  const secret = value?.trim();
  if (!secret) return undefined;
  if (secret.length < 16) throw new Error(`${name} must be at least 16 characters.`);
  return secret;
}

function parseOptionalPlainSecret(value: string | undefined): string | undefined {
  const secret = value?.trim();
  return secret || undefined;
}

function parseRunner(value: string): RunnerKind {
  if (value === "codex" || value === "mock") return value;
  throw new Error(`Invalid runner: ${value}`);
}

function parseAuthMode(value: string): AuthMode {
  if (value === "oauth" || value === "tunnel") return value;
  throw new Error(`Invalid auth mode: ${value}`);
}

function parseBridgeMode(value: string): BridgeMode {
  if (value === "local" || value === "relay") return value;
  throw new Error(`Invalid bridge mode: ${value}`);
}

function parseCodexArgs(raw: string | undefined, fileValue: string[] | undefined): string[] {
  if (raw) {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
      throw new Error("CODEXBRIDGE_CODEX_ARGS_JSON must be a JSON array of strings.");
    }
    return parsed;
  }
  return fileValue ?? ["--ask-for-approval", "never", "exec", "--sandbox", "workspace-write", "{{prompt}}"];
}

function stringValue(value: unknown): string | undefined {
  // The Windows app writes unset values as null.
  return value === undefined || value === null ? undefined : String(value);
}

function defaultCodexCommand(): string {
  if (process.platform === "win32") {
    const bundledUserBinary = join(homedir(), "AppData", "Local", "OpenAI", "Codex", "bin", "codex.exe");
    if (existsSync(bundledUserBinary)) return bundledUserBinary;
  }
  return "codex";
}
