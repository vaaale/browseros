// A method's skills come from where the run is working (073 US2 – US4,
// FR-004 – FR-010, SC-002, SC-003).
//
//   npm run test:unit -- tests/agent/run-skills-work-context.test.ts
//
// Before 073 nothing told a run what it was working on — a conversation
// carried `activeFeatureBranch` and no store or project — so a method's skills
// could reach an agent only by sitting in the global library. Build Studio's
// agent found `bmad-driver` only because `methods_list` printed
// "skill_load this".
//
// Now a conversation carries a work context (store, project), set by the run
// start and by `workspace_select`; `selectRunSkills` gives the run the method
// governing it, plus the agent's own `methods:`. Driven through a scripted run
// (`startAssistantRun` + the real `skill_load`), the prompt composer and the
// runs route.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { writeMethodPack, installPack } from "../../e2e/_fixtures/method-pack";
import { installMethodPack } from "../../src/lib/specs/method/install";
import { __resetMethodsForTest } from "../../src/lib/specs/method/registry";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";
import { ensureStores } from "../../src/lib/specs/seed";
import { specsRoot } from "../../src/os/specs-dir";
import { createSubAgent, setAgentCapabilities } from "../../src/lib/agent/subagents/store";
import { composeInstructionBlocks } from "../../src/lib/agent/instructions";
import { ephemeralComposeSystem } from "../../src/lib/assistant/delegation-gate";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { getConversationWorkContext } from "../../src/lib/agent/work-context";
import { projectLifecycleTools } from "../../src/lib/assistant/tools/server/specs";
import { POST as postRun } from "../../src/app/api/assistant/runs/route";
import type { ToolContext } from "../../src/lib/assistant/tools";

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
let seq = 0;

test.beforeEach(async () => {
  env = useTestDataDir("run-skills-work-context");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
  await ensureStores();
  const pack = writeMethodPack(env.dir, { packId: "fx", label: "Fixture Method", skills: ["fx-driver", "fx-step"], driverSkill: "fx-driver" });
  installPack(env.dir, "fx");
  await installMethodPack({ itemId: "fx", itemPath: pack.itemPath, facets: { plugin: false }, origin: "local" });
  // Bind the user's spec store to the fixture method.
  const manifest = join(specsRoot(), "user-specs", "spec-store.json");
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), method: "fx" }, null, 2));
});
test.afterEach(async () => {
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  __resetPackAgentRootsForTest();
  await env.cleanup();
});

async function agent(methods?: string[]): Promise<string> {
  const a = await createSubAgent({ name: `Runner ${process.pid}-${++seq}`, description: "fixture", systemPrompt: "fixture" });
  if (methods) await setAgentCapabilities(a.id, { methods });
  return a.id;
}

/** A scripted run that calls `skill_load` once; the tool's answer. */
async function loadInRun(agentId: string, conversationId: string, name: string, workContext?: { store: string; project?: string }): Promise<string> {
  const script = { turns: [{ text: "loading", tools: [{ name: "skill_load", args: { skill: name } }] }, { text: "done" }] };
  const { run } = await startAssistantRun({ conversationId, agentId, message: `@@e2e ${JSON.stringify(script)}`, ...(workContext ? { workContext } : {}) });
  await run.done;
  const result = run.events.find((e) => e.type === "tool_result") as { result?: unknown; content?: unknown } | undefined;
  return JSON.stringify(result ?? run.events);
}

test("a run working in a store bound to a method can load that method's skills", async () => {
  const agentId = await agent();
  const conversationId = `c-073-bound-${++seq}`;
  const out = await loadInRun(agentId, conversationId, "fx-step", { store: "user-specs" });
  expect(out).toContain("Fixture skill fx-step");
  expect(await getConversationWorkContext(conversationId)).toEqual({ store: "user-specs" });
});

test("the prompt names the method once — label, why, entry skill — never each skill", async () => {
  const agentId = await agent();
  const conversationId = `c-073-prompt-${++seq}`;
  await loadInRun(agentId, conversationId, "fx-driver", { store: "user-specs" });
  const blocks = await composeInstructionBlocks(agentId, undefined, { conversationId });
  expect(blocks.methods).toContain("Fixture Method");
  expect(blocks.methods).toContain("user-specs");
  expect(blocks.methods).toContain("fx-driver");
  expect(blocks.methods).not.toContain("fx-step");
  expect(blocks.skills, "method skills are not in the library index").not.toContain("fx-step");
});

test("a plain conversation cannot load a method skill, and is told how to reach it", async () => {
  const agentId = await agent();
  const out = await loadInRun(agentId, `c-073-plain-${++seq}`, "fx-step");
  expect(out).not.toContain("Fixture skill fx-step");
  expect(out).toContain("Fixture Method");
  expect(out).toContain("workspace_select");
  expect((await composeInstructionBlocks(agentId, undefined, { conversationId: `c-073-none-${seq}` })).methods).toBe("");
});

test("an agent given the method outright has it with no work context", async () => {
  const agentId = await agent(["fx"]);
  const out = await loadInRun(agentId, `c-073-agent-${++seq}`, "fx-step");
  expect(out).toContain("Fixture skill fx-step");
  const blocks = await composeInstructionBlocks(agentId, undefined, { conversationId: `c-073-agent-${seq}` });
  expect(blocks.methods).toContain("Fixture Method");
});

test("an ephemeral delegate inherits the conversation's method", async () => {
  const parent = await agent();
  const conversationId = `c-073-eph-${++seq}`;
  await loadInRun(parent, conversationId, "fx-driver", { store: "user-specs" });
  const prompt = await ephemeralComposeSystem("You help.", { skills: undefined, mcp: undefined }, undefined, { conversationId, agentId: parent })();
  expect(prompt).toContain("Fixture Method");
});

test("workspace_select sets the work context, and refuses what does not exist naming what does", async () => {
  const agentId = await agent();
  const conversationId = `c-073-select-${++seq}`;
  await loadInRun(agentId, conversationId, "fx-driver"); // creates the conversation
  const tool = projectLifecycleTools().workspace_select;
  expect(tool, "workspace_select is a server tool").toBeDefined();
  const ctx = { agentId, conversationId, runId: "r", onEvent: () => undefined } as unknown as ToolContext;
  const bad = await tool.execute!({ store: "no-such-store" }, ctx);
  expect(String(typeof bad === "string" ? bad : bad.text)).toContain("user-specs");
  expect(await getConversationWorkContext(conversationId)).toBeUndefined();
  await tool.execute!({ store: "user-specs" }, ctx);
  expect(await getConversationWorkContext(conversationId)).toEqual({ store: "user-specs" });
  expect((await composeInstructionBlocks(agentId, undefined, { conversationId })).methods).toContain("Fixture Method");
});

test("the runs route refuses a work context naming a store that does not exist", async () => {
  const agentId = await agent();
  const res = await postRun(
    new NextRequest("http://bos.test/api/assistant/runs", {
      method: "POST",
      body: JSON.stringify({ conversationId: `c-073-route-${++seq}`, agentId, message: "hi", workContext: { store: "nope" } }),
    }),
  );
  expect(res.status).toBe(400);
  expect(await res.text()).toContain("user-specs");
});
