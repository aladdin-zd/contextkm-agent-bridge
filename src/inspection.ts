import { opendir, readFile, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", ".cache", ".codexbridge"]);
const TEXT_EXTENSIONS = new Set([
  ".c",
  ".cc",
  ".cpp",
  ".cs",
  ".css",
  ".go",
  ".h",
  ".html",
  ".java",
  ".js",
  ".json",
  ".jsx",
  ".md",
  ".mjs",
  ".py",
  ".rs",
  ".sh",
  ".ts",
  ".tsx",
  ".txt",
  ".xml",
  ".yaml",
  ".yml",
]);

export async function readTextFile(path: string, offset = 0, limit = 400): Promise<string> {
  const content = await readFile(path, "utf8");
  const lines = content.split(/\r?\n/);
  return lines.slice(Math.max(0, offset), Math.max(0, offset) + Math.min(limit, 2000)).join("\n");
}

export async function listDirectory(path: string): Promise<Array<{ name: string; type: "file" | "directory" | "other"; size?: number }>> {
  const entries = await opendir(path);
  const result: Array<{ name: string; type: "file" | "directory" | "other"; size?: number }> = [];
  for await (const entry of entries) {
    const fullPath = join(path, entry.name);
    const details = await stat(fullPath).catch(() => undefined);
    result.push({
      name: entry.name,
      type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other",
      size: details?.size,
    });
  }
  return result.sort((a, b) => `${a.type}:${a.name}`.localeCompare(`${b.type}:${b.name}`));
}

export async function findFiles(
  root: string,
  pattern: string,
  maxResults = 200,
  options?: { exclude?: (path: string, rel: string) => boolean },
): Promise<string[]> {
  const matcher = globMatcher(pattern || "**/*");
  const results: string[] = [];
  await walk(root, async (path) => {
    const rel = toPosix(relative(root, path));
    if (options?.exclude?.(path, rel)) return true;
    if (matcher(rel)) results.push(rel);
    return results.length < maxResults;
  });
  return results;
}

export async function grepFiles(
  root: string,
  query: string,
  input?: {
    path?: string;
    include?: string;
    maxResults?: number;
    exclude?: (path: string, rel: string) => boolean;
    redact?: (text: string) => string;
  },
): Promise<string[]> {
  const maxResults = input?.maxResults ?? 100;
  const scope = input?.path ? join(root, input.path) : root;
  const include = input?.include ? globMatcher(input.include) : undefined;
  const needle = query.toLowerCase();
  const results: string[] = [];
  await walk(scope, async (path) => {
    const rel = toPosix(relative(root, path));
    if (input?.exclude?.(path, rel)) return true;
    if (include && !include(rel)) return true;
    if (!looksText(path)) return true;
    const content = await readFile(path, "utf8").catch(() => "");
    if (!content.toLowerCase().includes(needle)) return true;
    const lines = content.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      if (lines[index]?.toLowerCase().includes(needle)) {
        const line = input?.redact ? input.redact(lines[index] ?? "") : lines[index];
        results.push(`${rel}:${index + 1}: ${line}`);
        if (results.length >= maxResults) return false;
      }
    }
    return true;
  });
  return results;
}

async function walk(directory: string, visit: (path: string) => Promise<boolean>): Promise<boolean> {
  const entries = await opendir(directory).catch(() => undefined);
  if (!entries) return true;
  for await (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) {
        const keepGoing = await walk(path, visit);
        if (!keepGoing) return false;
      }
      continue;
    }
    if (entry.isFile()) {
      const keepGoing = await visit(path);
      if (!keepGoing) return false;
    }
  }
  return true;
}

function globMatcher(pattern: string): (value: string) => boolean {
  const escaped = toPosix(pattern)
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replaceAll("**", "\u0000")
    .replaceAll("*", "[^/]*")
    .replaceAll("\u0000", ".*")
    .replaceAll("?", ".");
  const regex = new RegExp(`^${escaped}$`, "i");
  return (value) => regex.test(toPosix(value));
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function looksText(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot === -1) return true;
  return TEXT_EXTENSIONS.has(path.slice(dot).toLowerCase());
}
