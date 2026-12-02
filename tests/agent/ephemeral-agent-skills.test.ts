// An ephemeral sub-agent gets the skills and deferred tools it declares
// (Workflows FR-034 — "a declared skill/tool must never be silently dropped").
//
//   npm run test:unit -- tests/agent/ephemeral-agent-skills.test.ts
//
// Reproduction. The delegate route built an ephemeral agent from the spec a
// Workflow Manager step sends, field by field, and left two out:
//
//     def = { id, name, description, type, systemPrompt,
//             tools: Array.isArray(e.tools) ? e.tools.map(String) : undefined,
//             subagentType, ephemeral: true };          // no skills, no deferredTools
//
// and runSubAgent gave an ephemeral agent its own system prompt and nothing else
// (`agent.ephemeral ? agent.systemPrompt : composeInstructionBlocks(agent.id)`).
// A film-production step declaring `skills: ["h3-prompt-writing"]` was never
// told the skill existed, and — its tool list being explicit — could not load
// it either. Driven through the route, as the Workflows service calls it.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub } from "./_model-stub";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;

function skill(id: string, description: string) {
  const dir = join(env.dir, "skills", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${id}\ndescription: ${description}\n---\n\n# ${id}\n\nDo the thing.\n`);
}

test.beforeEach(async () => {
  env = useTestDataDir("ephemeral-agent-skills");
  stub = await startModelStub([{ text: ["done"] }]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 1024 });
  skill("h3-prompt-writing", "Write MiniMax H3 video prompts.");
  skill("unrelated-skill", "Something else entirely.");
});
test.afterEach(async () => {
  await stub.close();
  await env.cleanup();
});

/** POST /api/subagents/delegate and read the stream to its end. */
async function delegate(ephemeral: Record<string, unknown>) {
  const { POST } = await import("../../src/app/api/subagents/delegate/route");
  const res = await POST(new NextRequest("http://bos/api/subagents/delegate", { method: "POST", body: JSON.stringify({ task: "Write the prompt.", contentOnly: true, ephemeral }) }));
  expect(res.status).toBe(200);
  await res.text();
  const body = stub.requests[0].body as { messages: { role: string; content: string }[]; tools?: { function: { name: string } }[] };
  return { system: body.messages.find((m) => m.role === "system")!.content, tools: (body.tools || []).map((t) => t.function.name) };
}

test("declared skills reach the agent: listed in its prompt, and it can load them", async () => {
  const { system, tools } = await delegate({ name: "workflow-node-compile", systemPrompt: "You compile prompts.", tools: ["file_read"], skills: ["h3-prompt-writing"], type: "local" });
  expect(system).toContain("You compile prompts.");
  expect(system).toContain("## Skills");
  expect(system).toContain("h3-prompt-writing");
  expect(system).not.toContain("unrelated-skill");
  expect(tools).toEqual(expect.arrayContaining(["file_read", "skill_load", "skill_read_file"]));
});

test("without skills nothing is added: the prompt and the tools are what the spec says", async () => {
  const { system, tools } = await delegate({ name: "workflow-node-plain", systemPrompt: "You write.", tools: ["file_read"], type: "local" });
  expect(system.trim()).toBe("You write.");
  expect(tools).toContain("file_read");
  expect(tools).not.toContain("skill_load");
  expect(tools).not.toContain("skill_read_file");
});

test("the spec's fields map onto the agent — skills and deferredTools included", async () => {
  const { ephemeralAgentFrom } = await import("../../src/lib/agent/subagents/ephemeral-spec");
  expect(
    ephemeralAgentFrom({ name: "Workflow Node A", systemPrompt: "p", tools: ["file_read", "web_search"], deferredTools: ["web_search"], skills: ["h3-prompt-writing"], type: "local" }),
  ).toEqual({
    id: "workflow-node-a",
    name: "Workflow Node A",
    description: "",
    type: "local",
    systemPrompt: "p",
    tools: ["file_read", "web_search", "skill_load", "skill_read_file"],
    deferredTools: ["web_search"],
    skills: ["h3-prompt-writing"],
    ephemeral: true,
  });
  expect(ephemeralAgentFrom({ name: "x" })).toBeUndefined();
});
