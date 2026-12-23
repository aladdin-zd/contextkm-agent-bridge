import { homedir } from "node:os";
import { relative, resolve, sep } from "node:path";

export class AccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccessDeniedError";
  }
}

export function expandHomePath(input: string): string {
  if (input === "~") return homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return resolve(homedir(), input.slice(2));
  }
  return input;
}

export function normalizePath(input: string): string {
  return resolve(expandHomePath(input));
}

export function isPathInsideRoot(path: string, root: string): boolean {
  const resolvedPath = normalizePath(path);
  const resolvedRoot = normalizePath(root);
  const relationship = relative(resolvedRoot, resolvedPath);
  return (
    relationship === "" ||
    (!relationship.startsWith("..") &&
      relationship !== ".." &&
      !relationship.includes(`..${sep}`))
  );
}

export function assertAllowedPath(path: string, allowedRoots: string[]): string {
  const resolvedPath = normalizePath(path);
  if (allowedRoots.some((root) => isPathInsideRoot(resolvedPath, root))) {
    return resolvedPath;
  }
  throw new AccessDeniedError(`Path is outside allowed roots: ${path}`);
}

export function resolveAllowedPath(inputPath: string, cwd: string, allowedRoots: string[]): string {
  return assertAllowedPath(resolve(cwd, expandHomePath(inputPath)), allowedRoots);
}

export function safePathSegment(value: string): string {
  const safe = value
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return safe || "workspace";
}
