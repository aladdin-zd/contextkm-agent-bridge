import { basename, isAbsolute, relative, sep } from "node:path";

export const DEFAULT_SECRET_PATH_DENYLIST = [
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  ".ssh/**",
  ".aws/**",
  ".azure/**",
  ".kube/**",
  ".npmrc",
  ".pypirc",
  "auth.json",
  "*token*",
  "*secret*",
  "*credential*",
];

export function assertNonSecretPath(path: string, root: string, denylist: string[]): void {
  if (isSecretLikePath(path, root, denylist)) {
    throw new Error(`Access denied by secret path policy: ${formatPath(path, root)}`);
  }
}

export function isSecretLikePath(path: string, root: string, denylist: string[]): boolean {
  const rel = toPosix(isAbsolute(path) ? relative(root, path) : path);
  const base = basename(path);
  const segments = rel.split("/");
  if (segments.some((segment) => [".ssh", ".aws", ".azure", ".kube"].includes(segment.toLowerCase()))) {
    return true;
  }
  return denylist.some((pattern) => globMatcher(pattern)(rel) || globMatcher(pattern)(base));
}

export function redactSecrets(text: string): string {
  return text
    .replace(/sk-(?:proj|live|test)?-[A-Za-z0-9_-]{20,}/g, "[REDACTED_OPENAI_KEY]")
    .replace(/(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)\s*[:=]\s*["']?[^"'\s]{8,}/gi, (match) => {
      const split = match.match(/^([^:=]+[:=]\s*)/);
      return `${split?.[1] ?? ""}[REDACTED_SECRET]`;
    })
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, "Bearer [REDACTED_TOKEN]")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]");
}

export function sanitizeDiffPatch(patch: string, root: string, denylist: string[]): string {
  const lines = patch.split(/\r?\n/);
  const output: string[] = [];
  let inSecretFile = false;
  for (const line of lines) {
    const path = diffPathFromLine(line);
    if (path) {
      inSecretFile = isSecretLikePath(path, root, denylist);
      if (inSecretFile) {
        output.push("diff --git [REDACTED_SECRET_FILE]");
        output.push("[REDACTED_SECRET_FILE_PATCH]");
        continue;
      }
    }
    if (!inSecretFile) output.push(line);
  }
  return redactSecrets(output.join("\n"));
}

function diffPathFromLine(line: string): string | undefined {
  const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
  return match?.[2] ?? match?.[1];
}

function formatPath(path: string, root: string): string {
  const rel = relative(root, path);
  return rel && !rel.startsWith("..") ? toPosix(rel) : path;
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
