import assert from "node:assert/strict";
import { test } from "node:test";
import { writeOrCreateFile, type PublicToolName } from "./public_tools.js";

const NO_EDIT = "Folder is not exposed for edit access: C:\\notes";
const input = { workspaceId: "ws", path: "audit.md", content: "x", createDirs: true };

function fakePc(answers: Partial<Record<PublicToolName, unknown>>) {
  const calls: Array<[PublicToolName, Record<string, unknown>]> = [];
  return {
    calls,
    async execute(tool: PublicToolName, args: Record<string, unknown>) {
      calls.push([tool, args]);
      const answer = answers[tool];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

test("write_file is used as is where edit is granted", async () => {
  const pc = fakePc({ write_file: { bytes: 1 } });
  assert.deepEqual(await writeOrCreateFile(pc, input), { bytes: 1 });
  assert.deepEqual(pc.calls.map(([tool]) => tool), ["write_file"]);
});

test("write_file makes a new file where only create is granted", async () => {
  const pc = fakePc({ write_file: new Error(NO_EDIT), create_file: { created: true } });
  assert.deepEqual(await writeOrCreateFile(pc, input), { created: true });
  assert.deepEqual(pc.calls[1], ["create_file", { workspaceId: "ws", path: "audit.md", content: "x" }]);
});

test("a refused create says why", async () => {
  const pc = fakePc({ write_file: new Error(NO_EDIT), create_file: new Error("File already exists: audit.md") });
  await assert.rejects(writeOrCreateFile(pc, input), /no edit permission.*File already exists: audit\.md/);
});

test("other write errors and changes to a known file are never retried as create", async () => {
  const secret = fakePc({ write_file: new Error("Access denied by secret path policy: .env") });
  await assert.rejects(writeOrCreateFile(secret, input), /secret path policy/);
  const change = fakePc({ write_file: new Error(NO_EDIT) });
  await assert.rejects(writeOrCreateFile(change, { ...input, expectedSha256: "abc" }), /edit access/);
  assert.equal(secret.calls.length + change.calls.length, 2);
});
