import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { AccessDeniedError, assertAllowedPath, isPathInsideRoot } from "./paths.js";
import { tempDir } from "./testing/temp_dir.js";

test("allowed path containment accepts descendants and rejects siblings", async () => {
  const root = await tempDir("codexbridge-root-");
  const child = join(root, "project", "file.ts");
  const sibling = `${root}-sibling`;

  assert.equal(isPathInsideRoot(child, root), true);
  assert.equal(isPathInsideRoot(sibling, root), false);
  assert.equal(assertAllowedPath(child, [root]), child);
  assert.throws(() => assertAllowedPath(sibling, [root]), AccessDeniedError);
});
