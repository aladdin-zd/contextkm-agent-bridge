import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AppConfig } from "./config.js";

const execFileAsync = promisify(execFile);

export type DoctorCheck = {
  name: string;
  ok: boolean;
  detail: string;
};

export async function runDoctor(config: AppConfig): Promise<DoctorCheck[]> {
  return [
    await commandVersion("node", ["--version"], "Node"),
    await commandVersion("npm", ["--version"], "npm"),
    await commandVersion("git", ["--version"], "Git"),
    await commandVersion("powershell.exe", ["-NoProfile", "-Command", "& { ($PSVersionTable.PSVersion).ToString() }"], "PowerShell"),
    await optionalCommand("bash", ["--version"], "Bash"),
    config.runner === "codex"
      ? await commandVersion(config.codexCommand, ["--help"], "Codex command")
      : await optionalCommand(config.codexCommand, ["--help"], "Codex command"),
    {
      name: "Allowed roots",
      ok: config.allowedRoots.length > 0,
      detail: config.allowedRoots.join(", "),
    },
    {
      name: "Public base URL",
      ok: Boolean(config.publicBaseUrl),
      detail: config.publicBaseUrl,
    },
    {
      name: "Runner",
      ok: true,
      detail: config.runner,
    },
  ];
}

async function commandVersion(command: string, args: string[], name: string): Promise<DoctorCheck> {
  const candidates = commandCandidates(command);
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      const result =
        process.platform === "win32" && !candidate.toLowerCase().endsWith(".exe")
          ? await execFileAsync("cmd.exe", ["/d", "/s", "/c", [candidate, ...args].map(quoteCmdArg).join(" ")], {
              windowsHide: true,
              timeout: 5000,
            })
          : await execFileAsync(candidate, args, {
              windowsHide: true,
              timeout: 5000,
            });
      return { name, ok: true, detail: firstLine(result.stdout || result.stderr) };
    } catch (error) {
      lastError = error;
    }
  }
  return { name, ok: false, detail: errorDetail(lastError) };
}

async function optionalCommand(command: string, args: string[], name: string): Promise<DoctorCheck> {
  const result = await commandVersion(command, args, name);
  return result.ok ? result : { ...result, ok: true, detail: `optional unavailable: ${result.detail}` };
}

function commandCandidates(command: string): string[] {
  if (process.platform !== "win32" || /\.[a-z0-9]+$/i.test(command)) return [command];
  return [command, `${command}.cmd`, `${command}.exe`];
}

function quoteCmdArg(value: string): string {
  if (/^[A-Za-z0-9_./:=\\-]+$/.test(value)) return value;
  return `"${value.replaceAll('"', '\\"')}"`;
}

function firstLine(value: string): string {
  return value.split(/\r?\n/).find(Boolean)?.trim() ?? "";
}

function errorDetail(error: unknown): string {
  if (typeof error === "object" && error) {
    const maybe = error as { message?: unknown; stderr?: unknown; stdout?: unknown; code?: unknown };
    return String(maybe.stderr || maybe.stdout || maybe.message || maybe.code || error).trim();
  }
  return String(error);
}
