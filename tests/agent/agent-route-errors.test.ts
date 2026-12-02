// PATCH /api/assistant/agent tells the caller's mistake from BOS's failure, and
// never drops a value it was given (068 A-5, FR-005; tasks T020).
//
//   npm run test:unit -- tests/agent/agent-route-errors.test.ts
//
// Before 068 every failure of the PATCH was a 400 — a disk error and a damaged
// permission overlay read as "your request was wrong" — and a permission value
// that was not a list was silently dropped:
//
//   if (body.tools || body.skills || body.mcp || …) {
//     … mcp: Array.isArray(body.mcp) ? body.mcp.map(String) : undefined, …
//
// so `{ mcp: "x" }` is truthy, maps to `undefined`, rewrites the agent
// unchanged, and answers `{ ok: true }` — Settings reports "Saved" for a change
// that never happened.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { chmodSync, mkdirSync, readFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { PATCH, POST } from "../../src/app/api/assistant/agent/route";
import { DELETE as deleteSubAgentRoute, PATCH as patchSubAgent } from "../../src/app/api/subagents/[id]/route";

let env: ReturnType<typeof useTestDataDir>;
let agentDir: string | undefined;
test.beforeEach(() => {
  env = useTestDataDir("agent-route-errors");
});
test.afterEach(async () => {
  if (agentDir) chmodSync(agentDir, 0o755);
  agentDir = undefined;
  await env.cleanup();
});

const patch = (body: string) => PATCH(new NextRequest("http://bos.test/api/assistant/agent", { method: "PATCH", body }));

test("a permission value that is not a list of strings is a 400 naming the field — and the agent is unchanged", async () => {
  const agent = await createSubAgent({ name: "Mine", description: "mine", systemPrompt: "Mine.", tools: ["file_read"] });
  const file = join(env.dir, "agents", agent.id, "AGENT.md");
  const before = readFileSync(file, "utf8");

  for (const bad of [{ mcp: "x" }, { tools: [1, 2] }, { skills: null }, { deferredTools: { a: 1 } }]) {
    const res = await patch(JSON.stringify({ agentId: agent.id, ...bad }));
    expect(res.status, JSON.stringify(bad)).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(Object.keys(bad)[0]);
  }
  expect(readFileSync(file, "utf8")).toBe(before);
});

test("a body that is not JSON is a 400 that says so", async () => {
  const res = await patch("{ not json");
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain("invalid JSON");
});

test("a write that fails is a 500 with its cause — not the caller's fault", async () => {
  const agent = await createSubAgent({ name: "Locked", description: "locked", systemPrompt: "Locked.", tools: [] });
  agentDir = join(env.dir, "agents", agent.id);
  chmodSync(agentDir, 0o555);

  const res = await patch(JSON.stringify({ agentId: agent.id, body: "A new prompt." }));

  expect(res.status).toBe(500);
  expect(((await res.json()) as { error: string }).error).toMatch(/EACCES|permission denied/i);
});

// The same defect beside it (fixed in the same change): POST /api/assistant/agent
// and PATCH /api/subagents/:id answered every failure 400 too.

test("POST: a body that is not JSON is a 400; a create that fails is a 500 with its cause", async () => {
  const bad = await POST(new NextRequest("http://bos.test/api/assistant/agent", { method: "POST", body: "{ nope" }));
  expect(bad.status).toBe(400);
  expect(((await bad.json()) as { error: string }).error).toContain("invalid JSON");

  agentDir = join(env.dir, "agents");
  mkdirSync(agentDir, { recursive: true });
  await createSubAgent({ name: "First", description: "first", systemPrompt: "First." }); // the store is seeded
  chmodSync(agentDir, 0o555);
  const res = await POST(new NextRequest("http://bos.test/api/assistant/agent", { method: "POST", body: JSON.stringify({ name: "Second", body: "Second." }) }));
  expect(res.status).toBe(500);
  expect(((await res.json()) as { error: string }).error).toMatch(/EACCES|permission denied/i);
});

test("PATCH /api/subagents/:id: not JSON is a 400; a rename that fails to save is a 500 with its cause", async () => {
  const agent = await createSubAgent({ name: "Named", description: "named", systemPrompt: "Named.", tools: [] });
  const ctx = { params: Promise.resolve({ id: agent.id }) };
  const bad = await patchSubAgent(new NextRequest(`http://bos.test/api/subagents/${agent.id}`, { method: "PATCH", body: "{ nope" }), ctx);
  expect(bad.status).toBe(400);
  expect(((await bad.json()) as { error: string }).error).toContain("invalid JSON");

  agentDir = join(env.dir, "agents", agent.id);
  chmodSync(agentDir, 0o555);
  const res = await patchSubAgent(new NextRequest(`http://bos.test/api/subagents/${agent.id}`, { method: "PATCH", body: JSON.stringify({ name: "Renamed" }) }), ctx);
  expect(res.status).toBe(500);
  expect(((await res.json()) as { error: string }).error).toMatch(/EACCES|permission denied/i);
});

test("DELETE /api/subagents/:id: a removal that fails is a 500 with its cause; the protected agent stays a 400", async () => {
  const agent = await createSubAgent({ name: "Doomed", description: "doomed", systemPrompt: "Doomed.", tools: [] });
  agentDir = join(env.dir, "agents");
  chmodSync(agentDir, 0o555);
  const res = await deleteSubAgentRoute(new NextRequest(`http://bos.test/api/subagents/${agent.id}`, { method: "DELETE" }), { params: Promise.resolve({ id: agent.id }) });
  expect(res.status).toBe(500);
  expect(((await res.json()) as { error: string }).error).toMatch(/EACCES|permission denied/i);
  chmodSync(agentDir, 0o755);

  const assistant = await deleteSubAgentRoute(new NextRequest("http://bos.test/api/subagents/assistant", { method: "DELETE" }), { params: Promise.resolve({ id: "assistant" }) });
  expect(assistant.status).toBe(400);
});
