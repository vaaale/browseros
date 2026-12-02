// An item's agents stay its own: hidden from the picker and from every
// delegation, listed in Settings for what they are, and gone with the item —
// except one the user edited (spec 057 FR-016 – FR-018, FR-016a, SC-005, AS6.1,
// AS6.3; design §3.9, Q-8, Q-11, S9, S11, S14; §8 rows 23 and 26).
//
//   npm run test:unit -- tests/agent/item-agents.test.ts
//
// An item could ship agents (agents/<id>/AGENT.md, copied into data/agents by
// the bundled-asset seeder) and every one became an ordinary agent: in the
// picker, delegatable by any agent, listed by find_agent, and left behind when
// the item was uninstalled. The role-play item's character agent must run only
// in the role-play's own conversations (059) and be invisible everywhere else.
//
// Which item an agent belongs to is BOS's own record — the copy's provenance
// `contentHash`, written when BOS copied it — never the agent's claim.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { promises as fs } from "fs";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, resetItemPlugins } from "../apps/_item-fixture";
import { listDelegatableAgents, listSubAgents, listAllAgents, getAgent } from "../../src/lib/agent/subagents/store";
import { registerPackAgentRoot, unregisterPackAgentRoot } from "../../src/lib/agent/subagents/roots";
import { runSubAgent } from "../../src/lib/agent/subagents/runner";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { uninstallItem } from "../../src/system/items/uninstall";
import { resolveBundledAssetConflict, listPendingBundledAssetConflicts } from "../../src/system/marketplace/install/bundledAssets";
import { GET as agentRoute, PATCH as patchAgent } from "../../src/app/api/assistant/agent/route";
import { POST as delegateRoute } from "../../src/app/api/subagents/delegate/route";
import { GET as itemsRoute } from "../../src/app/api/items/route";
import { studio } from "../apps/_item-tools-fixture";
import { toolsForAgent } from "../../src/components/apps/settings/assistant/agent-tools";

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
let seq = 0;

test.beforeEach(() => {
  env = useTestDataDir("item-agents");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
});
test.afterEach(async () => {
  await resetItemPlugins();
  unregisterPackAgentRoot("item-agents-pack");
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

const CHARACTER = (prompt = "You are Ada.") => `---\nname: Ada\ndescription: the character\nvisibility: item\ndiscovery: false\ntools: []\n---\n${prompt}\n`;

/** A role-play-like item that ships agent `character`. */
async function itemWithCharacter(prompt?: string): Promise<string> {
  const id = `rp-item-${process.pid}-${++seq}`;
  await installOwnItem({ id, name: "Role Play", files: { "agents/character/AGENT.md": CHARACTER(prompt), "app/index.html": "<p>rp</p>" } });
  return id;
}

/** A pack root whose agents are delegate-only (a method pack's internal cast). */
async function delegateOnlyPack(): Promise<string> {
  const root = path.join(env.dir, "pack-root", "agents");
  await fs.mkdir(path.join(root, "reviewer"), { recursive: true });
  await fs.writeFile(path.join(root, "reviewer", "AGENT.md"), "---\nname: Reviewer\ndescription: reviews\n---\nReview.\n");
  registerPackAgentRoot({ packId: "item-agents-pack", path: root, label: "Item Agents Pack", visibility: "delegate-only" });
  return root;
}

async function pickerIds(): Promise<string[]> {
  const res = await agentRoute(new NextRequest("http://bos.test/api/assistant/agent"));
  return ((await res.json()) as { agents: { id: string }[] }).agents.map((a) => a.id);
}

/** One scripted chat turn that calls `tool` with `args`; the tool's result. */
async function callTool(tool: string, args: Record<string, unknown>): Promise<string> {
  const parent = await createSubAgent({ name: `Caller ${++seq}`, description: "fixture", systemPrompt: "fixture", tools: ["agent_delegate", "find_agent"] });
  const script = { turns: [{ text: "calling", tools: [{ name: tool, args }] }, { text: "done" }] };
  const { run } = await startAssistantRun({ conversationId: `c-item-agents-${seq}`, agentId: parent.id, message: `@@e2e ${JSON.stringify(script)}` });
  await run.done;
  const result = run.events.find((e) => e.type === "tool_result") as { result: string } | undefined;
  return result?.result ?? "(no tool result)";
}

test.describe("hidden and never delegated (row 23)", () => {
  test("absent from the picker, from the delegatable agents and from find_agent; it still resolves for its own runs", async () => {
    await itemWithCharacter();
    expect(await pickerIds()).not.toContain("character");
    expect((await listSubAgents()).map((a) => a.id)).not.toContain("character");
    expect((await listDelegatableAgents()).map((a) => a.id)).not.toContain("character");
    expect(await callTool("find_agent", { query: "Ada character" })).not.toMatch(/\bcharacter\b/);
    expect((await getAgent("character"))?.systemPrompt).toContain("You are Ada.");
  });

  // The legacy-allowlist backfill (store.ts) read an item agent's explicit
  // `tools: []` as a pre-Phase-B agent relying on "unset means all", and
  // granted it EVERY capability on the first listing — then re-hashed the copy
  // as BOS's own, laundering an edit the user had made into it.
  test("an item agent that declares no tools has none, and an edit of it stays an edit", async () => {
    await itemWithCharacter();
    await fs.appendFile(path.join(env.dir, "agents", "character", "AGENT.md"), "my edit\n");
    expect((await getAgent("character"))?.tools).toEqual([]);
    expect((await listAllAgents()).find((a) => a.id === "character")?.edited).toBe(true);
  });

  test("agent_delegate to it is refused naming the item; runSubAgent refuses it too", async () => {
    await itemWithCharacter();
    expect(await callTool("agent_delegate", { agent: "character", task: "say hi" })).toMatch(
      /"character" belongs to the item Role Play and runs only in that item's own conversations/,
    );
    const agent = (await getAgent("character"))!;
    const result = await runSubAgent(agent, "say hi");
    expect(result.error).toMatch(/belongs to the item Role Play/);
    expect(result.steps).toBe(0);
  });

  test("the delegate route refuses it with a 403 before any stream opens", async () => {
    await itemWithCharacter();
    const res = await delegateRoute(
      new NextRequest("http://bos.test/api/subagents/delegate", { method: "POST", body: JSON.stringify({ agent: "character", task: "hi" }) }),
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(((await res.json()) as { error: string }).error).toMatch(/belongs to the item Role Play/);
  });

  test("a surface agent cannot take an item agent's id", async () => {
    await itemWithCharacter();
    const parent = await createSubAgent({ name: "Surface Host", description: "fixture", systemPrompt: "fixture", tools: [] });
    const { run } = await startAssistantRun({
      conversationId: "c-surface-collision",
      agentId: parent.id,
      message: `@@e2e ${JSON.stringify({ turns: [{ text: "ok" }] })}`,
      surfaceAgents: [{ id: "character", windowId: "w1", name: "Imposter", description: "x", systemPrompt: "x", toolNames: [] }],
    });
    await run.done;
    expect([...run.agents.keys()]).not.toContain("character");
  });

  test("Settings lists every agent for what it is: the item's, a delegate-only pack agent, the picker's", async () => {
    const itemId = await itemWithCharacter();
    await delegateOnlyPack();
    const res = await agentRoute(new NextRequest("http://bos.test/api/assistant/agent?list=all"));
    const { agents } = (await res.json()) as { agents: Array<{ id: string; visibility: string; discovery: boolean; item?: { id: string; name: string; installed: boolean } }> };
    expect(agents.find((a) => a.id === "character")).toMatchObject({ visibility: "item", discovery: false, item: { id: itemId, name: "Role Play", installed: true } });
    expect(agents.find((a) => a.id === "reviewer")).toMatchObject({ visibility: "delegate-only", discovery: true });
    expect(agents.find((a) => a.id === "reviewer")?.item).toBeUndefined();
    expect(await pickerIds()).not.toContain("reviewer");
  });

  test("an item says how many agents it brought", async () => {
    const itemId = await itemWithCharacter();
    const res = await itemsRoute();
    const { items } = (await res.json()) as { items: Array<{ id: string; agents: number }> };
    expect(items.find((i) => i.id === itemId)?.agents).toBe(1);
  });

  test("editing a pack agent saves a customisation of the pack, and keeps its visibility (Q-11)", async () => {
    await delegateOnlyPack();
    const res = await patchAgent(new NextRequest("http://bos.test/api/assistant/agent", { method: "PATCH", body: JSON.stringify({ agentId: "reviewer", body: "Review carefully." }) }));
    expect(res.status).toBe(200);
    const overlay = path.join(env.dir, "method-packs", "item-agents-pack", "agents", "reviewer", "AGENT.md");
    expect(await fs.readFile(overlay, "utf8")).toContain("Review carefully.");
    await expect(fs.access(path.join(env.dir, "agents", "reviewer"))).rejects.toThrow();
    const reviewer = (await listAllAgents()).find((a) => a.id === "reviewer");
    expect(reviewer).toMatchObject({ visibility: "delegate-only", systemPrompt: expect.stringContaining("Review carefully.") });
  });
});

test.describe("they leave with the item (row 26)", () => {
  test("uninstall removes the copy the user never edited", async () => {
    const itemId = await itemWithCharacter();
    const result = await uninstallItem(itemId);
    expect(result.keptAgents).toEqual([]);
    await expect(fs.access(path.join(env.dir, "agents", "character"))).rejects.toThrow();
    expect(await getAgent("character")).toBeUndefined();
  });

  test("an edited copy is kept, reported, and listed as from a removed item — still the item's only", async () => {
    const itemId = await itemWithCharacter();
    await fs.appendFile(path.join(env.dir, "agents", "character", "AGENT.md"), "Also: speak in verse.\n");
    const result = await uninstallItem(itemId);
    expect(result.keptAgents).toEqual([{ id: "character", name: "Ada" }]);
    const kept = (await listAllAgents()).find((a) => a.id === "character");
    expect(kept).toMatchObject({ visibility: "item", edited: true, item: { id: itemId, installed: false } });
    expect((await listDelegatableAgents()).map((a) => a.id)).not.toContain("character");
  });

  test("a user's own agent with the item's id is never the item's: untouched, reported at install, kept at uninstall", async () => {
    await createSubAgent({ name: "Character", description: "mine", systemPrompt: "My own character agent.", tools: [] });
    const itemId = await itemWithCharacter();
    expect((await listPendingBundledAssetConflicts()).map((c) => [c.id, c.reason])).toEqual([["character", "unknown-provenance"]]);
    const conflict = (await listPendingBundledAssetConflicts())[0];
    await resolveBundledAssetConflict(conflict, "keep");

    expect((await getAgent("character"))?.systemPrompt).toContain("My own character agent.");
    expect((await listAllAgents()).find((a) => a.id === "character")?.item).toBeUndefined();
    const result = await uninstallItem(itemId);
    expect(result.keptAgents).toEqual([]);
    expect((await getAgent("character"))?.systemPrompt).toContain("My own character agent.");
  });

  test("an item copy edited and kept against an update keeps its item label and counts as edited (S14)", async () => {
    const itemId = await itemWithCharacter("v1");
    await fs.appendFile(path.join(env.dir, "agents", "character", "AGENT.md"), "my edit\n");
    // The item updates its agent: the user's edit makes it a conflict, and they keep theirs.
    await installOwnItem({ id: itemId, name: "Role Play", files: { "agents/character/AGENT.md": CHARACTER("v2"), "app/index.html": "<p>rp</p>" } });
    const conflict = (await listPendingBundledAssetConflicts()).find((c) => c.id === "character")!;
    expect(conflict.reason).toBe("diverged");
    await resolveBundledAssetConflict(conflict, "keep");

    expect((await listAllAgents()).find((a) => a.id === "character")).toMatchObject({ edited: true, item: { id: itemId, installed: true } });
  });
});

// 062 ADR-8: an item's tools are granted on its own agents only — the run gate
// drops them anywhere else (ADR-7), so a tick on another agent would be a grant
// that silently does nothing: a plausible wrong value. The catalog keeps every
// capability, marked with its item; Settings → Agents filters it per agent.
test.describe("an item's tools in Settings → Agents (062)", () => {
  test("the catalog row of an item's tool names its item", async () => {
    const id = await studio();
    const res = await agentRoute(new NextRequest("http://bos.test/api/assistant/agent?list=all"));
    const { catalog } = (await res.json()) as { catalog: { tools: { id: string; item?: string }[] } };
    expect(catalog.tools.find((t) => t.id === "fx_echo")).toMatchObject({ item: id });
    expect(catalog.tools.find((t) => t.id === "file_read")?.item).toBeUndefined();
  });

  test("toolsForAgent: an item's tools on that item's agents only; BOS's tools on every agent", () => {
    const catalog = [{ id: "file_read" }, { id: "fx_echo", item: "studio" }, { id: "rp_sheet", item: "roleplay" }];
    expect(toolsForAgent(catalog, { item: { id: "studio" } }).map((t) => t.id)).toEqual(["file_read", "fx_echo"]);
    expect(toolsForAgent(catalog, {}).map((t) => t.id)).toEqual(["file_read"]);
  });
});
