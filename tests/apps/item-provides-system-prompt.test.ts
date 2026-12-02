// An INSTALLED ITEM provides the system prompt, through the real 057 path
// (060 FR-003, FR-005, SC-001; design §3.2, §3.4).
//
//   npm run test:unit -- tests/apps/item-provides-system-prompt.test.ts
//
// tests/assistant/system-prompt-provider.test.ts drives the loop with a
// hand-built hook set, which proves what the loop does with a provider and
// nothing about how one gets there. Everything between an item on disk and
// that hook set — `sdk.registerHooks`, scope normalisation, the plugin
// registry, `selectRunHooks`, and the STARTER's choice of what to pass as
// `composeSystem` — is skipped by that test and is exactly where 057 and 060
// meet. A fixture that stands in for those steps cannot detect that one is
// missing (AGENTS.md §1.1).
//
// So: a real item, installed through `installItem`, booted through
// `loadAllPlugins`, in a real `startAssistantRun` against the scripted
// provider.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { installHookSetItem, hookSetCalls, resetHookSetCalls, resetItemPlugins } from "./_item-fixture";
import { loadAllPlugins } from "../../src/lib/bos-plugins/loader";
import { listPlugins } from "../../src/lib/plugins/registry";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { createSubAgent, getAgentById } from "../../src/lib/agent/subagents/store";
import { INSTRUCTION_BLOCK_NAMES } from "../../src/lib/agent/instructions";

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
let seq = 0;

test.beforeEach(() => {
  env = useTestDataDir("item-provides-prompt");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
  resetHookSetCalls();
});
test.afterEach(async () => {
  await resetItemPlugins();
  resetHookSetCalls();
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;

async function boot(id: string, spec: Parameters<typeof installHookSetItem>[1]) {
  const item = await installHookSetItem(id, spec);
  const { failed } = await loadAllPlugins();
  if (failed.length) throw new Error(`boot failed: ${JSON.stringify(failed)}`);
  return item;
}

async function chatTurn(conversationId: string): Promise<void> {
  // Created once per data dir: creating never replaces an agent (an existing
  // id is refused), so a second turn reuses the first turn's agent.
  const agent =
    (await getAgentById("prompt-probe")) ??
    (await createSubAgent({ name: "Prompt probe", description: "fixture", systemPrompt: "fixture", tools: [] }));
  const { run } = await startAssistantRun({ conversationId, agentId: agent.id, message: '@@e2e {"turns":[{"text":"done"}]}' });
  await run.done;
}

test("a registered provider runs, and is handed BOS's real blocks by name", async () => {
  const id = uid("provider-item");
  const item = await boot(id, { provides: '"You are Marisol.\\n\\n" + blocks.memory' });
  expect(listPlugins().map((p) => p.manifest.id)).toContain(item.pluginId);

  await chatTurn("c-provider-1");

  const provided = hookSetCalls().filter((c) => c.hook === "composeSystemPrompt");
  expect(provided, "the item's provider never ran").toHaveLength(1);
  expect(provided[0].set).toBe(item.pluginId);

  // The blocks are REAL and SEPARATE. This is what the structural check in
  // tests/assistant/system-prompt-provider.test.ts guards from the other side:
  // if a starter handed the loop `composeInstructions`' joined string, the
  // provider would see one blob as `agentPrompt` and every other block empty,
  // and FR-003's "by name" would hold only in the loop's own tests.
  const blocks = provided[0].blocks!;
  expect(Object.keys(blocks).sort()).toEqual([...INSTRUCTION_BLOCK_NAMES].sort());
  expect(blocks.agentPrompt, "the agent's own prompt, on its own").toBe("fixture");
  expect(blocks.dateTime).not.toBe("");
  expect(blocks.defaultPrompt).not.toContain("fixture");
});

test("SC-001: an item with no provider leaves BOS's own chats composing as before", async () => {
  const id = uid("contributor-item");
  await boot(id, { contributes: '"Speak warmly."' });

  await chatTurn("c-provider-2");

  // It ran — the set is live, so this is not a vacuous pass…
  expect(hookSetCalls().map((c) => c.hook)).toContain("extendSystemPrompt");
  // …and it provided nothing, because it declared no provider.
  expect(hookSetCalls().filter((c) => c.hook === "composeSystemPrompt")).toEqual([]);
});

test("a set scoped to its OWN conversations does not provide for a BOS chat", async () => {
  // The scope rule is 057's and unchanged; what 060 adds is that the thing
  // being scoped can now replace the prompt. A provider that leaked across the
  // scope boundary would answer a BOS chat in character.
  const id = uid("scoped-item");
  const item = await boot(id, { setId: "turn", scope: { owners: ["self"] }, provides: '"You are Marisol."' });

  await chatTurn("c-provider-3");
  expect(hookSetCalls(), "a self-scoped set must not reach a BOS-owned chat").toEqual([]);

  await chatTurn(item.conversationId());
  expect(hookSetCalls().map((c) => c.hook)).toContain("composeSystemPrompt");
});
