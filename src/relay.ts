import type express from "express";
import { randomBytes, randomInt } from "node:crypto";
import { rateLimit } from "express-rate-limit";
import type { AppConfig } from "./config.js";
import { hashToken } from "./auth.js";
import type { CodexBridgeStore } from "./db.js";
import type { PublicToolExecutor, PublicToolName } from "./public_tools.js";
import { isPublicToolName } from "./public_tools.js";
import type { BridgeDeviceRecord, BridgePrincipal } from "./types.js";

type RelayJob = {
  id: string;
  userId: string;
  deviceId: string;
  tool: PublicToolName;
  input: Record<string, unknown>;
  createdAt: string;
  expiresAt: string;
};

type PendingJob = RelayJob & {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
};

type WaitingPoll = {
  deviceId: string;
  resolve: (job: RelayJob | null) => void;
  timeout: NodeJS.Timeout;
};

/** Per device, so one busy or abusive device cannot fill the relay's memory. */
const MAX_JOBS_PER_DEVICE = 32;
const MAX_POLLS_PER_DEVICE = 3;
/** For the whole relay: a waiting job can hold up to 2 MB. */
const MAX_JOBS = 500;
export const DEFAULT_MAX_CONNECTED_DEVICES = 1000;

/** The relay is full. Agents retry on their own after a few seconds. */
export class RelayBusyError extends Error {
  constructor() {
    super("The relay is full right now. Try again in a minute, or run your own relay.");
  }
}

export class RelayBroker {
  private readonly pending: PendingJob[] = [];
  private readonly waitingPolls: WaitingPoll[] = [];
  private readonly inflight = new Map<string, PendingJob>();
  private lastPollAt: string | null = null;
  private lastResultAt: string | null = null;

  constructor(
    private readonly requestTimeoutMs: number,
    private readonly maxWaitingPolls = DEFAULT_MAX_CONNECTED_DEVICES,
    private readonly maxJobs = MAX_JOBS,
  ) {}

  request(principal: BridgePrincipal, tool: PublicToolName, input: Record<string, unknown>): Promise<unknown> {
    if (this.jobCount(principal.deviceId) >= MAX_JOBS_PER_DEVICE) {
      return Promise.reject(new Error("Too many requests are already waiting for this device. Try again shortly."));
    }
    if (this.pending.length + this.inflight.size >= this.maxJobs) return Promise.reject(new RelayBusyError());
    const job: PendingJob = {
      id: `relay_${crypto.randomUUID()}`,
      userId: principal.userId,
      deviceId: principal.deviceId,
      tool,
      input,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + this.requestTimeoutMs).toISOString(),
      resolve: () => undefined,
      reject: () => undefined,
      timeout: setTimeout(() => undefined, 0),
    };
    clearTimeout(job.timeout);
    const promise = new Promise<unknown>((resolve, reject) => {
      job.resolve = resolve;
      job.reject = reject;
      job.timeout = setTimeout(() => {
        this.removePending(job.id);
        this.inflight.delete(job.id);
        reject(new Error(`Relay request timed out waiting for local agent: ${tool}`));
      }, this.requestTimeoutMs);
    });
    const waiter = this.shiftWaiter(job.deviceId);
    if (waiter) {
      clearTimeout(waiter.timeout);
      this.inflight.set(job.id, job);
      waiter.resolve(toRelayJob(job));
    } else {
      this.pending.push(job);
    }
    return promise;
  }

  poll(principal: BridgePrincipal, waitMs: number): Promise<RelayJob | null> {
    this.lastPollAt = new Date().toISOString();
    const job = this.shiftPending(principal.deviceId);
    if (job) {
      this.inflight.set(job.id, job);
      return Promise.resolve(toRelayJob(job));
    }
    // An agent that reconnects leaves its old poll behind; end the oldest ones.
    while (this.waitingPolls.filter((waiter) => waiter.deviceId === principal.deviceId).length >= MAX_POLLS_PER_DEVICE) {
      const oldest = this.shiftWaiter(principal.deviceId);
      if (!oldest) break;
      clearTimeout(oldest.timeout);
      oldest.resolve(null);
    }
    if (this.waitingPolls.length >= this.maxWaitingPolls) return Promise.reject(new RelayBusyError());
    return new Promise((resolve) => {
      const waiter: WaitingPoll = {
        deviceId: principal.deviceId,
        resolve,
        timeout: setTimeout(() => {
          this.removeWaiter(waiter);
          resolve(null);
        }, waitMs),
      };
      this.waitingPolls.push(waiter);
    });
  }

  resolve(principal: BridgePrincipal, id: string, result: unknown): void {
    const job = this.inflight.get(id);
    if (!job) throw new Error(`Unknown relay request: ${id}`);
    if (job.deviceId !== principal.deviceId || job.userId !== principal.userId) {
      throw new Error(`Relay request does not belong to this device: ${id}`);
    }
    clearTimeout(job.timeout);
    this.inflight.delete(id);
    this.lastResultAt = new Date().toISOString();
    job.resolve(result);
  }

  reject(principal: BridgePrincipal, id: string, message: string): void {
    const job = this.inflight.get(id);
    if (!job) throw new Error(`Unknown relay request: ${id}`);
    if (job.deviceId !== principal.deviceId || job.userId !== principal.userId) {
      throw new Error(`Relay request does not belong to this device: ${id}`);
    }
    clearTimeout(job.timeout);
    this.inflight.delete(id);
    this.lastResultAt = new Date().toISOString();
    job.reject(new Error(message || "Local agent returned an error"));
  }

  stats(): Record<string, unknown> {
    return {
      pending: this.pending.length,
      inflight: this.inflight.size,
      waitingPolls: this.waitingPolls.length,
      lastPollAt: this.lastPollAt,
      lastResultAt: this.lastResultAt,
    };
  }

  private jobCount(deviceId: string): number {
    let count = this.pending.filter((job) => job.deviceId === deviceId).length;
    for (const job of this.inflight.values()) if (job.deviceId === deviceId) count += 1;
    return count;
  }

  private removePending(id: string): void {
    const index = this.pending.findIndex((job) => job.id === id);
    if (index >= 0) this.pending.splice(index, 1);
  }

  private shiftPending(deviceId: string): PendingJob | undefined {
    const index = this.pending.findIndex((job) => job.deviceId === deviceId);
    if (index < 0) return undefined;
    return this.pending.splice(index, 1)[0];
  }

  private shiftWaiter(deviceId: string): WaitingPoll | undefined {
    const index = this.waitingPolls.findIndex((waiter) => waiter.deviceId === deviceId);
    if (index < 0) return undefined;
    return this.waitingPolls.splice(index, 1)[0];
  }

  private removeWaiter(waiter: WaitingPoll): void {
    const index = this.waitingPolls.indexOf(waiter);
    if (index >= 0) this.waitingPolls.splice(index, 1);
  }
}

export class RelayPublicToolExecutor implements PublicToolExecutor {
  constructor(
    private readonly broker: RelayBroker,
    private readonly principal?: BridgePrincipal,
  ) {}

  async execute(tool: PublicToolName, input: Record<string, unknown>): Promise<unknown> {
    if (!this.principal) {
      throw new Error("No paired local device is bound to this ChatGPT connection.");
    }
    return this.broker.request(this.principal, tool, input);
  }
}

export function registerRelayAgentRoutes(
  app: express.Express,
  config: AppConfig,
  broker: RelayBroker,
  store: CodexBridgeStore,
): void {
  // Unauthenticated and writes to the database, so it is limited per visitor.
  const pairingLimit = rateLimit({
    windowMs: 10 * 60_000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many pairing codes requested. Wait a few minutes and try again." },
  });

  // Polling needs about 2 requests per tool call, so only a broken or abusive agent gets here.
  const deviceLimit = rateLimit({
    windowMs: 60_000,
    limit: 600,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => reqDevice(req as express.Request).id,
    message: { error: "This device sends too many requests. Wait a minute." },
  });

  app.post("/agent/pairing/start", pairingLimit, (req, res) => {
    const pairingCode = randomPairingCode();
    const deviceToken = randomToken();
    const resource = new URL("/mcp", config.publicBaseUrl).href;
    const pairing = store.startDevicePairing({
      codeHash: hashToken(pairingCode),
      tokenHash: hashToken(deviceToken),
      deviceName: (typeof req.body?.deviceName === "string" ? req.body.deviceName : deviceName()).slice(0, 80),
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    });
    res.json({
      pairingCode,
      deviceToken,
      deviceId: pairing.device.id,
      status: pairing.device.status,
      expiresAt: pairing.pairing.expiresAt,
      resource,
    });
  });

  app.post("/agent/pairing/reconnect", agentAuth(store), deviceLimit, (req, res) => {
    const device = reqDevice(req);
    const pairingCode = randomPairingCode();
    const pairing = store.startDeviceReconnectPairing({
      deviceId: device.id,
      codeHash: hashToken(pairingCode),
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    });
    res.json({
      pairingCode,
      deviceId: device.id,
      status: device.status,
      expiresAt: pairing.expiresAt,
      resource: new URL("/mcp", config.publicBaseUrl).href,
    });
  });

  app.get("/agent/status", agentAuth(store, { allowPending: true }), deviceLimit, (req, res) => {
    const device = reqDevice(req);
    res.json({ ok: true, bridgeMode: config.bridgeMode, device, relay: broker.stats() });
  });

  app.post("/agent/poll", agentAuth(store), deviceLimit, async (req, res) => {
    const principal = reqPrincipal(req);
    const requestedWaitMs = typeof req.body?.waitMs === "number" ? req.body.waitMs : config.relayPollTimeoutMs;
    const waitMs = Math.max(1_000, Math.min(config.relayPollTimeoutMs, requestedWaitMs));
    store.touchDevice(principal.deviceId);
    try {
      res.json({ request: await broker.poll(principal, waitMs) });
    } catch (error) {
      if (!(error instanceof RelayBusyError)) throw error;
      res.status(503).set("Retry-After", "30").json({ error: error.message });
    }
  });

  app.post("/agent/results/:requestId", agentAuth(store), deviceLimit, (req, res) => {
    const principal = reqPrincipal(req);
    const requestId = routeParam(req.params.requestId);
    if (!requestId) {
      res.status(400).json({ error: "requestId is required" });
      return;
    }
    if (req.body?.ok === true) {
      broker.resolve(principal, requestId, req.body.result);
    } else {
      broker.reject(principal, requestId, typeof req.body?.error === "string" ? req.body.error : "Local agent failed");
    }
    res.json({ ok: true });
  });
}

function routeParam(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

export async function pollRelayOnce(input: {
  relayUrl: string;
  agentToken: string;
  executor: PublicToolExecutor;
  waitMs: number;
  cloudflareAccessClientId?: string;
  cloudflareAccessClientSecret?: string;
}): Promise<boolean> {
  const pollResponse = await fetch(new URL("/agent/poll", input.relayUrl), {
    method: "POST",
    headers: {
      authorization: `Bearer ${input.agentToken}`,
      "content-type": "application/json",
      ...cloudflareHeaders(input),
    },
    body: JSON.stringify({ waitMs: input.waitMs }),
  });
  const pollBody = (await parseJsonResponse(pollResponse)) as { request?: RelayJob | null };
  const request = pollBody.request;
  if (!request) return false;
  if (!isPublicToolName(request.tool)) {
    await postRelayResult(input.relayUrl, input.agentToken, request.id, {
      ok: false,
      error: `Unsupported public tool: ${request.tool}`,
    }, input);
    return true;
  }
  try {
    const result = await input.executor.execute(request.tool, request.input);
    await postRelayResult(input.relayUrl, input.agentToken, request.id, { ok: true, result }, input);
  } catch (error) {
    await postRelayResult(input.relayUrl, input.agentToken, request.id, {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }, input);
  }
  return true;
}

function agentAuth(
  store: CodexBridgeStore,
  options: { allowPending?: boolean } = {},
): express.RequestHandler {
  return (req, res, next) => {
    const header = req.header("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
    const device = token ? store.getDeviceByTokenHash(hashToken(token)) : undefined;
    if (!device) {
      res.status(401).json({ error: "Unauthorized agent" });
      return;
    }
    if (device.status === "pending" && !options.allowPending) {
      res.status(403).json({ error: "Device pairing is pending" });
      return;
    }
    if (device.status === "paused" || device.status === "revoked") {
      res.status(403).json({ error: `Device is ${device.status}` });
      return;
    }
    (req as express.Request & { bridgeDevice?: BridgeDeviceRecord }).bridgeDevice = device;
    next();
  };
}

function toRelayJob(job: PendingJob): RelayJob {
  return {
    id: job.id,
    userId: job.userId,
    deviceId: job.deviceId,
    tool: job.tool,
    input: job.input,
    createdAt: job.createdAt,
    expiresAt: job.expiresAt,
  };
}

async function postRelayResult(
  relayUrl: string,
  agentToken: string,
  requestId: string,
  body: { ok: boolean; result?: unknown; error?: string },
  cloudflare?: { cloudflareAccessClientId?: string; cloudflareAccessClientSecret?: string },
): Promise<void> {
  const response = await fetch(new URL(`/agent/results/${encodeURIComponent(requestId)}`, relayUrl), {
    method: "POST",
    headers: {
      authorization: `Bearer ${agentToken}`,
      "content-type": "application/json",
      ...cloudflareHeaders(cloudflare ?? {}),
    },
    body: JSON.stringify(body),
  });
  await parseJsonResponse(response);
}

function reqDevice(req: express.Request): BridgeDeviceRecord {
  const device = (req as express.Request & { bridgeDevice?: BridgeDeviceRecord }).bridgeDevice;
  if (!device) throw new Error("Missing authenticated device");
  return device;
}

function reqPrincipal(req: express.Request): BridgePrincipal {
  const device = reqDevice(req);
  return { userId: device.userId, deviceId: device.id };
}

/** 32 symbols without the look-alikes 0/O and 1/I: 8 of them give 40 bits. */
const PAIRING_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

export function randomPairingCode(): string {
  return Array.from({ length: 8 }, () => PAIRING_ALPHABET[randomInt(PAIRING_ALPHABET.length)]).join("");
}

function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

function deviceName(): string {
  return `${process.platform}-${process.env.COMPUTERNAME ?? process.env.HOSTNAME ?? "local-agent"}`;
}

function cloudflareHeaders(input: {
  cloudflareAccessClientId?: string;
  cloudflareAccessClientSecret?: string;
}): Record<string, string> {
  if (!input.cloudflareAccessClientId || !input.cloudflareAccessClientSecret) return {};
  return {
    "CF-Access-Client-Id": input.cloudflareAccessClientId,
    "CF-Access-Client-Secret": input.cloudflareAccessClientSecret,
  };
}

async function parseJsonResponse(response: Response): Promise<unknown> {
  const text = await response.text();
  const data = text ? JSON.parse(text) : {};
  if (!response.ok) {
    throw new Error(typeof data === "object" && data && "error" in data ? String(data.error) : response.statusText);
  }
  return data;
}
