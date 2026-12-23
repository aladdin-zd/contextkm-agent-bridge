import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createWriteStream } from "node:fs";
import { appendFile, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AppConfig } from "./config.js";
import type { RunnerAdapter, RunnerPollResult, RunnerStartInput, RunnerStartResult, TaskRecord } from "./types.js";

const processes = new Map<string, ChildProcessWithoutNullStreams>();
const exitCodes = new Map<string, number | null>();

export function createRunner(config: AppConfig): RunnerAdapter {
  if (config.runner === "mock") return new MockRunnerAdapter();
  return new CodexRunnerAdapter(config.codexCommand, config.codexArgs, config.openaiApiKey);
}

export class CodexRunnerAdapter implements RunnerAdapter {
  readonly kind = "codex";

  constructor(
    private readonly command: string,
    private readonly argsTemplate: string[],
    private readonly openaiApiKey?: string,
  ) {}

  async start(input: RunnerStartInput): Promise<RunnerStartResult> {
    await appendFile(input.logPath, header(input, "codex"));
    const args = this.argsTemplate.flatMap((arg) =>
      arg === "{{prompt}}" ? [input.prompt] : [arg.replaceAll("{{prompt}}", input.prompt)],
    );
    const child = spawn(this.command, args, {
      cwd: input.worktreePath,
      env: { ...process.env, ...(this.openaiApiKey ? { OPENAI_API_KEY: this.openaiApiKey } : {}) },
      windowsHide: true,
      shell: false,
    });
    child.stdin.end();
    processes.set(input.task.id, child);
    const stream = createWriteStream(input.logPath, { flags: "a", encoding: "utf8" });
    child.stdout.pipe(stream, { end: false });
    child.stderr.pipe(stream, { end: false });
    child.on("error", async (error) => {
      exitCodes.set(input.task.id, 1);
      await appendFile(input.logPath, `\n[runner error] ${error.message}\n`);
      stream.end();
      processes.delete(input.task.id);
    });
    child.on("exit", async (code) => {
      exitCodes.set(input.task.id, code);
      await appendFile(input.logPath, `\n[runner exit] code=${code}\n`);
      stream.end();
      processes.delete(input.task.id);
    });
    return {
      pid: child.pid ?? null,
      command: redactCommand([this.command, ...args]),
    };
  }

  async poll(task: TaskRecord): Promise<RunnerPollResult> {
    if (processes.has(task.id)) return { state: "running", exitCode: null };
    const exitCode = exitCodes.get(task.id);
    if (exitCode === undefined && task.state === "running") {
      return { state: "running", exitCode: null };
    }
    if (exitCode === 0) return { state: "needs_review", exitCode };
    if (exitCode !== undefined) return { state: "failed", exitCode, error: `Codex runner exited with code ${exitCode}` };
    return { state: task.state };
  }

  async cancel(task: TaskRecord): Promise<void> {
    const child = processes.get(task.id);
    if (child) {
      child.kill("SIGTERM");
      processes.delete(task.id);
    }
    exitCodes.set(task.id, 1);
  }

  async readLogs(task: TaskRecord, maxBytes = 128_000): Promise<string> {
    return readTail(task.logPath, maxBytes);
  }
}

export class MockRunnerAdapter implements RunnerAdapter {
  readonly kind = "mock";

  async start(input: RunnerStartInput): Promise<RunnerStartResult> {
    await appendFile(input.logPath, header(input, "mock"));
    setTimeout(async () => {
      try {
        await writeFile(join(input.worktreePath, "contextkm-agent-bridge-mock-output.txt"), `${input.prompt}\n`, "utf8");
        await appendFile(input.logPath, "[mock] wrote contextkm-agent-bridge-mock-output.txt\n[runner exit] code=0\n");
        exitCodes.set(input.task.id, 0);
      } catch (error) {
        await appendFile(input.logPath, `[mock error] ${error instanceof Error ? error.message : String(error)}\n`);
        exitCodes.set(input.task.id, 1);
      }
    }, 20);
    return { pid: null, command: "mock-runner" };
  }

  async poll(task: TaskRecord): Promise<RunnerPollResult> {
    const exitCode = exitCodes.get(task.id);
    if (exitCode === undefined) return { state: "running", exitCode: null };
    if (exitCode === 0) return { state: "needs_review", exitCode };
    return { state: "failed", exitCode, error: "Mock runner failed" };
  }

  async cancel(task: TaskRecord): Promise<void> {
    exitCodes.set(task.id, 1);
    await appendFile(task.logPath, "[mock] cancelled\n");
  }

  async readLogs(task: TaskRecord, maxBytes = 128_000): Promise<string> {
    return readTail(task.logPath, maxBytes);
  }
}

async function readTail(path: string, maxBytes: number): Promise<string> {
  const details = await stat(path).catch(() => undefined);
  if (!details) return "";
  const content = await readFile(path);
  if (content.byteLength <= maxBytes) return content.toString("utf8");
  return `[log truncated to last ${maxBytes} bytes]\n${content.subarray(content.byteLength - maxBytes).toString("utf8")}`;
}

function header(input: RunnerStartInput, kind: string): string {
  return [
    `[contextkm-agent-bridge] runner=${kind}`,
    `[contextkm-agent-bridge] task=${input.task.id}`,
    `[contextkm-agent-bridge] source=${input.sourceRoot}`,
    `[contextkm-agent-bridge] worktree=${input.worktreePath}`,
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
