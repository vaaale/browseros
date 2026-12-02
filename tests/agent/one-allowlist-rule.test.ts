// One allow-list rule (072 US1, US3, FR-001 – FR-004, FR-007 – FR-009).
//
//   npm run test:unit -- tests/agent/one-allowlist-rule.test.ts
//
// Before 072 an agent's five allow-lists read "empty" four different ways
// (`agent-permissions.ts`):
//
//     if (field === "tools" || field === "deferredTools") return "none";
//     if (field === "mcp") return o.itemAgent ? "none" : "all";
//     return "all";
//
// and `capabilities.ts` stated the oldest of them as "the invariant
// everywhere: an UNSET or EMPTY allowlist means 'all'". So a BOS agent with no
// `skills:` line had every library skill in its prompt — 36 of them BMAD's on
// the development box — and one with no `mcp:` line reached every MCP server,
// while an item's agent with the very same file reached none.
//
// The rule now: a list permits exactly what it names; absent and empty both
// permit nothing — for every field and every kind of agent. Asserted through
// the paths the product uses: the prompt composer, the MCP gateway, an
// ephemeral delegate's prompt, and the agent store's own listing.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { createSubAgent, getAgent, listSubAgents, setAgentCapabilities } from "../../src/lib/agent/subagents/store";
import { composeInstructionBlocks } from "../../src/lib/agent/instructions";
import { ephemeralComposeSystem } from "../../src/lib/assistant/delegation-gate";
import { allowedServers, callServerToolRaw } from "../../src/lib/mcp/gateway";
import { setInRunAgent, clearInRunAgent } from "../../src/lib/agent/subagents/in-run-agents";
import type { Agent } from "../../src/lib/agent/subagents/types";

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;

test.beforeEach(() => {
  env = useTestDataDir("one-allowlist-rule");
  writeFileSync(
    join(env.dir, "mcp-servers.json"),
    JSON.stringify([
      { name: "alpha", transport: "http", endpoint: "http://127.0.0.1:9/alpha" },
      { name: "beta", transport: "http", endpoint: "http://127.0.0.1:9/beta" },
    ]),
  );
  for (const id of ["skill-one", "skill-two"]) {
    mkdirSync(join(env.dir, "skills", id), { recursive: true });
    writeFileSync(join(env.dir, "skills", id, "SKILL.md"), `---\nname: ${id}\ndescription: fixture ${id}\n---\nDo ${id}.\n`);
  }
});
test.afterEach(async () => {
  await env.cleanup();
});

/** A BOS agent created as Settings creates one; `skills`/`mcp` set only when given. */
async function agent(lists: { skills?: string[]; mcp?: string[] } = {}): Promise<string> {
  const a = await createSubAgent({ name: `Rule ${process.pid}-${++seq}`, description: "fixture", systemPrompt: "fixture" });
  if (lists.skills !== undefined || lists.mcp !== undefined) await setAgentCapabilities(a.id, lists);
  return a.id;
}

test.describe("skills: absent, empty and named", () => {
  test("an agent with no skills: line has no skills index", async () => {
    const blocks = await composeInstructionBlocks(await agent());
    expect(blocks.skills).toBe("");
  });

  test("an agent with skills: [] has no skills index", async () => {
    const blocks = await composeInstructionBlocks(await agent({ skills: [] }));
    expect(blocks.skills).toBe("");
  });

  test("an agent with skills: [skill-one] is indexed that skill and no other", async () => {
    const blocks = await composeInstructionBlocks(await agent({ skills: ["skill-one"] }));
    expect(blocks.skills).toContain("skill-one");
    expect(blocks.skills).not.toContain("skill-two");
  });
});

test.describe("MCP: a BOS agent reads its list exactly as an item's agent does", () => {
  test("no mcp: line — no server, in the prompt and at the gateway", async () => {
    const id = await agent();
    expect((await composeInstructionBlocks(id)).mcp).toBe("");
    expect(await allowedServers({ agentId: id })).toEqual([]);
    const out = await callServerToolRaw("alpha", "echo", {}, { agentId: id, caller: "test" });
    expect(out.failure?.kind).toBe("not-allowed");
  });

  test("mcp: [] — no server", async () => {
    const id = await agent({ mcp: [] });
    expect(await allowedServers({ agentId: id })).toEqual([]);
  });

  test("mcp: [alpha] — alpha only", async () => {
    const id = await agent({ mcp: ["alpha"] });
    expect((await allowedServers({ agentId: id })).map((s) => s.name)).toEqual(["alpha"]);
    expect((await composeInstructionBlocks(id)).mcp).toContain("alpha");
    expect((await composeInstructionBlocks(id)).mcp).not.toContain("beta");
  });

  test("an ephemeral in-run agent with no list reaches no server", async () => {
    const runId = `run-${process.pid}-${++seq}`;
    const ephemeral: Agent = { id: `eph-${seq}`, name: "Ephemeral", description: "", type: "local", systemPrompt: "x", ephemeral: true } as Agent;
    setInRunAgent(runId, ephemeral);
    try {
      expect(await allowedServers({ agentId: ephemeral.id, runId })).toEqual([]);
    } finally {
      clearInRunAgent(runId);
    }
  });
});

test("an ephemeral delegate of a parent with no lists inherits no skills and no MCP servers", async () => {
  const prompt = await ephemeralComposeSystem("You help.", { skills: undefined, mcp: undefined })();
  expect(prompt).not.toContain("## Skills");
  expect(prompt).not.toContain("## MCP servers");
});

test.describe("no code writes 'everything' into an agent (FR-008, FR-009)", () => {
  test("a legacy agent with no tools: line still has no tools after the store lists agents", async () => {
    mkdirSync(join(env.dir, "agents", "legacy"), { recursive: true });
    writeFileSync(join(env.dir, "agents", "legacy", "AGENT.md"), "---\nname: Legacy\ndescription: pre-Phase-B\n---\nOld agent.\n");
    await listSubAgents();
    expect((await getAgent("legacy"))?.tools ?? []).toEqual([]);
  });

  test("a new agent created without tools gets the full tool list explicitly, and no skills or MCP", async () => {
    const id = await agent();
    const a = await getAgent(id);
    expect(a?.tools?.length ?? 0).toBeGreaterThan(0);
    expect(a?.skills ?? []).toEqual([]);
    expect(a?.mcp ?? []).toEqual([]);
  });
});
