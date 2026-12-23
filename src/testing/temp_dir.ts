import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Windows may give the temp folder as a short 8.3 path (C:\Users\RUNNER~1\...), while Git
// answers with the long one. Resolve it, so path checks compare like with like.
export async function tempDir(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}
