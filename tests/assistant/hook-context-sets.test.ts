// A hook knows which hook sets serve its run (spec 067 FR-001, C-2, US1;
// design ADR-1).
//
//   npm run test:unit -- tests/assistant/hook-context-sets.test.ts
//
// The reproduction: role-play's recall must be OFF when BOS's standard
// compactor serves the run (the user picked it in Settings → Hooks instead of
// the item's own), and its hooks had no way to know — `HookContext` was
// `{ runId, conversationId, agentId, owner, runKind, generation? }`. The
// selection held the answer (`selectRunHooks` returned `sets` beside the
// context) and never handed it to a hook.
//
// Through the product path: a real item's hook sets (installItem, the real
// load), real runs through their real starters (startAssistantRun, the
// agent_delegate tool, runSubAgent), the switch flipped through
// PATCH /api/plugins — the route Settings → Hooks uses.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, resetItemPlugins } from "../apps/_item-fixture";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { selectRunHooks } from "../../src/lib/assistant/run-hooks";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { runSubAgent } from "../../src/lib/agent/subagents/runner";
import { PATCH } from "../../src/app/api/plugins/route";
import { NEVER_ABORTS } from "./_scoped-hooks";

type Seen = { set: string; hook: string; runKind: string; sets: string[]; frozen: boolean };
const g = globalThis as unknown as { __067SetsSeen?: Seen[] };

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
test.beforeEach(() => {
  env = useTestDataDir("hook-context-sets");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
  g.__067SetsSeen = [];
});
test.afterEach(async () => {
  await resetItemPlugins();
  delete g.__067SetsSeen;
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

const ITEM = "sets-probe";
const SCOPE = { owners: ["bos", "self"], runKinds: ["chat", "named-delegation", "headless"] };

const record = (set: string, hook: string) =>
  `(globalThis.__067SetsSeen ??= []).push({ set: ${JSON.stringify(set)}, hook: ${JSON.stringify(hook)}, runKind: ctx.runKind, sets: [...ctx.sets], frozen: Object.isFrozen(ctx.sets) })`;

// Two sets, as role-play has them: `turn` (its prompt, its injections, its
// preparation) and `memory` (its compactor) — separate, so the compactor can
// be switched off on its own.
const plugin = `  return { activate: async () => {
    sdk.registerHooks({ id: "turn", scope: ${JSON.stringify(SCOPE)}, hooks: {
      prepareTurn: async (view, ctx) => { ${record("turn", "prepareTurn")}; },
      composeSystemPrompt: async (ctx) => { ${record("turn", "composeSystemPrompt")}; return undefined; },
      injectContext: async (view, ctx) => { ${record("turn", "injectContext")}; return []; },
    } });
    sdk.registerHooks({ id: "memory", scope: ${JSON.stringify(SCOPE)}, hooks: {
      compact: async (request, ctx) => { ${record("memory", "compact")}; return undefined; },
    } });
  } };`;

const script = (turns: unknown[]) => `@@e2e ${JSON.stringify({ turns })}`;
const DONE = script([{ text: "done" }]);

async function chat(conversationId: string, agentId: string, message = DONE): Promise<void> {
  const { run } = await startAssistantRun({ conversationId, agentId, message });
  await run.done;
  const finished = run.events.find((e) => e.type === "run_finished");
  expect(finished, "the run finished").toMatchObject({ reason: "completed" });
}

async function switchSet(pluginId: string, active: boolean): Promise<void> {
  const res = await PATCH(
    new NextRequest("http://bos.local/api/plugins", { method: "PATCH", body: JSON.stringify({ pluginId, active }), headers: { "content-type": "application/json" } }),
  );
  expect(res.status, await res.clone().text()).toBe(200);
}

const seen = (hook?: string) => (g.__067SetsSeen ?? []).filter((s) => !hook || s.hook === hook);

test("every hook's ctx.sets names the selection — BOS's compactor and both of the item's sets, in the order they compose", async () => {
  await installOwnItem({ id: ITEM, plugin });
  const agent = await createSubAgent({ name: "Sets Probe", description: "fixture", systemPrompt: "fixture", tools: [] });
  await chat("c-sets", agent.id);

  // What the selection itself kept for this run — the order the sets compose.
  const selection = await selectRunHooks({ runId: "r-check", conversationId: "c-sets", agentId: agent.id, runKind: "chat", signal: NEVER_ABORTS });
  const ids = selection.sets.map((s) => s.id);
  expect(selection.context.sets, "the context is built from the very sets the selection returns").toEqual(ids);
  expect(ids).toEqual(expect.arrayContaining(["bos-compactor", `${ITEM}:turn`, `${ITEM}:memory`]));

  const calls = seen().filter((s) => s.hook !== "compact");
  expect(calls.map((c) => c.hook)).toEqual(expect.arrayContaining(["prepareTurn", "composeSystemPrompt", "injectContext"]));
  for (const c of calls) {
    expect(c.sets, `${c.hook}'s ctx.sets`).toEqual(ids);
    expect(c.frozen, `${c.hook}'s ctx.sets is frozen`).toBe(true);
  }
});

test("switching the item's compactor off in Settings → Hooks: the next run's ctx.sets lacks it and still holds BOS's", async () => {
  await installOwnItem({ id: ITEM, plugin });
  const agent = await createSubAgent({ name: "Sets Probe", description: "fixture", systemPrompt: "fixture", tools: [] });
  await chat("c-sets-switch", agent.id);
  expect(seen("composeSystemPrompt")[0].sets).toContain(`${ITEM}:memory`);

  await switchSet(`${ITEM}:memory`, false);
  g.__067SetsSeen = [];
  await chat("c-sets-switch", agent.id);

  const after = seen("composeSystemPrompt");
  expect(after).toHaveLength(1);
  // What role-play asks: is my compactor among the run's sets? No — BOS's is.
  expect(after[0].sets).not.toContain(`${ITEM}:memory`);
  expect(after[0].sets).toContain(`${ITEM}:turn`);
  expect(after[0].sets).toContain("bos-compactor");
});

test("a named delegation and a headless run see their own selection's ids", async () => {
  await installOwnItem({ id: ITEM, plugin });
  const named = await createSubAgent({ name: "Sets Named", description: "fixture", systemPrompt: "named", tools: [] });
  const root = await createSubAgent({ name: "Sets Root", description: "fixture", systemPrompt: "root", tools: ["agent_delegate"] });
  await chat("c-sets-delegation", root.id, script([{ tools: [{ name: "agent_delegate", args: { agent: named.id, task: DONE } }] }, { text: "done" }]));

  const headless = await createSubAgent({ name: "Sets Headless", description: "fixture", systemPrompt: "headless", tools: [] });
  const result = await runSubAgent(headless, DONE);
  expect(result.error).toBeUndefined();

  for (const runKind of ["named-delegation", "headless"] as const) {
    const call = seen("composeSystemPrompt").find((c) => c.runKind === runKind);
    expect(call, `${runKind} ran the item's prompt hook`).toBeTruthy();
    const conversationId = runKind === "headless" ? "" : "c-sets-delegation";
    const selection = await selectRunHooks({ runId: "r-check", conversationId, agentId: "x", runKind, signal: NEVER_ABORTS });
    expect(call!.sets, runKind).toEqual(selection.sets.map((s) => s.id));
    expect(call!.sets).toContain(`${ITEM}:memory`);
  }
});
