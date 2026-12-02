// `discovery: false`: an agent that is neither offered find_tools / find_agent
// nor told about them — and whose every allowed tool is therefore offered from
// the start (spec 057 FR-017, AS6.2; design §3.9, S3; §8 row 24).
//
//   npm run test:unit -- tests/agent/agent-discovery-off.test.ts
//
// The discovery pair was ALWAYS_VISIBLE_TOOLS: offered to every agent whatever
// its allow-list, and the prompt's tool-groups block told every agent to use
// find_tools. The role-play character must stay inside its few tools: a find
// call that reveals file_write, or a find_agent that lists the developer, is a
// character leaving its scene. And with discovery off nothing could reveal a
// deferred tool, so a deferred tool would have been unreachable for good.
//
// `discovery` is OPTIONAL on ToolGateConfig and read as `!== false` (S3): tsc
// does not cover tests or unreachable modules, so a required field would not
// find every gate literal, and a truthiness test would read their `undefined`
// as "off".

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fs } from "fs";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
import { captureLogs } from "../_capture-logs";
import { gateFor } from "../../src/lib/assistant/gate";
import { visibleTools } from "../../src/lib/assistant/tools";
import { assistantTools } from "../../src/lib/assistant/registry";
import { composeInstructions } from "../../src/lib/agent/instructions";
import { namedDelegationGate, ephemeralDelegationGate, surfaceDelegationGate } from "../../src/lib/assistant/delegation-gate";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("agent-discovery-off");
});
test.afterEach(async () => {
  await env.cleanup();
});

async function agent(id: string, frontmatter: string): Promise<void> {
  const dir = path.join(env.dir, "agents", id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "AGENT.md"), `---\nname: ${id}\ndescription: fixture\n${frontmatter}\n---\nYou are ${id}.\n`);
  // Not a legacy agent: the allow-list backfill must leave its tools alone.
  await fs.writeFile(path.join(dir, ".capabilities-migrated"), "1");
}

const offered = async (id: string) => {
  const gate = await gateFor(id);
  return visibleTools(assistantTools(), gate, new Set()).map((t) => t.name);
};

test("with discovery off, neither discovery tool is offered, and a deferred tool is offered from the start", async () => {
  await agent("closed", "discovery: false\ntools: [file_read, web_search]\ndeferredTools: [web_search]");
  const names = await offered("closed");
  expect(names).not.toContain("find_tools");
  expect(names).not.toContain("find_agent");
  expect(names).toEqual(expect.arrayContaining(["file_read", "web_search"]));
});

test("with discovery on (the default), both are offered and a deferred tool waits to be found", async () => {
  await agent("open", "tools: [file_read, web_search]\ndeferredTools: [web_search]");
  const names = await offered("open");
  expect(names).toEqual(expect.arrayContaining(["find_tools", "find_agent", "file_read"]));
  expect(names).not.toContain("web_search");
});

test("with discovery off, the prompt names neither tool", async () => {
  await agent("closed", "discovery: false\ntools: [file_read, web_search]\ndeferredTools: [web_search]");
  const gate = await gateFor("closed");
  const prompt = await composeInstructions("closed", { gate, tools: assistantTools() });
  expect(prompt).not.toMatch(/find_tools|find_agent/);
  expect(prompt).toContain("## Tool groups");

  const open = await composeInstructions("closed");
  expect(open).not.toMatch(/find_tools|find_agent/);
});

test("every gate derived from a discovery-off agent's keeps it off", async () => {
  await agent("closed", "discovery: false\ntools: [file_read]");
  const parent = await gateFor("closed");
  expect(parent.discovery).toBe(false);
  expect((await namedDelegationGate("closed")).discovery).toBe(false);
  expect(ephemeralDelegationGate(parent, assistantTools()).discovery).toBe(false);
  expect(surfaceDelegationGate(["file_read"], parent).discovery).toBe(false);
});

test("an agent that turns discovery off and still defers tools is warned about", async () => {
  await agent("both", "discovery: false\ntools: [file_read, web_search]\ndeferredTools: [web_search]");
  const { records } = await captureLogs(() => gateFor("both"));
  expect(records.some((r) => r.level === "warn" && /deferred/.test(r.msg) && /discovery/.test(r.msg))).toBe(true);
});
