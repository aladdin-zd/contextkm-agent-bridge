#!/usr/bin/env node
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { promisify } from "node:util";
import { hashToken } from "./auth.js";
import { createServer } from "./server.js";
import {
  authPath,
  defaultConfigDir,
  getPersistedConfig,
  initConfig,
  loadConfig,
  setPersistedConfig,
} from "./config.js";
import { runDoctor } from "./doctor.js";
import { CodexBridgeStore } from "./db.js";
import { createRunner } from "./runner.js";
import { TaskService } from "./tasks.js";
import { WorkspaceService } from "./workspaces.js";
import { createLocalPublicToolExecutor } from "./public_tools.js";
import { pollRelayOnce } from "./relay.js";

const execFileAsync = promisify(execFile);

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command ?? "help") {
    case "init":
      await initCommand(args);
      break;
    case "serve":
      serveCommand();
      break;
    case "agent":
      await agentCommand(args);
      break;
    case "pair":
      await pairCommand(args);
      break;
    case "owner":
      ownerCommand(args);
      break;
    case "doctor":
      await doctorCommand();
      break;
    case "config":
      configCommand(args);
      break;
    case "help":
    case "--help":
    case "-h":
      printHelp();
      break;
    default:
      throw new Error(`Unknown command: ${command}`);
  }
}

async function initCommand(args: string[]): Promise<void> {
  const force = args.includes("--force");
  const rl = createInterface({ input, output });
  try {
    const rootsAnswer = await rl.question(`Allowed project roots (comma-separated) [${process.cwd()}]: `);
    const publicAnswer = await rl.question("Public base URL without /mcp [http://127.0.0.1:7677]: ");
    const portAnswer = await rl.question("Local port [7677]: ");
    const apiKeyAnswer = await rl.question("OpenAI API key (optional, stored locally only) []: ");
    const allowedRoots = (rootsAnswer.trim() ? rootsAnswer : process.cwd())
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    const result = initConfig({
      allowedRoots,
      publicBaseUrl: publicAnswer.trim() || "http://127.0.0.1:7677",
      port: portAnswer.trim() ? Number(portAnswer.trim()) : 7677,
      openaiApiKey: apiKeyAnswer.trim() || undefined,
      force,
    });
    console.log(`Config written: ${result.configFile}`);
    console.log(`Auth written: ${result.authFile}`);
    console.log(`Owner password: ${result.ownerToken}`);
    if (apiKeyAnswer.trim()) console.log("OpenAI API key saved locally for Codex process launches.");
    console.log("Keep the owner password private.");
  } finally {
    rl.close();
  }
}

function serveCommand(): void {
  const { app, config } = createServer(loadConfig());
  app.listen(config.port, config.host, () => {
    console.log(`${config.appName} listening on http://${config.host}:${config.port}/mcp`);
    console.log(`public MCP URL: ${new URL("/mcp", config.publicBaseUrl).href}`);
    console.log(`bridge mode: ${config.bridgeMode}`);
    console.log(`public review mode: ${config.publicReviewMode ? "on" : "off"}`);
    console.log(`session MCP tools: ${config.sessionMcpEnabled ? "enabled" : "disabled"}`);
    console.log(`allowed roots: ${config.allowedRoots.join(", ")}`);
    console.log(`runner: ${config.runner}`);
  });
}

async function agentCommand(args: string[]): Promise<void> {
  const config = loadConfig(process.env, { ownerTokenRequired: false });
  try {
    const relayUrl = argValue(args, "--relay-url") ?? config.relayUrl ?? config.publicBaseUrl;
    writeHostedAgentStatus(config, { state: "starting", relayUrl });
    await assertAgentPrivilegeAllowed(config.allowAdministratorAgent);
    let agentToken = argValue(args, "--token") ?? config.agentToken;
    if (!agentToken) {
      agentToken = await pairAgent(relayUrl, config);
    } else {
      const status = await readRelayAgentStatus(relayUrl, config, agentToken);
      if (status.status === "active") {
        await printReconnectPairing(relayUrl, config, agentToken);
        writeHostedAgentStatus(config, {
          state: "paired_and_polling",
          relayUrl,
          resource: status.resource,
          deviceId: status.deviceId,
        });
      } else {
        await waitForProvidedAgentToken(relayUrl, config, agentToken, status);
      }
    }

    const store = new CodexBridgeStore(config.stateDir);
    const workspaces = new WorkspaceService(config, store);
    const runner = createRunner(config);
    const tasks = new TaskService(config, store, workspaces, runner);
    const executor = createLocalPublicToolExecutor({ config, workspaces, tasks });

    console.log(`${config.appName} local agent polling ${relayUrl}`);
    console.log(`allowed roots: ${config.allowedRoots.join(", ")}`);
    console.log(`runner: ${config.runner}`);

    for (;;) {
      try {
        writeHostedAgentStatus(config, { state: "paired_and_polling", relayUrl, lastPollAt: new Date().toISOString() });
        const handled = await pollRelayOnce({
          relayUrl,
          agentToken,
          executor,
          waitMs: config.relayPollTimeoutMs,
          cloudflareAccessClientId: config.cloudflareAccessClientId,
          cloudflareAccessClientSecret: config.cloudflareAccessClientSecret,
        });
        if (handled) console.log(`[agent] handled relay request at ${new Date().toISOString()}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        writeHostedAgentStatus(config, { state: "error", relayUrl, error: message });
        console.error(`[agent] ${message}`);
        await sleep(3000);
      }
    }
  } catch (error) {
    writeHostedAgentStatus(config, {
      state: "crashed",
      relayUrl: argValue(args, "--relay-url") ?? config.relayUrl ?? config.publicBaseUrl,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

async function pairCommand(args: string[]): Promise<void> {
  const relayUrlArg = argValue(args, "--relay-url");
  const config = loadConfig(process.env, { ownerTokenRequired: false });
  const relayUrl = relayUrlArg ?? config.relayUrl;
  if (relayUrl) {
    const body = await startRelayPairing(relayUrl, config, argValue(args, "--device-name") ?? deviceName());
    console.log("Pair this local device with ChatGPT.");
    console.log(`Resource: ${body.resource ?? new URL("/mcp", relayUrl).href}`);
    console.log(`Pairing code: ${body.pairingCode}`);
    console.log(`Device ID: ${body.deviceId}`);
    console.log(`Expires at: ${body.expiresAt}`);
    console.log(`Device token: ${body.deviceToken}`);
    console.log("Enter the pairing code on the ChatGPT approval page for the same Resource URL.");
    console.log("Leave Owner password blank. It is only for the server admin.");
    console.log("Keep the device token private; the local agent uses it to poll the relay.");
    console.log("For normal use, prefer: codexbridge agent --relay-url <relay-url>");
    return;
  }
  const store = new CodexBridgeStore(config.stateDir);
  try {
    const pairingCode = randomPairingCode();
    const deviceToken = randomBytes(32).toString("base64url");
    const pairing = store.startDevicePairing({
      codeHash: hashToken(pairingCode),
      tokenHash: hashToken(deviceToken),
      deviceName: argValue(args, "--device-name") ?? deviceName(),
      userLabel: argValue(args, "--user-label"),
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    });
    console.log("Pair this local device with ChatGPT.");
    console.log(`Pairing code: ${pairingCode}`);
    console.log(`Resource: ${new URL("/mcp", config.publicBaseUrl).href}`);
    console.log(`Device ID: ${pairing.device.id}`);
    console.log(`Expires at: ${pairing.pairing.expiresAt}`);
    console.log("Enter this pairing code on the ContextKM Agent Bridge OAuth approval page.");
    console.log("Leave Owner password blank. It is only for the server admin.");
    console.log("This code is shown once and cannot be recovered later; run pair again to create a new one.");
  } finally {
    store.close();
  }
}

async function doctorCommand(): Promise<void> {
  const config = loadConfig();
  const checks = await runDoctor(config);
  for (const check of checks) {
    console.log(`${check.ok ? "ok " : "bad"} ${check.name}: ${check.detail}`);
  }
  if (checks.some((check) => !check.ok)) process.exitCode = 1;
}

function configCommand(args: string[]): void {
  const [subcommand, key, ...rest] = args;
  if (subcommand === "get") {
    console.log(JSON.stringify(getPersistedConfig(), null, 2));
    return;
  }
  if (subcommand === "set" && key && rest.length > 0) {
    setPersistedConfig(key, rest.join(" "));
    console.log(`set ${key}`);
    return;
  }
  throw new Error("Usage: codexbridge config get | codexbridge config set <key> <value>");
}

function ownerCommand(args: string[]): void {
  const [subcommand] = args;
  const configDir = defaultConfigDir();
  const file = authPath(configDir);
  if (subcommand === "show") {
    const auth = readAuthFile(file);
    if (!auth.ownerToken) throw new Error(`Owner password is missing. Run "codexbridge init" first.`);
    console.log(auth.ownerToken);
    return;
  }
  if (subcommand === "rotate") {
    const auth = existsSync(file) ? readAuthFile(file) : {};
    const ownerToken = randomBytes(24).toString("base64url");
    writeFileSync(file, `${JSON.stringify({ ...auth, ownerToken }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    console.log(`New owner password: ${ownerToken}`);
    console.log("Restart the MCP server so the new owner password is loaded.");
    return;
  }
  throw new Error("Usage: codexbridge owner show | codexbridge owner rotate");
}

function printHelp(): void {
  console.log(`ContextKM Agent Bridge

Commands:
  init                 Create ~/.codexbridge config and owner password
  serve                Start the MCP server
  agent                Poll a hosted relay and execute public tools locally
  pair                 Create a one-time local pairing code
  pair --relay-url URL Create a one-time pairing code on a hosted relay
  owner show           Print this PC's local owner password
  owner rotate         Replace this PC's local owner password
  doctor               Check local dependencies
  config get           Print persisted config
  config set k v       Set publicBaseUrl, allowedRoots, port, runner, bridgeMode, relayUrl, or codexCommand

Environment:
  CODEXBRIDGE_RUNNER=mock
  CODEXBRIDGE_PUBLIC_BASE_URL=https://example.com
  CODEXBRIDGE_ALLOWED_ROOTS=C:\\Users\\you\\dev
  CODEXBRIDGE_PUBLIC_REVIEW_MODE=1
  CODEXBRIDGE_BRIDGE_MODE=relay
  CODEXBRIDGE_AGENT_TOKEN=<paired-device-token>
  OPENAI_API_KEY=<local-only key used by Codex runner, never sent to ChatGPT>
`);
}

function argValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  return value?.trim() ? value : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readAuthFile(path: string): { ownerToken?: string; openaiApiKey?: string } {
  if (!existsSync(path)) throw new Error(`Auth file not found: ${path}. Run "codexbridge init" first.`);
  return JSON.parse(readFileSync(path, "utf8")) as { ownerToken?: string; openaiApiKey?: string };
}

async function pairAgent(relayUrl: string, config: ReturnType<typeof loadConfig>): Promise<string> {
  const body = await startRelayPairing(relayUrl, config, deviceName());
  writeHostedAgentStatus(config, {
    state: "waiting_for_approval",
    relayUrl,
    resource: body.resource ?? new URL("/mcp", relayUrl).href,
    deviceId: body.deviceId,
    expiresAt: body.expiresAt,
  });
  console.log("Pair this local device with ChatGPT.");
  console.log(`Resource: ${body.resource ?? new URL("/mcp", relayUrl).href}`);
  console.log(`Pairing code: ${body.pairingCode}`);
  console.log(`Device ID: ${body.deviceId}`);
  console.log(`Expires at: ${body.expiresAt}`);
  console.log("Leave Owner password blank. It is only for the server admin.");
  console.log("Enter this pairing code on the ContextKM Agent Bridge OAuth approval page.");
  for (;;) {
    await sleep(3000);
    const statusResponse = await fetch(new URL("/agent/status", relayUrl), {
      headers: { authorization: `Bearer ${body.deviceToken}`, ...cloudflareHeaders(config) },
    });
    const statusBody = (await parseJsonResponse(statusResponse)) as { device?: { status?: string } };
    const status = statusBody.device?.status;
    if (status === "active") {
      console.log("Device paired. Starting relay polling.");
      writeHostedAgentStatus(config, {
        state: "paired_and_polling",
        relayUrl,
        resource: body.resource ?? new URL("/mcp", relayUrl).href,
        deviceId: body.deviceId,
      });
      return body.deviceToken;
    }
    if (status === "revoked" || status === "paused") throw new Error(`Device is ${status}.`);
    writeHostedAgentStatus(config, {
      state: "waiting_for_approval",
      relayUrl,
      resource: body.resource ?? new URL("/mcp", relayUrl).href,
      deviceId: body.deviceId,
      expiresAt: body.expiresAt,
    });
    console.log(`[agent] waiting for pairing approval (${status ?? "unknown"})`);
  }
}

async function printReconnectPairing(
  relayUrl: string,
  config: ReturnType<typeof loadConfig>,
  agentToken: string,
): Promise<void> {
  try {
    const response = await fetch(new URL("/agent/pairing/reconnect", relayUrl), {
      method: "POST",
      headers: {
        authorization: `Bearer ${agentToken}`,
        "content-type": "application/json",
        ...cloudflareHeaders(config),
      },
      body: "{}",
    });
    const body = (await parseJsonResponse(response)) as {
      pairingCode: string;
      deviceId: string;
      expiresAt: string;
      resource?: string;
    };
    console.log("Reconnect this local device with ChatGPT.");
    console.log(`Resource: ${body.resource ?? new URL("/mcp", relayUrl).href}`);
    console.log(`Pairing code: ${body.pairingCode}`);
    console.log(`Device ID: ${body.deviceId}`);
    console.log(`Expires at: ${body.expiresAt}`);
    console.log("Leave Owner password blank. It is only for the server admin.");
    writeHostedAgentStatus(config, {
      state: "paired_and_polling",
      relayUrl,
      resource: body.resource ?? new URL("/mcp", relayUrl).href,
      deviceId: body.deviceId,
      reconnectExpiresAt: body.expiresAt,
    });
  } catch (error) {
    console.error(`[agent] could not create reconnect pairing code: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function waitForProvidedAgentToken(
  relayUrl: string,
  config: ReturnType<typeof loadConfig>,
  agentToken: string,
  initialStatus?: RelayAgentStatus,
): Promise<void> {
  let status = initialStatus;
  for (;;) {
    status ??= await readRelayAgentStatus(relayUrl, config, agentToken);
    if (status.status === "active") {
      console.log("Device paired. Starting relay polling.");
      writeHostedAgentStatus(config, {
        state: "paired_and_polling",
        relayUrl,
        resource: status.resource,
        deviceId: status.deviceId,
      });
      return;
    }
    if (status.status === "revoked" || status.status === "paused") throw new Error(`Device is ${status.status}.`);
    writeHostedAgentStatus(config, {
      state: "waiting_for_approval",
      relayUrl,
      resource: status.resource,
      deviceId: status.deviceId,
    });
    console.log(`[agent] waiting for pairing approval (${status.status ?? "unknown"})`);
    await sleep(3000);
    status = undefined;
  }
}

type RelayAgentStatus = {
  status?: string;
  deviceId?: string;
  resource: string;
};

async function readRelayAgentStatus(
  relayUrl: string,
  config: ReturnType<typeof loadConfig>,
  agentToken: string,
): Promise<RelayAgentStatus> {
  const response = await fetch(new URL("/agent/status", relayUrl), {
    headers: { authorization: `Bearer ${agentToken}`, ...cloudflareHeaders(config) },
  });
  const body = (await parseJsonResponse(response)) as { device?: { status?: string; id?: string } };
  return {
    status: body.device?.status,
    deviceId: body.device?.id,
    resource: new URL("/mcp", relayUrl).href,
  };
}

function writeHostedAgentStatus(
  config: ReturnType<typeof loadConfig>,
  status: Record<string, unknown>,
): void {
  try {
    mkdirSync(config.stateDir, { recursive: true });
    writeFileSync(
      join(config.stateDir, "hosted-agent-status.json"),
      `${JSON.stringify({ ...status, pid: process.pid, updatedAt: new Date().toISOString() }, null, 2)}\n`,
      "utf8",
    );
  } catch {
    // Status is best-effort dashboard telemetry; never stop the agent because of it.
  }
}

async function startRelayPairing(
  relayUrl: string,
  config: ReturnType<typeof loadConfig>,
  name: string,
): Promise<{
  pairingCode: string;
  deviceToken: string;
  deviceId: string;
  expiresAt: string;
  resource?: string;
}> {
  const response = await fetch(new URL("/agent/pairing/start", relayUrl), {
    method: "POST",
    headers: { "content-type": "application/json", ...cloudflareHeaders(config) },
    body: JSON.stringify({ deviceName: name }),
  });
  return (await parseJsonResponse(response)) as {
    pairingCode: string;
    deviceToken: string;
    deviceId: string;
    expiresAt: string;
    resource?: string;
  };
}

async function assertAgentPrivilegeAllowed(allowAdministratorAgent: boolean): Promise<void> {
  if (allowAdministratorAgent || process.platform !== "win32") return;
  try {
    await execFileAsync("net", ["session"], { windowsHide: true });
    throw new Error(
      "Refusing to run local agent as Administrator. Restart without elevation or set CODEXBRIDGE_ALLOW_ADMINISTRATOR_AGENT=1.",
    );
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Refusing to run")) throw error;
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

function deviceName(): string {
  return `${process.platform}-${process.env.COMPUTERNAME ?? process.env.HOSTNAME ?? "local-agent"}`;
}

function randomPairingCode(): string {
  return randomBytes(5).toString("base64url").replace(/[^A-Z0-9]/gi, "").slice(0, 8).toUpperCase().padEnd(8, "7");
}

function cloudflareHeaders(config: ReturnType<typeof loadConfig>): Record<string, string> {
  if (!config.cloudflareAccessClientId || !config.cloudflareAccessClientSecret) return {};
  return {
    "CF-Access-Client-Id": config.cloudflareAccessClientId,
    "CF-Access-Client-Secret": config.cloudflareAccessClientSecret,
  };
}

main().catch((error) => {
  if (process.argv[2] === "agent") {
    try {
      const config = loadConfig(process.env, { ownerTokenRequired: false });
      writeHostedAgentStatus(config, {
        state: "crashed",
        relayUrl: config.relayUrl ?? config.publicBaseUrl,
        error: error instanceof Error ? error.message : String(error),
      });
    } catch {
      // Ignore secondary status-write failures while exiting.
    }
  }
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
