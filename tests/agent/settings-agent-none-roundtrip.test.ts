// Settings → Agents can say "none" (072 US2, FR-005, SC-003).
//
//   npm run test:unit -- tests/agent/settings-agent-none-roundtrip.test.ts
//
// The reproduction, `SkillsGrid.tsx` before 072:
//
//     const isImplicitAll = allowed.length === 0;
//     …
//     const base = isImplicitAll ? all.map((s) => s.id) : allowed;
//     onChange(base.filter((x) => x !== id));
//
// Unchecking an agent's LAST skill saved `[]` — which read back as every
// skill, so the grid snapped to all checked and the prompt indexed all of
// them. "No skills" could not be expressed at all; `McpGrid.tsx` did the same
// for a BOS agent's MCP servers. Driven through the route Settings uses.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { composeInstructionBlocks } from "../../src/lib/agent/instructions";
import { allowedServers } from "../../src/lib/mcp/gateway";
import { GET as getAgents, PATCH as patchAgent } from "../../src/app/api/assistant/agent/route";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("settings-agent-none");
  writeFileSync(join(env.dir, "mcp-servers.json"), JSON.stringify([{ name: "alpha", transport: "http", endpoint: "http://127.0.0.1:9/alpha" }]));
  mkdirSync(join(env.dir, "skills", "only-skill"), { recursive: true });
  writeFileSync(join(env.dir, "skills", "only-skill", "SKILL.md"), "---\nname: only-skill\ndescription: the one\n---\nDo it.\n");
});
test.afterEach(async () => {
  await env.cleanup();
});

async function patch(body: Record<string, unknown>): Promise<void> {
  const res = await patchAgent(new NextRequest("http://bos.test/api/assistant/agent", { method: "PATCH", body: JSON.stringify(body) }));
  expect(res.status).toBe(200);
}

async function listed(id: string): Promise<{ skills: string[]; mcp: string[] }> {
  const res = await getAgents(new NextRequest("http://bos.test/api/assistant/agent?list=all"));
  expect(res.status).toBe(200);
  const agents = ((await res.json()) as { agents: { id: string; skills: string[]; mcp: string[] }[] }).agents;
  return agents.find((a) => a.id === id)!;
}

test("unchecking the last skill and the last MCP server reads back as none, everywhere", async () => {
  const { id } = await createSubAgent({ name: `None ${process.pid}`, description: "fixture", systemPrompt: "fixture" });
  await patch({ agentId: id, skills: ["only-skill"], mcp: ["alpha"] });
  expect((await composeInstructionBlocks(id)).skills).toContain("only-skill");

  await patch({ agentId: id, skills: [], mcp: [] });

  const back = await listed(id);
  expect(back.skills).toEqual([]);
  expect(back.mcp).toEqual([]);
  const blocks = await composeInstructionBlocks(id);
  expect(blocks.skills).toBe("");
  expect(blocks.mcp).toBe("");
  expect(await allowedServers({ agentId: id })).toEqual([]);
});
