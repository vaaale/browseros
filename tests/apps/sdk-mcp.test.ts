// `sdk.mcp` — an item calls MCP tools as one of its OWN agents, through BOS's
// one call policy (062 US1, FR-001, FR-003, FR-012, C-1, C-5; design ADR-4,
// ADR-4a).
//
//   npm run test:unit -- tests/apps/sdk-mcp.test.ts
//
// Before 062 the item SDK had no MCP surface (spec G-1): an item that wanted
// the user's comfy-mcp had no way in but a second MCP client of its own — a
// route around every agent's allow-list and around the gateway's validation
// and logging.
//
// Tested as an item makes the call: a fixture item installed by the real
// install, loaded by the real loader, calling `sdk.mcp` from a route it
// registered, reached through /api/plugin/<id>/<path>, against a real MCP
// server on loopback. The plugin is CommonJS and cannot `instanceof` BOS's
// classes, so it tells the errors apart by `name` — which is what it answers.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { captureLogs } from "../_capture-logs";
import { startMcpHttpStub, type McpHttpStub } from "../mcp/_mcp-http-stub";
import { installOwnItem, resetItemPlugins } from "./_item-fixture";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { listPendingBundledAssetConflicts, resolveBundledAssetConflict } from "../../src/system/marketplace/install/bundledAssets";
import { POST } from "../../src/app/api/plugin/[pluginId]/[...path]/route";
import { PATCH as patchAgent } from "../../src/app/api/assistant/agent/route";
import { POST as mcpToolsPost } from "../../src/app/api/mcp/tools/route";

let env: ReturnType<typeof useTestDataDir>;
let stub: McpHttpStub;
let seq = 0;
test.beforeEach(async () => {
  env = useTestDataDir("sdk-mcp");
  stub = await startMcpHttpStub();
  writeFileSync(
    join(env.dir, "mcp-servers.json"),
    JSON.stringify([
      { name: "stub", description: "the stub", transport: "http", endpoint: stub.endpoint, apiKey: "SECRET-KEY", headers: { "X-Secret": "SECRET-HEADER" } },
      { name: "elsewhere", transport: "http", endpoint: "http://127.0.0.1:9/mcp" },
    ]),
  );
});
test.afterEach(async () => {
  await resetItemPlugins();
  await stub.close();
  await env.cleanup();
});

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;

/** The item's plugin: POST /mcp → sdk.mcp[op](…), its outcome as JSON. */
const CALLS_MCP = `
  let inFlight = null;
  // Stop the call in flight — when the TEST says so, once the server has it;
  // a timer guessed a window and lost it under load (aborted before the call
  // was even sent, so there was nothing for the server to cancel).
  sdk.registerRoute(id, "POST", "/abort", async () => {
    inFlight?.abort();
    return Response.json({ aborted: !!inFlight });
  });
  sdk.registerRoute(id, "POST", "/mcp", async (req) => {
    const b = await req.json();
    const progress = [];
    const stop = new AbortController();
    if (b.abortable) inFlight = stop;
    const o = {
      as: b.as,
      ...(b.abortable ? { signal: stop.signal } : {}),
      ...(b.progress ? { onProgress: (p) => progress.push(p.progress) } : {}),
      ...(b.timeoutMs !== undefined ? { timeoutMs: b.timeoutMs } : {}),
    };
    try {
      const result =
        b.op === "servers" ? await sdk.mcp.servers(o)
        : b.op === "listTools" ? await sdk.mcp.listTools(b.server, o)
        : await sdk.mcp.callTool(b.server, b.tool, b.args ?? {}, o);
      return Response.json({ result, progress });
    } catch (err) {
      return Response.json({ error: { name: err.name, message: err.message, reason: err.reason, kind: err.kind } });
    }
  });
  return { activate: async () => {} };`;

const agentMd = (name: string, mcp?: string[]) =>
  `---\nname: ${name}\ndescription: an agent of the fixture item\nvisibility: item\ntools: []\n${mcp ? `mcp: [${mcp.join(", ")}]\n` : ""}---\nYou are ${name}.\n`;

/** An item declaring "mcp", with agents `designer` (allowed `stub`) and `other` (no MCP list). */
async function mcpItem(opts: { declares?: boolean } = {}): Promise<string> {
  const id = uid(opts.declares === false ? "undeclared" : "studio");
  await installOwnItem({
    id,
    name: "Studio",
    plugin: CALLS_MCP,
    ...(opts.declares === false ? {} : { pluginUses: ["mcp"] }),
    files: opts.declares === false ? {} : { "agents/designer/AGENT.md": agentMd("Ada Designer", ["stub"]), "agents/other/AGENT.md": agentMd("Other") },
  });
  return id;
}

type Answer = {
  result?: unknown;
  progress?: number[];
  error?: { name: string; message: string; reason?: string; kind?: string };
};

async function viaItem(id: string, body: Record<string, unknown>, route = "mcp"): Promise<Answer> {
  const res = await POST(
    new NextRequest(`http://bos.test/api/plugin/${id}/${route}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    { params: Promise.resolve({ pluginId: id, path: [route] }) },
  );
  expect(res.status).toBe(200);
  return (await res.json()) as Answer;
}

const call = (id: string, as: string, extra: Record<string, unknown> = {}) =>
  viaItem(id, { op: "callTool", server: "stub", tool: "echo", args: { text: "hi" }, as, ...extra });

test("as its own agent, an item calls a tool and gets the raw CallToolResult (the spec's Independent Test)", async () => {
  const id = await mcpItem();

  const answer = await call(id, "designer");

  expect(answer.error).toBeUndefined();
  expect(answer.result).toMatchObject({ content: [{ type: "text", text: "hi" }], structuredContent: { echoed: "hi" } });
  expect(stub.calls()).toEqual(["echo"]);
});

test("a tool that ran and failed comes back as its result, isError and all", async () => {
  const id = await mcpItem();
  const answer = await viaItem(id, { op: "callTool", server: "stub", tool: "fails", as: "designer" });
  expect(answer.result).toMatchObject({ isError: true });
});

test("as an agent the item does not ship: McpCallRefusedError not-its-agent, naming the item's agents — and nothing is sent", async () => {
  const id = await mcpItem();

  const answer = await call(id, "default_agent");

  expect(answer.error).toMatchObject({ name: "McpCallRefusedError", reason: "not-its-agent" });
  expect(answer.error?.message).toContain('"default_agent"');
  expect(answer.error?.message).toContain("designer");
  expect(answer.error?.message).toContain("other");
  expect(stub.received).toEqual([]);
});

test("a server outside the agent's list: McpCallRefusedError not-allowed, naming the server and the agent", async () => {
  const id = await mcpItem();
  const res = await patchAgent(new NextRequest("http://bos.test/api/assistant/agent", { method: "PATCH", body: JSON.stringify({ agentId: "designer", mcp: ["elsewhere"] }) }));
  expect(res.status).toBe(200);

  const answer = await call(id, "designer");

  expect(answer.error).toMatchObject({ name: "McpCallRefusedError", reason: "not-allowed" });
  expect(answer.error?.message).toContain('"stub"');
  expect(answer.error?.message).toContain('"designer"');
  expect(answer.error?.message).toContain("Settings → Agents");
  expect(stub.received).toEqual([]);
});

test("an item that did not declare \"mcp\": ItemUseRefusedError — and nothing is sent", async () => {
  const id = await mcpItem({ declares: false });

  const answer = await call(id, "designer");

  expect(answer.error?.name).toBe("ItemUseRefusedError");
  expect(answer.error?.message).toContain(`"${id}"`);
  expect(answer.error?.message).toContain('"uses": ["mcp"]');
  expect(stub.received).toEqual([]);
});

test("its signal stops the call: AbortError, and the server was told to cancel", async () => {
  const id = await mcpItem();

  const pending = viaItem(id, { op: "callTool", server: "stub", tool: "stall", as: "designer", abortable: true });
  // The server has the call — only now is there something to cancel.
  await expect.poll(() => stub.calls()).toContain("stall");
  await viaItem(id, {}, "abort");
  const answer = await pending;

  expect(answer.error?.name).toBe("AbortError");
  await expect.poll(() => stub.count("notifications/cancelled")).toBe(1);
});

test("progress reaches onProgress", async () => {
  const id = await mcpItem();
  const answer = await viaItem(id, { op: "callTool", server: "stub", tool: "slow", args: { ms: 150 }, as: "designer", progress: true });
  expect(answer.error).toBeUndefined();
  expect(answer.progress).toEqual([1, 2, 3]);
});

test("a limit: timeoutMs 0 is a TypeError naming it; a limit reached is McpCallFailedError timeout", async () => {
  const id = await mcpItem();
  const zero = await viaItem(id, { op: "callTool", server: "stub", tool: "stall", as: "designer", timeoutMs: 0 });
  expect(zero.error?.name).toBe("TypeError");
  expect(zero.error?.message).toContain("timeoutMs");
  expect(stub.received).toEqual([]);

  const timedOut = await viaItem(id, { op: "callTool", server: "stub", tool: "stall", as: "designer", timeoutMs: 150 });
  expect(timedOut.error).toMatchObject({ name: "McpCallFailedError", kind: "timeout" });
});

test("servers: the agent's servers by name, description and transport — never a credential; listTools: the descriptors", async () => {
  const id = await mcpItem();

  const servers = await viaItem(id, { op: "servers", as: "designer" });
  expect(servers.result).toEqual([{ name: "stub", description: "the stub", transport: "http" }]);
  expect(JSON.stringify(servers)).not.toContain("SECRET");

  const tools = await viaItem(id, { op: "listTools", server: "stub", as: "designer" });
  expect((tools.result as { name: string }[]).map((t) => t.name).sort()).toEqual(["echo", "fails", "slow", "stall"]);
  expect((tools.result as { name: string; inputSchema?: unknown }[]).find((t) => t.name === "echo")?.inputSchema).toMatchObject({ required: ["text"] });
});

test("the gateway's log names the item and the agent", async () => {
  const id = await mcpItem();
  const { records } = await captureLogs(() => call(id, "designer"));
  const line = records.find((r) => r.component === "mcp.gateway");
  expect(line?.data).toMatchObject({ caller: `item:${id}`, agentId: "designer", server: "stub", tool: "echo", outcome: "ok" });
});

test("C-5: an item agent with NO MCP list reaches no server — callTool and listTools refused naming it (name and id) and Settings → Agents; servers() is []", async () => {
  const id = await mcpItem();

  const answer = await call(id, "other");
  expect(answer.error).toMatchObject({ name: "McpCallRefusedError", reason: "no-servers-allowed" });
  expect(answer.error?.message).toContain('"other"');
  expect(answer.error?.message).toContain("Other");
  expect(answer.error?.message).toContain("allow a server for it in Settings → Agents");

  const tools = await viaItem(id, { op: "listTools", server: "stub", as: "other" });
  expect(tools.error).toMatchObject({ name: "McpCallRefusedError", reason: "no-servers-allowed" });
  expect(tools.error?.message).toContain("Other");

  const servers = await viaItem(id, { op: "servers", as: "other" });
  expect(servers.error).toBeUndefined();
  expect(servers.result).toEqual([]);
  expect(stub.received).toEqual([]);

  // The same "no list" on one of BOS's own agents: no server either — one
  // rule for every agent (072). Before it, this call reached the stub.
  const own = await createSubAgent({ name: `Own ${process.pid}`, description: "fixture", systemPrompt: "fixture", tools: [] });
  const res = await mcpToolsPost(
    new NextRequest("http://bos.test/api/mcp/tools", { method: "POST", body: JSON.stringify({ server: "stub", tool: "echo", arguments: { text: "mine" }, agent: own.id }) }),
  );
  expect(((await res.json()) as { result?: string }).result).toBeUndefined();
  expect(stub.received).toEqual([]);
});

test("`as` is matched by id: the agent's NAME is refused", async () => {
  const id = await mcpItem();
  const answer = await call(id, "Ada Designer");
  expect(answer.error).toMatchObject({ name: "McpCallRefusedError", reason: "not-its-agent" });
  expect(stub.received).toEqual([]);
});

test("a user's own `designer`, kept against the item's copy, is not the item's agent", async () => {
  await createSubAgent({ name: "designer", description: "mine", systemPrompt: "My own designer.", tools: [] });
  const id = await mcpItem();
  const conflict = (await listPendingBundledAssetConflicts()).find((c) => c.id === "designer")!;
  await resolveBundledAssetConflict(conflict, "keep");

  const answer = await call(id, "designer");

  expect(answer.error).toMatchObject({ name: "McpCallRefusedError", reason: "not-its-agent" });
  expect(stub.received).toEqual([]);
});
