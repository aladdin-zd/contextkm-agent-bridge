import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createWriteStream } from "node:fs";
import { appendFile, mkdir, opendir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "./config.js";
import { CodexBridgeStore } from "./db.js";
import { assertAllowedPath, normalizePath } from "./paths.js";
import type { CodexApprovedSessionRecord, CodexSessionRunRecord } from "./types.js";

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_MAX_TURNS = 20;
const MAX_TURNS = 100;
const MAX_MESSAGE_BYTES = 12_000;
const DEFAULT_TOTAL_BYTES = 120_000;
const MAX_TOTAL_BYTES = 500_000;
const MAX_OUTPUT_BYTES = 6_000;

const runProcesses = new Map<string, ChildProcessWithoutNullStreams>();
const runExitCodes = new Map<string, number | null>();

export type CodexSessionSummary = {
  sessionId: string;
  threadName: string | null;
  updatedAt: string | null;
  cwd: string | null;
  hasRollout: boolean;
  approved: boolean;
  approvedAt: string | null;
};

type InternalCodexSessionSummary = Omit<CodexSessionSummary, "hasRollout"> & {
  rolloutPath: string | null;
};

export type CodexSessionTurn = {
  role: "user" | "assistant" | "tool";
  text: string;
  timestamp: string | null;
  truncated: boolean;
};

export type CodexSessionReadResult = {
  session: CodexSessionSummary;
  turns: CodexSessionTurn[];
  omitted: {
    systemDeveloper: number;
    reasoning: number;
    toolOutput: number;
    oversized: number;
    unknown: number;
  };
  truncated: boolean;
};

type SessionIndexEntry = {
  id: string;
  thread_name?: string;
  threadName?: string;
  updated_at?: string;
  updatedAt?: string;
};

type SessionMeta = {
  id: string;
  cwd: string | null;
};

type CodexSessionServiceOptions = {
  codexHome?: string;
  codexCommand?: string;
  resumeArgsBuilder?: (run: CodexSessionRunRecord) => string[];
};

export class CodexSessionService {
  private readonly codexHome: string;
  private readonly codexCommand: string;
  private readonly resumeArgsBuilder: (run: CodexSessionRunRecord) => string[];

  constructor(
    private readonly config: AppConfig,
    private readonly store: CodexBridgeStore,
    options: CodexSessionServiceOptions = {},
  ) {
    this.codexHome = normalizePath(options.codexHome ?? join(homedir(), ".codex"));
    this.codexCommand = options.codexCommand ?? config.codexCommand;
    this.resumeArgsBuilder = options.resumeArgsBuilder ?? defaultResumeArgs;
  }

  async listLocalSessions(limit = 50): Promise<CodexSessionSummary[]> {
    return (await this.listLocalSessionInternals(limit)).map(exposeSession);
  }

  private async listLocalSessionInternals(limit = 50): Promise<InternalCodexSessionSummary[]> {
    const approved = new Map(this.store.listApprovedCodexSessions().map((session) => [session.sessionId, session]));
    const entries = await this.readSessionIndex();
    const result: InternalCodexSessionSummary[] = [];
    for (const entry of entries.slice(-Math.min(Math.max(limit, 1), 200)).reverse()) {
      if (!isValidSessionId(entry.id)) continue;
      const approvedRecord = approved.get(entry.id);
      const rolloutPath = await this.findRolloutPath(entry.id);
      const meta = rolloutPath ? await this.readSessionMeta(rolloutPath, entry.id) : undefined;
      result.push({
        sessionId: entry.id,
        threadName: entry.thread_name ?? entry.threadName ?? approvedRecord?.threadName ?? null,
        updatedAt: entry.updated_at ?? entry.updatedAt ?? approvedRecord?.updatedAt ?? null,
        cwd: meta?.cwd ?? approvedRecord?.cwd ?? null,
        rolloutPath,
        approved: Boolean(approvedRecord),
        approvedAt: approvedRecord?.approvedAt ?? null,
      });
    }
    return result;
  }

  async listApprovedSessions(limit = 50): Promise<CodexSessionSummary[]> {
    const localById = new Map((await this.listLocalSessionInternals(200)).map((session) => [session.sessionId, session]));
    return this.store
      .listApprovedCodexSessions()
      .slice(0, Math.min(Math.max(limit, 1), 200))
      .map((approved) =>
        exposeSession({
          sessionId: approved.sessionId,
          threadName: localById.get(approved.sessionId)?.threadName ?? approved.threadName,
          updatedAt: localById.get(approved.sessionId)?.updatedAt ?? approved.updatedAt,
          cwd: localById.get(approved.sessionId)?.cwd ?? approved.cwd,
          rolloutPath: localById.get(approved.sessionId)?.rolloutPath ?? null,
          approved: true,
          approvedAt: approved.approvedAt,
        }),
      );
  }

  async approveSession(sessionId: string): Promise<CodexApprovedSessionRecord> {
    assertSessionId(sessionId);
    const summary = await this.requireLocalSession(sessionId);
    const cwd = summary.cwd;
    if (!cwd) throw new Error(`Codex session has no cwd metadata: ${sessionId}`);
    this.assertAllowedSessionCwd(cwd);
    return this.store.approveCodexSession({
      sessionId,
      cwd,
      threadName: summary.threadName,
      label: summary.threadName,
    });
  }

  revokeSession(sessionId: string): void {
    assertSessionId(sessionId);
    this.store.revokeCodexSession(sessionId);
  }

  async readSession(input: {
    sessionId: string;
    maxTurns?: number;
    includeOutputs?: boolean;
    maxBytes?: number;
    requireApproval?: boolean;
  }): Promise<CodexSessionReadResult> {
    const requireApproval = input.requireApproval ?? true;
    const summary = requireApproval
      ? await this.requireApprovedSession(input.sessionId)
      : await this.requireLocalSession(input.sessionId);
    if (!summary.rolloutPath) throw new Error(`Codex session rollout not found: ${input.sessionId}`);
    const safeMaxTurns = Math.min(Math.max(input.maxTurns ?? DEFAULT_MAX_TURNS, 1), MAX_TURNS);
    const maxBytes = Math.min(Math.max(input.maxBytes ?? DEFAULT_TOTAL_BYTES, 1), MAX_TOTAL_BYTES);
    const parsed = await readJsonl(summary.rolloutPath);
    const omitted = { systemDeveloper: 0, reasoning: 0, toolOutput: 0, oversized: 0, unknown: 0 };
    const collected: CodexSessionTurn[] = [];
    let totalBytes = 0;
    let truncated = false;

    for (const item of parsed.reverse()) {
      if (collected.length >= safeMaxTurns) break;
      const turn = normalizeVisibleTurn(item, input.includeOutputs ?? false, omitted);
      if (!turn) continue;
      const redacted = redactSensitiveText(turn.text);
      const bounded = boundText(redacted, turn.role === "tool" ? MAX_OUTPUT_BYTES : MAX_MESSAGE_BYTES);
      if (bounded.truncated) omitted.oversized += 1;
      const nextBytes = Buffer.byteLength(bounded.text, "utf8");
      if (totalBytes + nextBytes > maxBytes) {
        truncated = true;
        break;
      }
      totalBytes += nextBytes;
      collected.push({
        ...turn,
        text: bounded.text,
        truncated: bounded.truncated,
      });
    }

    return {
      session: exposeSession(summary),
      turns: collected.reverse(),
      omitted,
      truncated,
    };
  }

  async sendMessage(input: { sessionId: string; prompt: string }): Promise<CodexSessionRunRecord> {
    const prompt = input.prompt.trim();
    if (!prompt) throw new Error("prompt is required");
    const session = await this.requireApprovedSession(input.sessionId);
    const cwd = session.cwd;
    if (!cwd) throw new Error(`Approved Codex session has no cwd metadata: ${input.sessionId}`);
    const safeCwd = this.assertAllowedSessionCwd(cwd);
    const logsDir = join(this.config.stateDir, "codex-session-runs");
    await mkdir(logsDir, { recursive: true });
    const run = this.store.createCodexSessionRun({
      id: `csrun_${crypto.randomUUID()}`,
      sessionId: input.sessionId,
      prompt,
      state: "queued",
      cwd: safeCwd,
      runnerPid: null,
      runnerCommand: "",
      logPath: join(logsDir, `${Date.now()}-${crypto.randomUUID()}.log`),
      error: null,
    });
    return this.startRun(run);
  }

  async getRun(runId: string): Promise<CodexSessionRunRecord> {
    const run = this.requireRun(runId);
    if (run.state === "running") {
      const exitCode = runExitCodes.get(run.id);
      if (exitCode === 0) {
        return this.store.updateCodexSessionRun(run.id, { state: "needs_review", error: null });
      }
      if (exitCode !== undefined) {
        return this.store.updateCodexSessionRun(run.id, {
          state: "failed",
          error: `Codex session resume exited with code ${exitCode}`,
        });
      }
    }
    return this.requireRun(runId);
  }

  async readRunLog(runId: string, maxBytes = 128_000): Promise<string> {
    const run = this.requireRun(runId);
    return readTail(run.logPath, maxBytes);
  }

  async cancelRun(runId: string): Promise<CodexSessionRunRecord> {
    const run = this.requireRun(runId);
    const child = runProcesses.get(run.id);
    if (child) {
      child.kill("SIGTERM");
      runProcesses.delete(run.id);
    }
    runExitCodes.set(run.id, 1);
    await appendFile(run.logPath, "\n[codex-session-run cancelled]\n").catch(() => undefined);
    return this.store.updateCodexSessionRun(run.id, { state: "cancelled" });
  }

  listRuns(sessionId?: string): CodexSessionRunRecord[] {
    if (sessionId) assertSessionId(sessionId);
    return this.store.listCodexSessionRuns(sessionId);
  }

  private async startRun(run: CodexSessionRunRecord): Promise<CodexSessionRunRecord> {
    const args = this.resumeArgsBuilder(run);
    await appendFile(run.logPath, sessionRunHeader(run, [this.codexCommand, ...args]));
    const started = this.store.updateCodexSessionRun(run.id, { state: "running" });
    const child = spawn(this.codexCommand, args, {
      cwd: run.cwd,
      env: { ...process.env, ...(this.config.openaiApiKey ? { OPENAI_API_KEY: this.config.openaiApiKey } : {}) },
      windowsHide: true,
      shell: false,
    });
    child.stdin.end();
    runProcesses.set(run.id, child);
    const stream = createWriteStream(run.logPath, { flags: "a", encoding: "utf8" });
    child.stdout.pipe(stream, { end: false });
    child.stderr.pipe(stream, { end: false });
    child.on("error", async (error) => {
      runExitCodes.set(run.id, 1);
      await appendFile(run.logPath, `\n[runner error] ${error.message}\n`);
      stream.end();
      runProcesses.delete(run.id);
      this.store.updateCodexSessionRun(run.id, { state: "failed", error: error.message });
    });
    child.on("exit", async (code) => {
      runExitCodes.set(run.id, code);
      await appendFile(run.logPath, `\n[runner exit] code=${code}\n`);
      stream.end();
      runProcesses.delete(run.id);
    });
    return this.store.updateCodexSessionRun(started.id, {
      runnerPid: child.pid ?? null,
      runnerCommand: redactCommand([this.codexCommand, ...args]),
    });
  }

  private async requireApprovedSession(sessionId: string): Promise<InternalCodexSessionSummary> {
    assertSessionId(sessionId);
    const approved = this.store.getApprovedCodexSession(sessionId);
    if (!approved) throw new Error(`Codex session is not approved: ${sessionId}`);
    this.assertAllowedSessionCwd(approved.cwd);
    const local = await this.findLocalSession(sessionId);
    return {
      sessionId,
      threadName: local?.threadName ?? approved.threadName,
      updatedAt: local?.updatedAt ?? approved.updatedAt,
      cwd: local?.cwd ?? approved.cwd,
      rolloutPath: local?.rolloutPath ?? null,
      approved: true,
      approvedAt: approved.approvedAt,
    };
  }

  private async requireLocalSession(sessionId: string): Promise<InternalCodexSessionSummary> {
    assertSessionId(sessionId);
    const session = await this.findLocalSession(sessionId);
    if (!session) throw new Error(`Codex session not found: ${sessionId}`);
    return session;
  }

  private async findLocalSession(sessionId: string): Promise<InternalCodexSessionSummary | undefined> {
    const approved = this.store.getApprovedCodexSession(sessionId);
    const index = (await this.readSessionIndex()).find((entry) => entry.id === sessionId);
    const rolloutPath = await this.findRolloutPath(sessionId);
    if (!index && !rolloutPath && !approved) return undefined;
    const meta = rolloutPath ? await this.readSessionMeta(rolloutPath, sessionId) : undefined;
    return {
      sessionId,
      threadName: index?.thread_name ?? index?.threadName ?? approved?.threadName ?? null,
      updatedAt: index?.updated_at ?? index?.updatedAt ?? approved?.updatedAt ?? null,
      cwd: meta?.cwd ?? approved?.cwd ?? null,
      rolloutPath,
      approved: Boolean(approved),
      approvedAt: approved?.approvedAt ?? null,
    };
  }

  private assertAllowedSessionCwd(cwd: string): string {
    return assertAllowedPath(cwd, [...this.config.allowedRoots, this.config.worktreeRoot]);
  }

  private async readSessionIndex(): Promise<SessionIndexEntry[]> {
    const path = join(this.codexHome, "session_index.jsonl");
    const content = await readFile(path, "utf8").catch(() => "");
    return content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => parseJson(line))
      .filter((item): item is SessionIndexEntry => isObject(item) && typeof item.id === "string");
  }

  private async findRolloutPath(sessionId: string): Promise<string | null> {
    const roots = [join(this.codexHome, "sessions"), join(this.codexHome, "archived_sessions")];
    for (const root of roots) {
      const found = await findFileByName(root, sessionId);
      if (found) return found;
    }
    return null;
  }

  private async readSessionMeta(rolloutPath: string, sessionId: string): Promise<SessionMeta | undefined> {
    const parsed = await readJsonl(rolloutPath, 100);
    for (const item of parsed) {
      if (!item || item.type !== "session_meta" || !isObject(item.payload)) continue;
      const id = stringValue(item.payload.id);
      if (id !== sessionId) continue;
      return {
        id,
        cwd: stringValue(item.payload.cwd) ?? null,
      };
    }
    return undefined;
  }

  private requireRun(runId: string): CodexSessionRunRecord {
    const run = this.store.getCodexSessionRun(runId);
    if (!run) throw new Error(`Unknown Codex session run: ${runId}`);
    return run;
  }
}

async function findFileByName(root: string, sessionId: string): Promise<string | null> {
  const rootStat = await stat(root).catch(() => undefined);
  if (!rootStat?.isDirectory()) return null;
  const stack = [root];
  while (stack.length > 0) {
    const directory = stack.pop()!;
    const entries = await opendir(directory).catch(() => undefined);
    if (!entries) continue;
    for await (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
        continue;
      }
      if (entry.isFile() && entry.name.endsWith(".jsonl") && entry.name.includes(sessionId)) {
        return path;
      }
    }
  }
  return null;
}

function exposeSession(session: InternalCodexSessionSummary): CodexSessionSummary {
  return {
    sessionId: session.sessionId,
    threadName: session.threadName,
    updatedAt: session.updatedAt,
    cwd: session.cwd,
    hasRollout: Boolean(session.rolloutPath),
    approved: session.approved,
    approvedAt: session.approvedAt,
  };
}

async function readJsonl(path: string, limit?: number): Promise<Record<string, unknown>[]> {
  const content = await readFile(path, "utf8");
  const lines = content.split(/\r?\n/).filter(Boolean);
  const selected = limit ? lines.slice(0, limit) : lines;
  return selected.map((line) => parseJson(line)).filter(isObject);
}

function normalizeVisibleTurn(
  item: Record<string, unknown>,
  includeOutputs: boolean,
  omitted: CodexSessionReadResult["omitted"],
): CodexSessionTurn | null {
  const type = stringValue(item.type);
  const payload = isObject(item.payload) ? item.payload : undefined;
  const timestamp = stringValue(item.timestamp) ?? null;
  if (type === "session_meta" || type === "turn_context") {
    omitted.systemDeveloper += 1;
    return null;
  }
  if (!payload) {
    omitted.unknown += 1;
    return null;
  }
  const payloadType = stringValue(payload.type);
  if (payloadType === "reasoning") {
    omitted.reasoning += 1;
    return null;
  }
  if (payloadType === "function_call" || payloadType === "function_call_output") {
    if (!includeOutputs) {
      omitted.toolOutput += 1;
      return null;
    }
    const text = normalizeContent(payload.arguments ?? payload.output ?? payload.result ?? "");
    return text ? { role: "tool", text, timestamp, truncated: false } : null;
  }
  if (payloadType !== "message") {
    omitted.unknown += 1;
    return null;
  }
  const role = stringValue(payload.role);
  if (role === "developer" || role === "system") {
    omitted.systemDeveloper += 1;
    return null;
  }
  if (role !== "user" && role !== "assistant") {
    omitted.unknown += 1;
    return null;
  }
  const text = normalizeContent(payload.content);
  if (!text) return null;
  return { role, text, timestamp, truncated: false };
}

function normalizeContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return typeof value === "object" && value !== null ? JSON.stringify(value) : String(value ?? "");
  const parts: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    if (!isObject(item)) continue;
    const text =
      stringValue(item.text) ??
      stringValue(item.output_text) ??
      stringValue(item.input_text) ??
      stringValue(item.message);
    if (text) parts.push(text);
  }
  return parts.join("\n").trim();
}

function boundText(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength <= maxBytes) return { text, truncated: false };
  return {
    text: `${bytes.subarray(0, maxBytes).toString("utf8")}\n[truncated to ${maxBytes} bytes]`,
    truncated: true,
  };
}

function redactSensitiveText(text: string): string {
  return text
    .replace(/\bsk-[A-Za-z0-9_-]{20,}\b/g, "[redacted-openai-key]")
    .replace(/\b(code-[A-Za-z0-9_-]{12,})\b/g, "[redacted-oauth-code]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}/gi, "$1[redacted-token]")
    .replace(/\b(owner[_-]?token|api[_-]?key|access[_-]?token|refresh[_-]?token|password)\s*[:=]\s*['\"]?[^'\"\s]+/gi, "$1=[redacted]")
    .replace(/[A-Z]:\\Users\\[^\\\s]+\\.codex\\[^\s"'<>]*/gi, "[redacted-codex-path]")
    .replace(/\/home\/[^/\s]+\/\.codex\/[^\s"'<>]*/gi, "[redacted-codex-path]");
}

async function readTail(path: string, maxBytes: number): Promise<string> {
  const details = await stat(path).catch(() => undefined);
  if (!details) return "";
  const content = await readFile(path);
  if (content.byteLength <= maxBytes) return content.toString("utf8");
  return `[log truncated to last ${maxBytes} bytes]\n${content.subarray(content.byteLength - maxBytes).toString("utf8")}`;
}

function sessionRunHeader(run: CodexSessionRunRecord, command: string[]): string {
  return [
    `[contextkm-agent-bridge] session-run=${run.id}`,
    `[contextkm-agent-bridge] session=${run.sessionId}`,
    `[contextkm-agent-bridge] cwd=${run.cwd}`,
    `[contextkm-agent-bridge] command=${redactCommand(command)}`,
    "",
  ].join("\n");
}

function redactCommand(parts: string[]): string {
  return parts
    .map((part) =>
      /token|secret|password|api[_-]?key/i.test(part)
        ? "[redacted]"
        : part.length > 500
          ? `${part.slice(0, 497)}...`
          : part,
    )
    .join(" ");
}

export function defaultResumeArgs(run: CodexSessionRunRecord): string[] {
  return [
    "--ask-for-approval",
    "never",
    "exec",
    "--sandbox",
    "workspace-write",
    "resume",
    run.sessionId,
    run.prompt,
  ];
}

function assertSessionId(sessionId: string): void {
  if (!isValidSessionId(sessionId)) throw new Error(`Invalid Codex session id: ${sessionId}`);
}

function isValidSessionId(sessionId: string): boolean {
  return SESSION_ID_PATTERN.test(sessionId);
}

function parseJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}
