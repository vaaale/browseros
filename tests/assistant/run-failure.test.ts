// A run failed by a hook says who failed, as fields — so an app can show the
// cause in its own words (spec 067 FR-004, US3; design ADR-6, A-2).
//
//   npm run test:unit -- tests/assistant/run-failure.test.ts
//
// The reproduction: `run_finished` carried `error: string` only, built by
// `HookProviderFailedError` as "hook <point> of <set> failed: <cause>". Role-
// play's Send ("Send: recall could not search the story — …", its mockup-r4
// screen 4) could only get its own message back by parsing core's sentence.
// A timeout read "hook X of Y failed: timed-out" — no limit, wrong verb (A-2).
//
// Through the product path: an installed item's set (or an in-process
// starter's per-run set, for a limit short enough to wait for), runs through
// startAssistantRun, the run's events, the run manager's record for a viewer
// that attaches late.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, resetItemPlugins } from "../apps/_item-fixture";
import { startModelStub, writeProvider, type ModelStub } from "../agent/_model-stub";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { runManager, type Run } from "../../src/lib/assistant/run-manager";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { runAgentLoop } from "../../src/lib/assistant/agent-loop";
import { composeHooks, RUN_HOOK_TIMEOUT_MS, type HookSet } from "../../src/lib/assistant/hooks";
import type { RunEvent, RunEventInput } from "../../src/lib/assistant/run-events";
import { gateGranting } from "./_gate";
import { testHookContext } from "./_scoped-hooks";

const g = globalThis as unknown as { __067Finished?: unknown[] };

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
let stub: ModelStub | undefined;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("run-failure");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
  g.__067Finished = [];
});
test.afterEach(async () => {
  await resetItemPlugins();
  await stub?.close();
  stub = undefined;
  delete g.__067Finished;
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

const CAUSE = "recall could not search the story — the embeddings server answered 503";

async function itemWith(hooks: string): Promise<string> {
  const itemId = `failure-item-${process.pid}-${++seq}`;
  await installOwnItem({
    id: itemId,
    plugin: `  return { activate: async () => {
    sdk.registerHooks({ id: "turn", hooks: { ${hooks},
      onRunFinished: async (summary) => { globalThis.__067Finished.push(summary); },
    } });
  } };`,
  });
  return `${itemId}:turn`;
}

async function run(message = '@@e2e {"turns":[{"text":"done"}]}', hooks?: HookSet[]): Promise<Run> {
  const agent = await createSubAgent({ name: "Failure Probe", description: "fixture", systemPrompt: "fixture", tools: [] });
  const { run } = await startAssistantRun({ conversationId: `c-failure-${++seq}`, agentId: agent.id, message, ...(hooks ? { hooks } : {}) });
  await run.done;
  return run;
}

const finishedOf = (r: Run) => r.events.find((e): e is Extract<RunEvent, { type: "run_finished" }> => e.type === "run_finished")!;

for (const hook of ["prepareTurn", "composeSystemPrompt"] as const) {
  test(`a throwing ${hook}: run_finished names the set, the hook and the cause verbatim, beside the same error sentence`, async () => {
    const signature = hook === "prepareTurn" ? "async (view, ctx)" : "async (ctx, blocks)";
    const set = await itemWith(`${hook}: ${signature} => { throw new Error(${JSON.stringify(CAUSE)}); }`);
    const r = await run();
    const finished = finishedOf(r);
    expect(finished.reason).toBe("error");
    expect(finished.failure).toEqual({ kind: "hook", set, hook, cause: CAUSE });
    expect(finished.error).toBe(`hook ${hook} of ${set} failed: ${CAUSE}`);
    // The item's own observer can tell too.
    expect(g.__067Finished).toEqual([expect.objectContaining({ reason: "error", failure: { kind: "hook", set, hook, cause: CAUSE } })]);
    // A viewer that attaches after the run replays the same event, and the
    // run keeps the failure for whoever asks.
    expect(runManager().get(r.id)?.failure).toEqual(finished.failure);
    const replayed: RunEvent[] = [];
    runManager().subscribe(r, 0, (e) => replayed.push(e));
    expect(replayed.find((e) => e.type === "run_finished")).toMatchObject({ failure: finished.failure });
  });
}

test("a hook that gives no answer in time: timedOutAfterMs, and the error says it timed out after its limit (A-2)", async () => {
  const never: HookSet = { id: "probe:slow", limitMs: 200, hooks: { composeSystemPrompt: () => new Promise<never>(() => undefined) } };
  const r = await run(undefined, [never]);
  const finished = finishedOf(r);
  expect(finished.reason).toBe("error");
  expect(finished.failure).toEqual({ kind: "hook", set: "probe:slow", hook: "composeSystemPrompt", cause: "no answer within 200 ms", timedOutAfterMs: 200 });
  expect(finished.error).toBe("hook composeSystemPrompt of probe:slow timed out after 200 ms");
});

test("a prepareTurn that outlives its declared budget: timedOutAfterMs is the budget", async () => {
  const itemId = `failure-budget-${process.pid}-${++seq}`;
  await installOwnItem({
    id: itemId,
    plugin: `  return { activate: async () => {
    sdk.registerHooks({ id: "slow", budgets: { prepareTurn: 300 }, hooks: { prepareTurn: async () => new Promise(() => undefined) } });
  } };`,
  });
  const r = await run();
  expect(finishedOf(r).failure).toEqual({ kind: "hook", set: `${itemId}:slow`, hook: "prepareTurn", cause: "no answer within 300 ms", timedOutAfterMs: 300 });
  expect(finishedOf(r).error).toBe(`hook prepareTurn of ${itemId}:slow timed out after 300 ms`);
});

test("a model error is no hook failure: its run_finished has no failure", async () => {
  delete process.env.BOS_E2E_SCRIPTED;
  // A 400: the SDK does not retry it, so the failure is the model's, at once.
  stub = await startModelStub(() => ({ raw: { status: 400, contentType: "application/json", body: '{"error":{"message":"the model fell over"}}' } }));
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase });
  const r = await run("hello");
  const finished = finishedOf(r);
  expect(finished.reason).toBe("error");
  expect(finished.failure).toBeUndefined();
});

test("the compactor failing inside the model turn fails the run with the same fields", async () => {
  // BOS's default compactor is what remains when an item's fails; when IT
  // fails, the turn fails — inside the model call, where compaction runs.
  const broken: HookSet = {
    id: "bos-compactor",
    limitMs: RUN_HOOK_TIMEOUT_MS,
    defaults: ["compact"],
    hooks: { compact: async () => { throw new Error("the summary could not be written"); } },
  };
  const events: RunEventInput[] = [];
  const result = await runAgentLoop(
    {
      runId: "r1",
      conversationId: "c1",
      agentId: "a1",
      signal: new AbortController().signal,
      emit: (e) => void events.push(e),
      streamTurn: async (o) => {
        await o.compact!({ conversationId: "c1", system: "", messages: o.messages, reservedTokens: 0, draft: false });
        return { text: "never", toolCalls: [] };
      },
      composeSystem: async () => "system",
      tools: {},
      gate: gateGranting({}),
      io: { loadMessages: async () => [], saveMessages: async () => undefined },
      awaitFrontendResult: async () => ({ kind: "cancelled" }),
      maxSteps: 2,
      toolTimeoutMs: 1_000,
      hooks: { hooks: composeHooks([broken]), context: testHookContext(), sets: [broken] },
    },
    { userMessage: { content: "hi" } },
  );
  expect(result).toMatchObject({
    reason: "error",
    failure: { kind: "hook", set: "bos-compactor", hook: "compact", cause: "the summary could not be written" },
  });
});
