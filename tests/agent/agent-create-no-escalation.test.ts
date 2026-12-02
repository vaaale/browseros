// An agent cannot create an agent with more than it has, nor overwrite one.
//
// Reproduction: `agent_create` called `createSubAgent` with no tools list, and
// `createSubAgent` gives such an agent EVERY tool:
//
//     const tools = input.tools ?? [...ALL_CAPABILITY_IDS];
//
// so an agent holding `agent_create` and `agent_delegate` could make an agent
// with `run_command`, `file_write`, `dev_delegate` … and delegate to it. And
// `createSubAgent` wrote `data/agents/<slug>/AGENT.md` without asking whether
// the id was taken, so `agent_create({ name: "build-studio" })` silently
// replaced a seeded agent's prompt and permissions — another way to the same
// end. Now:
//   - an id that names an existing agent is refused, by name, everywhere an
//     agent is created (the tool, POST /api/subagents → 409);
//   - what `agent_create` grants is the CREATOR's to give: each of `tools`,
//     `deferredTools`, `skills`, `mcp`, `methods` must be permitted by the
//     creating agent's own lists, or the call is refused naming the excess;
//     with no `tools`, the new agent gets the creator's tools — never all.
// A human creating an agent in Settings is not limited by this.
//
// Driven through the registered tool (`assistantTools()`) and the route.
//
//   npm run test:unit -- tests/agent/agent-create-no-escalation.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fs } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { assistantTools } from "../../src/lib/assistant/registry";
import { createSubAgent, getAgentById, setAgentCapabilities } from "../../src/lib/agent/subagents/store";
import { POST as subagentsPost } from "../../src/app/api/subagents/route";
import { POST as assistantAgentPost } from "../../src/app/api/assistant/agent/route";
import type { ToolContext, ToolExecuteResult } from "../../src/lib/assistant/tools";

let env: ReturnType<typeof useTestDataDir>;
let creatorId: string;

test.beforeEach(async () => {
  env = useTestDataDir("agent-create-escalation");
  const creator = await createSubAgent({ name: "Fixture Creator", description: "", systemPrompt: "x", tools: ["agent_create", "agent_delegate", "file_read"] });
  await setAgentCapabilities(creator.id, { deferredTools: ["web_fetch"], skills: ["fixture-skill"], mcp: ["fixture-mcp"], methods: ["spec-kit"] });
  creatorId = creator.id;
});
test.afterEach(async () => {
  await env.cleanup();
});

async function create(input: Record<string, unknown>): Promise<string> {
  const tool = assistantTools().agent_create;
  const out = await tool.execute!(input, { agentId: creatorId, runId: "r-agent-create", conversationId: "c" } as unknown as ToolContext);
  return typeof out === "string" ? out : (out as ToolExecuteResult).text;
}

const base = { description: "d", type: "local", systemPrompt: "You are new." };

test("with no tools named, the new agent gets the creator's tools — never every tool", async () => {
  const out = await create({ ...base, name: "Fixture Child" });
  expect(out).toContain("fixture-child");
  const child = await getAgentById("fixture-child");
  expect(child?.tools).toEqual(["agent_create", "agent_delegate", "file_read"]);
  expect(child?.tools).not.toContain("run_command");
});

test("a tool the creator does not have is refused, by name, and nothing is written", async () => {
  const out = await create({ ...base, name: "Fixture Escalated", tools: ["file_read", "run_command", "file_write"] });
  expect(out).toMatch(/^Error: agent_create:/);
  expect(out).toContain("run_command");
  expect(out).toContain("file_write");
  expect(out).not.toContain("file_read,");
  expect(await getAgentById("fixture-escalated")).toBeUndefined();
});

test("skills, MCP servers, deferred tools and methods beyond the creator's are refused, each named", async () => {
  for (const [field, id] of [["skills", "other-skill"], ["mcp", "other-mcp"], ["deferredTools", "run_command"], ["methods", "bmad"]] as const) {
    const out = await create({ ...base, name: `Fixture ${field}`, [field]: [id] });
    expect(out, field).toMatch(/^Error: agent_create:/);
    expect(out, field).toContain(field);
    expect(out, field).toContain(id);
  }
});

test("what the creator has may be given: a subset of each list, a deferred tool made eager", async () => {
  const out = await create({ ...base, name: "Fixture Subset", tools: ["file_read", "web_fetch"], skills: ["fixture-skill"], mcp: ["fixture-mcp"], methods: ["spec-kit"] });
  expect(out).not.toMatch(/^Error/);
  const child = await getAgentById("fixture-subset");
  expect(child?.tools).toEqual(["file_read", "web_fetch"]);
  expect(child?.skills).toEqual(["fixture-skill"]);
  expect(child?.mcp).toEqual(["fixture-mcp"]);
  expect(child?.methods).toEqual(["spec-kit"]);
});

test("an existing agent's id is refused and the agent is left as it was — a seeded one included", async () => {
  const before = await getAgentById("build-studio");
  expect(before, "the seed brings build-studio").toBeTruthy();
  const file = path.join(env.dir, "agents", "build-studio", "AGENT.md");
  const raw = await fs.readFile(file, "utf8");

  const out = await create({ ...base, name: "build-studio", tools: ["file_read"] });
  expect(out).toMatch(/^Error: agent_create:/);
  expect(out).toContain('"build-studio"');
  expect(await fs.readFile(file, "utf8")).toBe(raw);

  const again = await create({ ...base, name: "Fixture Creator", tools: ["file_read"] });
  expect(again).toMatch(/^Error: agent_create:/);
  expect((await getAgentById(creatorId))?.tools).toEqual(["agent_create", "agent_delegate", "file_read"]);
});

test("POST /api/subagents refuses an existing id with 409, naming it", async () => {
  const res = await subagentsPost(
    new NextRequest("http://localhost/api/subagents", { method: "POST", body: JSON.stringify({ name: "Fixture Creator", systemPrompt: "replaced" }) }),
  );
  expect(res.status).toBe(409);
  expect((await res.json()).error).toContain('"fixture-creator"');
  expect((await getAgentById(creatorId))?.systemPrompt).toBe("x");
});

test("POST /api/assistant/agent refuses an existing id with 409, naming it", async () => {
  const res = await assistantAgentPost(
    new NextRequest("http://localhost/api/assistant/agent", { method: "POST", body: JSON.stringify({ name: "Fixture Creator", body: "replaced" }) }),
  );
  expect(res.status).toBe(409);
  expect((await res.json()).error).toContain('"fixture-creator"');
  expect((await getAgentById(creatorId))?.systemPrompt).toBe("x");
});

test("a human creating an agent in Settings is not limited to any agent's permits", async () => {
  const res = await subagentsPost(
    new NextRequest("http://localhost/api/subagents", { method: "POST", body: JSON.stringify({ name: "Fixture Human Made", systemPrompt: "y", tools: ["run_command"] }) }),
  );
  expect(res.status).toBe(200);
  expect((await getAgentById("fixture-human-made"))?.tools).toEqual(["run_command"]);
});
