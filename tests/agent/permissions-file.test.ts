// The one reader and writer of an item agent's permission overlay,
// `data/agents/<id>/.permissions.json` (068 FR-001, FR-005; design ADR-2, tasks
// T009).
//
//   npm run test:unit -- tests/agent/permissions-file.test.ts
//
// The overlay is the user's: a damaged one read as "no overlay" would run the
// agent on the item's defaults AND let the next save write over what the user
// allowed (design heuristics: "A damaged state file is an error, never
// 'nothing saved'"). "The user changed nothing" is no file, so "no overlay"
// and "nothing changed" are one state. A newer BOS may add a field this one
// does not know; a write here must not drop it.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import {
  AgentPermissionsDamagedError,
  readAgentPermissions,
  removeAgentPermissions,
  updateAgentPermissions,
  writeAgentPermissions,
} from "../../src/lib/agent/subagents/permissions-file";

let env: ReturnType<typeof useTestDataDir>;
let dir: string;
test.beforeEach(() => {
  env = useTestDataDir("permissions-file");
  dir = join(env.dir, "agents", "designer");
  mkdirSync(dir, { recursive: true });
});
test.afterEach(async () => {
  await env.cleanup();
});

const file = () => join(dir, ".permissions.json");

test("a round trip: what is written is what is read", async () => {
  const overlay = { mcp: { add: ["srv"], remove: [] }, tools: { add: [], remove: ["file_write"] } };
  await writeAgentPermissions(dir, overlay);
  expect(await readAgentPermissions(dir)).toEqual(overlay);
});

test("no file is no overlay; {} writes no file, and removes an existing one", async () => {
  expect(await readAgentPermissions(dir)).toBeUndefined();
  await writeAgentPermissions(dir, {});
  expect(existsSync(file())).toBe(false);

  await writeAgentPermissions(dir, { mcp: { add: ["srv"], remove: [] } });
  expect(existsSync(file())).toBe(true);
  await writeAgentPermissions(dir, {});
  expect(existsSync(file())).toBe(false);

  await writeAgentPermissions(dir, { mcp: { add: ["srv"], remove: [] } });
  await removeAgentPermissions(dir);
  expect(existsSync(file())).toBe(false);
  await removeAgentPermissions(dir); // nothing there: no error
});

test("an unknown top-level key — a newer BOS's — is kept through a write", async () => {
  writeFileSync(file(), JSON.stringify({ future: { x: 1 }, mcp: { add: ["srv"], remove: [] } }));
  await writeAgentPermissions(dir, { tools: { add: ["web_search"], remove: [] } });
  const stored = JSON.parse(readFileSync(file(), "utf8"));
  expect(stored).toEqual({ future: { x: 1 }, tools: { add: ["web_search"], remove: [] } });
  expect(await readAgentPermissions(dir)).toEqual({ tools: { add: ["web_search"], remove: [] } });
});

for (const [what, raw, names] of [
  ["not JSON", "{", "not valid JSON"],
  ["an array", "[]", "not an object"],
  ["mcp.add a string", JSON.stringify({ mcp: { add: "x", remove: [] } }), "mcp.add"],
  ["tools a number", JSON.stringify({ tools: 3 }), "tools"],
] as const) {
  test(`damaged (${what}) → AgentPermissionsDamagedError naming the file and what is wrong — never "no overlay"`, async () => {
    writeFileSync(file(), raw);
    const err = (await readAgentPermissions(dir).catch((e: unknown) => e)) as AgentPermissionsDamagedError;
    expect(err).toBeInstanceOf(AgentPermissionsDamagedError);
    expect(err.name).toBe("AgentPermissionsDamagedError");
    expect(err.file).toBe(file());
    expect(err.message).toContain(file());
    expect(err.message).toContain(names);
    // A write over a damaged file is refused too: it would replace what the user had.
    await expect(updateAgentPermissions(dir, () => ({}))).rejects.toThrow(AgentPermissionsDamagedError);
    expect(readFileSync(file(), "utf8")).toBe(raw);
  });
}

test("two concurrent updates of different fields to one agent both land", async () => {
  await Promise.all([
    updateAgentPermissions(dir, (current) => ({ ...current, mcp: { add: ["srv"], remove: [] } })),
    updateAgentPermissions(dir, (current) => ({ ...current, tools: { add: [], remove: ["file_write"] } })),
  ]);
  expect(await readAgentPermissions(dir)).toEqual({ mcp: { add: ["srv"], remove: [] }, tools: { add: [], remove: ["file_write"] } });
});
