// Every run starter selects its hooks through the one function, and each set
// runs in exactly the runs its scope names — with a context that says whose
// conversation it is, what kind of run it is, and (in a named delegation) which
// agent was delegated to (spec 057 FR-006, FR-008, SC-001, AS2.1–2.4; design
// §3.3, §8 rows 11 and 12).
//
//   npm run test:unit -- tests/assistant/run-hook-selection.test.ts
//
// Before 057 only startAssistantRun composed hooks: the inner loop (named,
// ephemeral and surface delegations) and the headless runner passed none, and
// a delegation's hooks — had there been any — would have been told the
// PARENT's agent id.
//
// The probe sets are a real item's hook sets (sdk.registerHooks), installed
// through installItem; every run is a real run through its real starter, with
// the scripted provider.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { randomUUID } from "crypto";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, resetItemPlugins } from "../apps/_item-fixture";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { runSubAgent } from "../../src/lib/agent/subagents/runner";

type Call = { set: string; runKind: string; owner: unknown; agentId: string; conversationId: string };
const g = globalThis as unknown as { __hookSelectionCalls?: Call[] };

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
test.beforeEach(() => {
  env = useTestDataDir("run-hook-selection");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
  g.__hookSelectionCalls = [];
});
test.afterEach(async () => {
  await resetItemPlugins();
  delete g.__hookSelectionCalls;
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

const PROBES: Record<string, unknown> = {
  unscoped: undefined,
  "self-chat": { owners: ["self"], runKinds: ["chat"] },
  "any-named": { owners: "any", runKinds: ["named-delegation"] },
  "bos-ephemeral": { owners: ["bos"], runKinds: ["ephemeral-delegation"] },
  "bos-surface": { owners: ["bos"], runKinds: ["surface-delegation"] },
  "bos-headless": { owners: ["bos"], runKinds: ["headless"] },
};

const PROBE_ITEM = "probe-scopes";

const probePlugin = `  return { activate: async () => {
${Object.entries(PROBES)
  .map(
    ([set, scope]) => `    sdk.registerHooks({ id: ${JSON.stringify(set)}, ${scope ? `scope: ${JSON.stringify(scope)}, ` : ""}hooks: {
      // A ONCE-PER-RUN hook on purpose: this file counts calls per run kind,
      // and a per-turn hook (injectContext) would count a tool-using run twice
      // and say nothing extra about scope.
      extendSystemPrompt: async (ctx) => {
        (globalThis.__hookSelectionCalls ??= []).push({ set: ${JSON.stringify(set)}, runKind: ctx.runKind, owner: ctx.owner, agentId: ctx.agentId, conversationId: ctx.conversationId });
        return undefined;
      },
    } });`,
  )
  .join("\n")}
  } };`;

const script = (turns: unknown[]) => `@@e2e ${JSON.stringify({ turns })}`;
const DONE = script([{ text: "done" }]);

async function runEverything(): Promise<{ root: string; named: string; appConversation: string }> {
  await installOwnItem({ id: PROBE_ITEM, plugin: probePlugin });
  const root = await createSubAgent({ name: "Selection Root", description: "fixture", systemPrompt: "root", tools: ["agent_delegate"] });
  const named = await createSubAgent({ name: "Selection Named", description: "fixture", systemPrompt: "named", tools: [] });
  const headless = await createSubAgent({ name: "Selection Headless", description: "fixture", systemPrompt: "headless", tools: [] });

  // A BOS chat whose one turn delegates three ways.
  const { run } = await startAssistantRun({
    conversationId: "c-selection",
    agentId: root.id,
    surfaceAgents: [{ id: "selection-surface", windowId: "w1", name: "Selection Surface", description: "fixture", systemPrompt: "surface", toolNames: [] }],
    message: script([
      {
        tools: [
          { name: "agent_delegate", args: { agent: named.id, task: DONE } },
          { name: "agent_delegate", args: { ephemeralName: "Selection Ephemeral", ephemeralType: "local", ephemeralSystemPrompt: "eph", task: DONE } },
          { name: "agent_delegate", args: { agent: "selection-surface", task: DONE } },
        ],
      },
      { text: "done" },
    ]),
  });
  await run.done;

  // The probe item's own conversation (an in-process starter; 059 adds the store).
  const appConversation = `app.${PROBE_ITEM}.${randomUUID()}`;
  const app = await startAssistantRun({ conversationId: appConversation, agentId: root.id, message: DONE });
  await app.run.done;

  // A headless run.
  const result = await runSubAgent(headless, DONE);
  if (result.error) throw new Error(`headless run failed: ${result.error}`);
  return { root: root.id, named: named.id, appConversation };
}

const bySet = (calls: Call[]) => Object.fromEntries(Object.keys(PROBES).map((set) => [set, calls.filter((c) => c.set === set)]));

test("each set runs in exactly the runs its scope names — 0 out-of-scope calls (SC-001)", async () => {
  await runEverything();
  const calls = bySet(g.__hookSelectionCalls!);
  expect(Object.fromEntries(Object.entries(calls).map(([set, c]) => [set, c.map((x) => x.runKind)]))).toEqual({
    unscoped: ["chat"],
    "self-chat": ["chat"],
    "any-named": ["named-delegation"],
    "bos-ephemeral": ["ephemeral-delegation"],
    "bos-surface": ["surface-delegation"],
    "bos-headless": ["headless"],
  });
});

test("the context names the owner, the run kind and — in a named delegation — the delegated agent (FR-008)", async () => {
  const { root, named, appConversation } = await runEverything();
  const calls = bySet(g.__hookSelectionCalls!);

  expect(calls.unscoped[0]).toEqual({ set: "unscoped", runKind: "chat", owner: "bos", agentId: root, conversationId: "c-selection" });
  expect(calls["self-chat"][0]).toEqual({ set: "self-chat", runKind: "chat", owner: { item: PROBE_ITEM }, agentId: root, conversationId: appConversation });
  // A delegation runs inside its parent's conversation; hooks are told the agent it delegated to.
  expect(calls["any-named"][0]).toEqual({ set: "any-named", runKind: "named-delegation", owner: "bos", agentId: named, conversationId: "c-selection" });
  // An ephemeral or surface agent has no persisted id: the parent's.
  expect(calls["bos-ephemeral"][0]).toMatchObject({ runKind: "ephemeral-delegation", agentId: root, conversationId: "c-selection" });
  expect(calls["bos-surface"][0]).toMatchObject({ runKind: "surface-delegation", agentId: root, conversationId: "c-selection" });
  expect(calls["bos-headless"][0]).toMatchObject({ runKind: "headless", owner: "bos" });
});
