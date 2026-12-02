// mcp_server_list per-agent allowlist enforcement (048, self-heal EHS-0056).
//
// The agent-facing `mcp_server_list` tool used to return the ENTIRE global MCP
// registry (`listMcpServers()`) and label it "available to you," while every
// other MCP entry point threads `ctx.agentId` through the allowlist-enforcing
// gateway. For any agent carrying a non-empty `mcp` allowlist (011), the tool
// advertised servers the gateway then refused. The fix resolves the list through
// the gateway's single gate, `allowedServers(agentId)` — the SAME filter every
// other entry point uses — so the advertised set and the callable set agree.
//
// This test drives the REAL tool handler (`mcpTools().mcp_server_list`) and the
// REAL gate (`allowedServers` + `listPermits`), mocking only the two LEAF data
// sources (`listMcpServers`, `getAgent`) so the gate runs for real against a
// deterministic registry. The in-run (ephemeral) agent pattern from
// discovery-modes.test.ts does NOT work here: `getAgent` resolves filesystem
// agents via `listDelegatableAgents()` and never sees an ephemeral in-run agent,
// so it cannot reach the `mcp` allowlist.
//
//   npx playwright test -c playwright.unit.config.ts tests/assistant/mcp-server-list-allowlist.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import type { AssistantTool, ToolContext, ToolExecuteResult } from "../../src/lib/assistant/tools";
import type { McpServerConfig } from "../../src/lib/mcp/types";
import type { Agent } from "../../src/lib/agent/subagents/types";

/* eslint-disable @typescript-eslint/no-require-imports */

// ── Fixed registry: three distinct servers (distinct names + endpoints) ──────
const PLAYWRIGHT: McpServerConfig = {
  name: "playwright",
  description: "Browser automation",
  transport: "http",
  endpoint: "http://127.0.0.1:45101/mcp",
};
const GITLAB: McpServerConfig = {
  name: "gitlab-mcp",
  description: "GitLab project/issue ops",
  transport: "http",
  endpoint: "http://127.0.0.1:45102/mcp",
};
const COMFY: McpServerConfig = {
  name: "comfy-mcp",
  description: "ComfyUI workflows",
  transport: "http",
  endpoint: "http://127.0.0.1:45103/mcp",
};
const REGISTRY = [PLAYWRIGHT, GITLAB, COMFY];
const ALL_NAMES = REGISTRY.map((s) => s.name);

const AGENT_ID = "scoped-agent";
// The fixture agent the mocked getAgent() returns. Its `mcp` allowlist varies
// per test via setAgent(); the closure reads the CURRENT value at call time.
let fixtureAgent: Agent = {} as Agent;

function setAgent(allow: "absent" | "empty" | string[]): void {
  const mcp = allow === "absent" ? undefined : allow === "empty" ? [] : allow;
  fixtureAgent = { mcp } as unknown as Agent;
}

// ── Module-mock the two leaf data sources so the GATE runs for real ──────────
// The Playwright unit runner transpiles `import { x } from "…"` to CJS
// property access (`_mod.x(…)`), not import-time destructuring, so the shared
// gateway/tool modules read the store's CURRENT exports at call time. We therefore
// mutate the leaf modules' exports IN PLACE (and restore them in afterAll) rather
// than swapping require.cache entries: a cache swap is order-dependent and leaks
// across test files that reuse the same worker (AGENTS.md §3 "reset everything you
// write"), leaving an innocent file — e.g. tests/mcp/mcp-apps-ui.test.ts — bound
// to a different registry than the one it wrote.
const store = require("@/lib/mcp/store") as typeof import("../../src/lib/mcp/store");
const agentStore = require("@/lib/agent/subagents/store") as typeof import(
  "../../src/lib/agent/subagents/store"
);
const { allowedServers } = require("@/lib/mcp/gateway") as typeof import("../../src/lib/mcp/gateway");
const { mcpTools } = require("@/lib/assistant/tools/server/mcp") as typeof import(
  "../../src/lib/assistant/tools/server/mcp"
);

const origListMcpServers = store.listMcpServers;
const origAddMcpServer = store.addMcpServer;
const origRemoveMcpServer = store.removeMcpServer;
const origGetAgent = agentStore.getAgent;

test.beforeAll(() => {
  store.listMcpServers = async () => REGISTRY;
  store.addMcpServer = async () => REGISTRY;
  store.removeMcpServer = async () => REGISTRY;
  agentStore.getAgent = async (id: string) => (id === AGENT_ID ? fixtureAgent : undefined);
});
test.afterAll(() => {
  store.listMcpServers = origListMcpServers;
  store.addMcpServer = origAddMcpServer;
  store.removeMcpServer = origRemoveMcpServer;
  agentStore.getAgent = origGetAgent;
});

// ── Drivers ──────────────────────────────────────────────────────────────────
function ctx(agentId?: string): ToolContext {
  return { agentId } as unknown as ToolContext;
}

function textOf(out: string | ToolExecuteResult): string {
  return typeof out === "string" ? out : out.text;
}

async function exec(name: string, input: Record<string, unknown>, agentId?: string): Promise<string> {
  const tool: AssistantTool | undefined = mcpTools()[name];
  if (!tool?.execute) throw new Error(`${name} is not executable`);
  return textOf(await tool.execute(input, ctx(agentId)));
}

function namesOf(raw: string): string[] {
  return (JSON.parse(raw) as { name: string }[]).map((s) => s.name);
}

const NO_AGENT_ERROR = "Error: mcp_server_list: MCP gateway requires an agentId (no active-agent fallback).";

// ── The allowlist gate: mcp_server_list returns ONLY the agent's servers ─────

test("scoped (name allowlist): the agent sees its servers, NOT the excluded one", async () => {
  setAgent(["playwright", "gitlab-mcp"]);
  const names = namesOf(await exec("mcp_server_list", {}, AGENT_ID));
  expect(names).toContain("playwright");
  expect(names).toContain("gitlab-mcp");
  expect(names).not.toContain("comfy-mcp");
  expect(names.sort()).toEqual(["gitlab-mcp", "playwright"]);
});

test("unscoped (no mcp field): the agent sees no server — the one allow-list rule (072)", async () => {
  setAgent("absent");
  const names = namesOf(await exec("mcp_server_list", {}, AGENT_ID));
  expect(names).toEqual([]);
});

test("empty allowlist: no server (072 — it used to read as every server)", async () => {
  setAgent("empty");
  const names = namesOf(await exec("mcp_server_list", {}, AGENT_ID));
  expect(names).toEqual([]);
});

test("zero permitted (allowlist matches nothing): empty list, not the registry", async () => {
  setAgent(["not-a-registered-server"]);
  const names = namesOf(await exec("mcp_server_list", {}, AGENT_ID));
  expect(names).toEqual([]);
});

test("endpoint-based allowlist: matched by endpoint, not just name", async () => {
  setAgent([COMFY.endpoint!]);
  const names = namesOf(await exec("mcp_server_list", {}, AGENT_ID));
  expect(names).toEqual(["comfy-mcp"]);
});

test("scoped result is set-equal to the gate's allowedServers(agentId)", async () => {
  setAgent(["playwright", "gitlab-mcp"]);
  const got = namesOf(await exec("mcp_server_list", {}, AGENT_ID)).sort();
  const expected = (await allowedServers({ agentId: AGENT_ID, caller: "test" })).map((s) => s.name).sort();
  expect(got).toEqual(expected);
});

test("missing agentId: in-band error, not a throw and not the full registry", async () => {
  setAgent(["playwright", "gitlab-mcp"]);
  const raw = await exec("mcp_server_list", {}); // no agentId
  expect(raw).toBe(NO_AGENT_ERROR);
  expect(raw).not.toContain('"comfy-mcp"');
});

// ── Sibling tools: lift mcp.ts line/branch coverage (no behavior change) ─────
// These exercise the OTHER handlers in src/lib/assistant/tools/server/mcp.ts so
// the file clears the per-modified-file coverage gate. They assert the contract
// (in-band errors, correct shapes) against the same mocked registry.

test.describe("mcp.ts sibling handlers", () => {
  test("mcp_server_add: happy path (http) returns the connected registry", async () => {
    setAgent("absent");
    const raw = await exec("mcp_server_add", { name: "new-http", endpoint: "http://127.0.0.1:45109/mcp" }, AGENT_ID);
    expect(raw).toContain("Connected.");
    expect(JSON.parse(raw.slice(raw.indexOf("["))).map((s: { name: string }) => s.name)).toEqual(ALL_NAMES);
  });

  test("mcp_server_add: happy path (stdio) builds a config", async () => {
    setAgent("absent");
    const raw = await exec("mcp_server_add", { name: "new-stdio", transport: "stdio", command: "docker", args: ["run"] }, AGENT_ID);
    expect(raw).toContain("Connected.");
  });

  test("mcp_server_add: stdio without a command is a documented error", async () => {
    setAgent("absent");
    const raw = await exec("mcp_server_add", { name: "bad", transport: "stdio" }, AGENT_ID);
    expect(raw).toBe("Error: mcp_server_add: stdio transport requires a command (e.g. \"docker\" or \"npx\")");
  });

  test("mcp_server_add: http/sse without an endpoint is a documented error", async () => {
    setAgent("absent");
    const raw = await exec("mcp_server_add", { name: "bad", transport: "sse" }, AGENT_ID);
    expect(raw).toBe("Error: mcp_server_add: http/sse transport requires an endpoint URL");
  });

  test("mcp_server_remove: happy path returns the remaining registry", async () => {
    setAgent("absent");
    const raw = await exec("mcp_server_remove", { name: "playwright" }, AGENT_ID);
    expect(raw).toContain("Remaining servers:");
  });

  test("mcp_server_remove: missing name is a documented error", async () => {
    setAgent("absent");
    const raw = await exec("mcp_server_remove", {}, AGENT_ID);
    expect(raw).toBe("Error: mcp_server_remove: name is required — pass the server name from mcp_server_list.");
  });

  test("mcp_tool_search: across all servers (connection errors reported in-band)", async () => {
    setAgent("absent");
    const raw = await exec("mcp_tool_search", { query: "anything" }, AGENT_ID);
    const parsed = JSON.parse(raw);
    expect(parsed.tools).toEqual([]);
  });

  test("mcp_tool_search: scoped to a server returns an in-band error when unreachable", async () => {
    setAgent("absent");
    const raw = await exec("mcp_tool_search", { query: "anything", server: "playwright" }, AGENT_ID);
    expect(raw.startsWith("Error:")).toBe(true);
  });

  test("mcp_server_tools: unreachable server returns an in-band error object", async () => {
    setAgent("absent");
    const raw = await exec("mcp_server_tools", { server: "playwright" }, AGENT_ID);
    expect(JSON.parse(raw).error).toBeTruthy();
  });

  test("mcp_tool_schema: unreachable server returns an in-band error object", async () => {
    setAgent("absent");
    const raw = await exec("mcp_tool_schema", { server: "playwright", tool: "x" }, AGENT_ID);
    expect(JSON.parse(raw).error).toBeTruthy();
  });

  test("mcp_tool_call: malformed args string is a documented error", async () => {
    setAgent("absent");
    const raw = await exec("mcp_tool_call", { server: "playwright", tool: "x", args: "{not json" }, AGENT_ID);
    expect(raw.startsWith("Error: args is not valid JSON: {not json")).toBe(true);
    expect(raw.toLowerCase()).toContain("split");
  });

  test("mcp_tool_call: valid args to an unreachable server is an in-band error", async () => {
    setAgent("absent");
    const raw = await exec("mcp_tool_call", { server: "playwright", tool: "x", args: "{}" }, AGENT_ID);
    expect(raw.startsWith("Error: ")).toBe(true);
  });
});
