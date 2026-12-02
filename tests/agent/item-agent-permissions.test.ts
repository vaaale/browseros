// An item agent's permissions are the user's (068 US1, FR-001 – FR-003, C-1 –
// C-5; design ADR-1 – ADR-5, ADR-8; tasks T011 – T019a).
//
//   npm run test:unit -- tests/agent/item-agent-permissions.test.ts
//
// Before 068, Settings → Agents saved a permission by rewriting the agent's
// whole AGENT.md (`setAgentCapabilities` → `writeAgent`). An item's agent is a
// COPY BOS made at install, with a content hash as its provenance, and an
// update replaces it only while that hash still matches — so the MCP server the
// role-play item NEEDS its Character Designer to be allowed (062 C-5) made the
// copy "the user's edit", and every later update a choice that lost something:
// keep yours and lose the item's new prompt, or replace and lose the server.
//
// The path the product uses, end to end: an item installed by the real install
// (`installOwnItem` → `installItem`), an MCP server added through
// `POST /api/mcp`, the permission given through `PATCH /api/assistant/agent`
// exactly as Settings gives it, and what the agent may reach asked of every
// reader — `getAgent`, the run's gate, the MCP gateway and the item's own
// plugin through `sdk.mcp` — never of the overlay functions alone.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, registerClone, resetItemPlugins, writeMarketplace } from "../apps/_item-fixture";
import { installMarketplaceItem } from "../../src/lib/marketplace/client";
import { POST as marketplaceOp } from "../../src/app/api/marketplace/route";
import { uninstallItem } from "../../src/system/items/uninstall";
import { installItemLink } from "../../src/system/marketplace/install/symlinkManager";
import { createSubAgent, getAgent, listAllAgents, listSubAgents } from "../../src/lib/agent/subagents/store";
import { parseFrontmatter, asList } from "../../src/lib/agent/subagents/markdown";
import { gateFor } from "../../src/lib/assistant/gate";
import { allowedServers } from "../../src/lib/mcp/gateway";
import { mcpTools } from "../../src/lib/assistant/tools/server/mcp";
import { composeInstructionBlocks } from "../../src/lib/agent/instructions";
import { ephemeralComposeSystem } from "../../src/lib/assistant/delegation-gate";
import type { ToolContext } from "../../src/lib/assistant/tools";
import { POST as pluginRoute } from "../../src/app/api/plugin/[pluginId]/[...path]/route";
import { GET as getAgents, PATCH as patchAgent } from "../../src/app/api/assistant/agent/route";
import { PATCH as patchSubAgent } from "../../src/app/api/subagents/[id]/route";
import { POST as addMcp } from "../../src/app/api/mcp/route";
import { listPendingBundledAssetConflicts, resolvePendingBundledAssetConflict } from "../../src/system/marketplace/install/bundledAssets";

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;
test.beforeEach(async () => {
  env = useTestDataDir("item-agent-permissions");
  for (const name of ["srv", "other"]) {
    const res = await addMcp(
      new NextRequest("http://bos.test/api/mcp", { method: "POST", body: JSON.stringify({ name, transport: "http", endpoint: `http://127.0.0.1:9/${name}` }) }),
    );
    expect(res.status).toBe(200);
  }
});
test.afterEach(async () => {
  await resetItemPlugins();
  await env.cleanup();
});

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;

/** The item's plugin: POST /servers → sdk.mcp.servers({ as }), names only. */
const ANSWERS_SERVERS = `
  sdk.registerRoute(id, "POST", "/servers", async (req) => {
    const { as } = await req.json();
    try {
      return Response.json({ servers: (await sdk.mcp.servers({ as })).map((s) => s.name) });
    } catch (err) {
      return Response.json({ error: { name: err.name, message: err.message } });
    }
  });
  return { activate: async () => {} };`;

const designerMd = (prompt = "You design characters.") =>
  `---\nname: Designer\ndescription: refines a character's look\nvisibility: item\n---\n${prompt}\n`;

/** An own item `studio-…` (in marketplace `own`, 071) with agent `designer` (no tools, no MCP list)
 *  and a plugin that answers `sdk.mcp.servers({ as })`. */
async function installStudio(prompt?: string, id = uid("studio")): Promise<string> {
  await installOwnItem({ id, name: "Studio", plugin: ANSWERS_SERVERS, pluginUses: ["mcp"], files: { "agents/designer/AGENT.md": designerMd(prompt) } });
  return id;
}

const itemAgentMd = (id: string) => readFileSync(join(env.dir, "user-marketplaces", "own", "items", id, "agents", "designer", "AGENT.md"), "utf8");
const copyMd = () => readFileSync(join(env.dir, "agents", "designer", "AGENT.md"), "utf8");
const overlayFile = (agentId = "designer") => join(env.dir, "agents", agentId, ".permissions.json");
const overlay = (agentId = "designer") => JSON.parse(readFileSync(overlayFile(agentId), "utf8"));

async function patch(body: Record<string, unknown>): Promise<Response> {
  return patchAgent(new NextRequest("http://bos.test/api/assistant/agent", { method: "PATCH", body: JSON.stringify(body) }));
}

async function itemServers(id: string, as = "designer"): Promise<{ servers?: string[]; error?: { name: string; message: string } }> {
  const res = await pluginRoute(
    new NextRequest(`http://bos.test/api/plugin/${id}/servers`, { method: "POST", body: JSON.stringify({ as }), headers: { "content-type": "application/json" } }),
    { params: Promise.resolve({ pluginId: id, path: ["servers"] }) },
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { servers?: string[]; error?: { name: string; message: string } };
}

type Listed = { id: string; mcp: string[]; tools: string[]; itemDefaults?: Record<string, string[]>; edited?: boolean; permissionsError?: string };
async function listedViaRoute(agentId = "designer"): Promise<Listed | undefined> {
  const res = await getAgents(new NextRequest("http://bos.test/api/assistant/agent?list=all"));
  expect(res.status).toBe(200);
  return ((await res.json()) as { agents: Listed[] }).agents.find((a) => a.id === agentId);
}

// ── Part 1 — the product path: one composition, one writer (T011, T012) ────

test("allowing an item agent a server goes to its overlay: AGENT.md stays the item's, and every reader sees the server", async () => {
  const id = await installStudio();
  expect(await itemServers(id), "the precondition: C-5 — no list, no server").toEqual({ servers: [] });

  const res = await patch({ agentId: "designer", mcp: ["srv"] });
  expect(res.status).toBe(200);

  expect(copyMd(), "the copy's definition is the item's, byte for byte").toBe(itemAgentMd(id));
  expect(overlay()).toEqual({ mcp: { add: ["srv"], remove: [] } });
  expect((await listAllAgents()).find((a) => a.id === "designer")?.edited, "a permission is not an edit").toBe(false);
  const listed = await listedViaRoute();
  expect(listed?.mcp).toEqual(["srv"]);
  expect(listed?.itemDefaults?.mcp).toEqual([]);
  expect(listed?.edited).toBeUndefined();

  // Every reader — through the one composition.
  expect((await getAgent("designer"))?.mcp).toEqual(["srv"]);
  expect((await allowedServers({ agentId: "designer", caller: "test" })).map((s) => s.name)).toEqual(["srv"]);
  expect(await itemServers(id)).toEqual({ servers: ["srv"] });

  const tools = await patch({ agentId: "designer", tools: ["web_search"] });
  expect(tools.status).toBe(200);
  expect([...(await gateFor("designer")).allow]).toEqual(["web_search"]);
  expect(overlay()).toEqual({ mcp: { add: ["srv"], remove: [] }, tools: { add: ["web_search"], remove: [] } });
  expect(copyMd()).toBe(itemAgentMd(id));
});

test("C-1: a user's own agent given the same PATCH keeps it in its AGENT.md — no overlay", async () => {
  const own = await createSubAgent({ name: "Mine", description: "mine", systemPrompt: "Mine.", tools: [] });
  const res = await patch({ agentId: own.id, mcp: ["srv"] });
  expect(res.status).toBe(200);
  expect(asList(parseFrontmatter(readFileSync(join(env.dir, "agents", own.id, "AGENT.md"), "utf8")).meta.mcp)).toEqual(["srv"]);
  expect(existsSync(overlayFile(own.id))).toBe(false);
  expect((await getAgent(own.id))?.mcp).toEqual(["srv"]);
});

test("content goes to the definition, never the effective lists: a prompt, a name and the default-prompt toggle keep AGENT.md's own MCP list and the overlay", async () => {
  await installStudio();
  expect((await patch({ agentId: "designer", mcp: ["srv"] })).status).toBe(200);
  const definitionMcp = () => asList(parseFrontmatter(copyMd()).meta.mcp) ?? [];

  expect((await patch({ agentId: "designer", body: "You design characters, carefully." })).status).toBe(200);
  expect(parseFrontmatter(copyMd()).body).toBe("You design characters, carefully.");
  expect(definitionMcp(), "the prompt save baked the overlay into the definition").toEqual([]);

  const named = await patchSubAgent(new NextRequest("http://bos.test/api/subagents/designer", { method: "PATCH", body: JSON.stringify({ name: "Ada" }) }), {
    params: Promise.resolve({ id: "designer" }),
  });
  expect(named.status).toBe(200);
  expect(parseFrontmatter(copyMd()).meta.name).toBe("Ada");
  expect(definitionMcp()).toEqual([]);

  expect((await patch({ agentId: "designer", useDefaultPrompt: false })).status).toBe(200);
  expect(parseFrontmatter(copyMd()).meta.useDefaultPrompt).toBe("false");
  expect(definitionMcp()).toEqual([]);

  expect(overlay()).toEqual({ mcp: { add: ["srv"], remove: [] } });
  expect((await getAgent("designer"))?.mcp).toEqual(["srv"]);

  // Back at the item's defaults: no overlay left.
  expect((await patch({ agentId: "designer", mcp: [] })).status).toBe(200);
  expect(existsSync(overlayFile())).toBe(false);
  expect((await getAgent("designer"))?.mcp ?? []).toEqual([]);
});

// ── C-5 — an item agent's own runs read "no MCP list" as no server (T013a) ──
// 062 C-5 named the exposure — role-play's chat agent ships the MCP tools with
// no list, so every role-play chat could reach every MCP server the user has.
// 062 closed it for the item's code (`sdk.mcp`), 068 for the agent's own runs,
// and 072 made it the one rule for every agent.

const mcpTool = async (name: string, agentId: string, input: Record<string, unknown> = {}) => {
  const tool = mcpTools()[name];
  const out = await tool.execute!(input, { agentId, runId: `run-${agentId}`, onEvent: () => undefined } as unknown as ToolContext);
  return typeof out === "string" ? out : out.text;
};
const blockNames = (block: string) => ["srv", "other"].filter((n) => block.includes(`- ${n}:`));

test("C-5: an item agent with no MCP list reaches no server through the gateway, its tools or its prompt; allowed one, it reaches that one", async () => {
  await installStudio();

  expect(await allowedServers({ agentId: "designer", caller: "test" })).toEqual([]);
  expect(JSON.parse(await mcpTool("mcp_server_list", "designer"))).toEqual([]);
  const call = await mcpTool("mcp_tool_call", "designer", { server: "srv", tool: "echo", args: "{}" });
  expect(call).toContain('MCP server "srv" is not allowed for agent Designer ("designer") — allow it in Settings → Agents → Designer → MCP');
  expect(blockNames((await composeInstructionBlocks("designer")).mcp)).toEqual([]);

  expect((await patch({ agentId: "designer", mcp: ["srv"] })).status).toBe(200);

  expect((await allowedServers({ agentId: "designer", caller: "test" })).map((s) => s.name)).toEqual(["srv"]);
  expect((JSON.parse(await mcpTool("mcp_server_list", "designer")) as { name: string }[]).map((s) => s.name)).toEqual(["srv"]);
  expect(await mcpTool("mcp_tool_call", "designer", { server: "other", tool: "echo", args: "{}" })).toContain('MCP server "other" is not allowed');
  expect(blockNames((await composeInstructionBlocks("designer")).mcp)).toEqual(["srv"]);
});

test("C-5: an ephemeral delegation from an item agent inherits its reading — its prompt names no server either", async () => {
  await installStudio();
  // What delegate-common hands an ephemeral delegation: the parent's lists.
  const parent = await getAgent("designer");
  const system = await ephemeralComposeSystem("You help.", { skills: parent?.skills, mcp: parent?.mcp })();
  expect(blockNames(system)).toEqual([]);
});

test("072: one of BOS's own agents with no MCP list reaches no server either — one rule for every agent", async () => {
  // Before 072 this agent reached every server while the item's identical
  // file reached none (011 vs 062 C-5).
  const own = await createSubAgent({ name: "Mine", description: "mine", systemPrompt: "Mine.", tools: [] });
  expect(await allowedServers({ agentId: own.id, caller: "test" })).toEqual([]);
  expect(blockNames((await composeInstructionBlocks(own.id)).mcp)).toEqual([]);
});

// ── A damaged overlay fails closed, and says why (T014, ADR-3) ─────────────

test("a damaged overlay: the agent's readers fail naming the file; Settings lists it with the cause; every other agent is unaffected", async () => {
  const id = await installStudio();
  const own = await createSubAgent({ name: "Mine", description: "mine", systemPrompt: "Mine.", tools: [] });
  writeFileSync(overlayFile(), "{");

  await expect(getAgent("designer")).rejects.toThrow(overlayFile());
  const viaPlugin = await itemServers(id);
  expect(viaPlugin.error?.name).toBe("AgentPermissionsDamagedError");
  expect(viaPlugin.error?.message).toContain(overlayFile());

  const listed = (await listAllAgents()).find((a) => a.id === "designer");
  expect(listed?.permissionsError).toContain(overlayFile());
  expect(listed?.mcp ?? []).toEqual([]);
  expect(listed?.itemDefaults?.mcp).toEqual([]);
  expect((await listedViaRoute())?.permissionsError).toContain(overlayFile());

  expect((await listSubAgents()).some((a) => a.id === own.id)).toBe(true);
  expect((await getAgent(own.id))?.id).toBe(own.id);

  const res = await patch({ agentId: "designer", mcp: ["srv"] });
  expect(res.status).toBe(500);
  expect(((await res.json()) as { error: string }).error).toContain(overlayFile());
  expect(readFileSync(overlayFile(), "utf8"), "a write over a damaged overlay replaced it").toBe("{");
});

// ── Part 2 — an update keeps it; only content is a conflict (T016, US1 AS-1, AS-2) ──

test("the spec's Independent Test: allow a server, update the item with a new prompt — the new prompt AND the server, no conflict", async () => {
  const id = await installStudio("You design characters.");
  expect((await patch({ agentId: "designer", mcp: ["srv"] })).status).toBe(200);

  await installStudio("You design characters — v2.", id);

  const agent = await getAgent("designer");
  expect(agent?.systemPrompt).toBe("You design characters — v2.");
  expect(agent?.mcp).toEqual(["srv"]);
  expect(await listPendingBundledAssetConflicts()).toEqual([]);
  expect(await itemServers(id)).toEqual({ servers: ["srv"] });
});

test("AS-2: a prompt edit, then an update — one diverged conflict; replace takes the item's prompt and keeps the server", async () => {
  const id = await installStudio("v1");
  expect((await patch({ agentId: "designer", mcp: ["srv"] })).status).toBe(200);
  expect((await patch({ agentId: "designer", body: "My own prompt." })).status).toBe(200);

  await installStudio("v2", id);

  const pending = await listPendingBundledAssetConflicts();
  expect(pending.map((c) => [c.id, c.reason])).toEqual([["designer", "diverged"]]);
  expect((await getAgent("designer"))?.systemPrompt).toBe("My own prompt.");

  await resolvePendingBundledAssetConflict("agent", "designer", "replace");
  const agent = await getAgent("designer");
  expect(agent?.systemPrompt).toBe("v2");
  expect(agent?.mcp).toEqual(["srv"]);
});

test("AS-2: keep the user's prompt — and the server", async () => {
  const id = await installStudio("v1");
  expect((await patch({ agentId: "designer", mcp: ["srv"] })).status).toBe(200);
  expect((await patch({ agentId: "designer", body: "My own prompt." })).status).toBe(200);
  await installStudio("v2", id);

  await resolvePendingBundledAssetConflict("agent", "designer", "keep");

  const agent = await getAgent("designer");
  expect(agent?.systemPrompt).toBe("My own prompt.");
  expect(agent?.mcp).toEqual(["srv"]);
  expect(await listPendingBundledAssetConflicts()).toEqual([]);
});

// ── Part 3 — a marketplace sync updates an item's agents (T018, A-1) ─────────
// A marketplace item is updated by `syncMarketplace`, which fast-forwards the
// clone, reloads plugins and restarts services — and, before 068, never seeded
// the item's agents: the new AGENT.md reached data/agents at the next restart.
// A real git marketplace (the sync-consent.test.ts pattern).

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@bos.test", ...args], { cwd, encoding: "utf8" }).trim();

async function installedFromAGitMarketplace(): Promise<{ upstream: string; sync: () => Promise<Response> }> {
  const upstream = writeMarketplace(join(env.dir, "upstream"), "acme", [
    {
      id: "studio",
      files: { "app/index.html": "<!doctype html><title>Studio</title>", "agents/designer/AGENT.md": designerMd("v1") },
      catalog: { app: { entrypoint: "items/studio/app", runtime: "iframe" } },
    },
  ]);
  git(env.dir, "clone", "-q", upstream, join(env.dir, "marketplace", "acme"));
  registerClone(env.dir, "acme");
  await installMarketplaceItem("acme", "studio");
  expect((await getAgent("designer"))?.systemPrompt).toBe("v1");
  const sync = () => marketplaceOp(new NextRequest("http://bos.test/api/marketplace", { method: "POST", body: JSON.stringify({ op: "sync", id: "acme" }) }));
  return { upstream, sync };
}

function commitUpstream(upstream: string, rel: string, content: string): void {
  writeFileSync(join(upstream, rel), content);
  git(upstream, "commit", "-q", "-am", `update ${rel}`);
}

test("a sync brings the item's new prompt at once, keeps the allowed server, and reports no conflict", async () => {
  const { upstream, sync } = await installedFromAGitMarketplace();
  expect((await patch({ agentId: "designer", mcp: ["srv"] })).status).toBe(200);
  commitUpstream(upstream, "items/studio/agents/designer/AGENT.md", designerMd("v2"));

  const res = await sync();
  expect(res.status).toBe(200);
  const answer = (await res.json()) as { assets?: unknown[] };

  const agent = await getAgent("designer");
  expect(agent?.systemPrompt).toBe("v2");
  expect(agent?.mcp).toEqual(["srv"]);
  expect(answer.assets).toEqual([]);
  expect(await listPendingBundledAssetConflicts()).toEqual([]);
});

test("a sync over a prompt the user edited reports the conflict in its answer and queues it", async () => {
  const { upstream, sync } = await installedFromAGitMarketplace();
  expect((await patch({ agentId: "designer", body: "My own prompt." })).status).toBe(200);
  commitUpstream(upstream, "items/studio/agents/designer/AGENT.md", designerMd("v2"));

  const answer = (await (await sync()).json()) as { assets?: { itemId: string; conflicts: { kind: string; id: string }[] }[] };

  expect(answer.assets?.map((a) => [a.itemId, a.conflicts.map((c) => `${c.kind}:${c.id}`)])).toEqual([["studio", ["agent:designer"]]]);
  expect((await listPendingBundledAssetConflicts()).map((c) => c.id)).toEqual(["designer"]);
  expect((await getAgent("designer"))?.systemPrompt).toBe("My own prompt.");
});

// ── Part 4 — uninstall, reinstall, a dropped agent (T019a; US1 AS-3, C-3, A-2) ──

const studioDir = (id: string) => join(env.dir, "user-marketplaces", "own", "items", id);
const copyDir = () => join(env.dir, "agents", "designer");

test("C-3: uninstall removes the copy with its overlay; a reinstall starts on the item's defaults", async () => {
  const id = await installStudio();
  expect((await patch({ agentId: "designer", mcp: ["srv"] })).status).toBe(200);

  const result = await uninstallItem(id);
  expect(result.keptAgents).toEqual([]);
  expect(existsSync(copyDir())).toBe(false);

  await installStudio(undefined, id);
  expect((await getAgent("designer"))?.mcp ?? []).toEqual([]);
  expect(existsSync(overlayFile())).toBe(false);
});

test("C-3: a copy whose prompt the user edited is kept by the uninstall (057) — but what they allowed goes with the item", async () => {
  const id = await installStudio();
  expect((await patch({ agentId: "designer", mcp: ["srv"] })).status).toBe(200);
  expect((await patch({ agentId: "designer", body: "My own prompt." })).status).toBe(200);

  const result = await uninstallItem(id);

  expect(result.keptAgents.map((a) => a.id)).toEqual(["designer"]);
  expect(parseFrontmatter(copyMd()).body).toBe("My own prompt.");
  expect(existsSync(overlayFile()), "the overlay outlived its item").toBe(false);
});

test("A-2: an update that no longer ships the agent removes its copy and overlay, and says so", async () => {
  const id = await installStudio();
  expect((await patch({ agentId: "designer", mcp: ["srv"] })).status).toBe(200);
  rmSync(join(studioDir(id), "agents"), { recursive: true });

  const result = await installItemLink(studioDir(id), id);

  expect(existsSync(copyDir()), "the dropped agent's copy stayed").toBe(false);
  expect(result.removed).toEqual([{ kind: "agent", id: "designer" }]);
  expect(result.kept).toEqual([]);
  expect(await getAgent("designer")).toBeUndefined();
});

test("A-2: a dropped agent the user edited is kept, its overlay removed, and reported kept", async () => {
  const id = await installStudio();
  expect((await patch({ agentId: "designer", mcp: ["srv"] })).status).toBe(200);
  expect((await patch({ agentId: "designer", body: "My own prompt." })).status).toBe(200);
  rmSync(join(studioDir(id), "agents", "designer"), { recursive: true });

  const result = await installItemLink(studioDir(id), id);

  expect(existsSync(copyDir())).toBe(true);
  expect(parseFrontmatter(copyMd()).body).toBe("My own prompt.");
  expect(existsSync(overlayFile())).toBe(false);
  expect(result.kept).toEqual([{ kind: "agent", id: "designer" }]);
  expect(result.removed).toEqual([]);
});
