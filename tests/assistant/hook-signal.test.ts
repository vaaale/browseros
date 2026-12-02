// Every hook gets the run's stop, and a stopped run ends `cancelled` whatever
// a hook does (spec 067 FR-003, US2 AS-2; design ADR-2, A-3).
//
//   npm run test:unit -- tests/assistant/hook-signal.test.ts
//
// The reproduction: `HookContext` carried no signal ("hooks get no signal",
// hooks.ts `runHook`). A Stop during a hook waited for it to finish — up to
// its 15 s limit — and when the hook then failed, the loop's catch
// (`agent-loop.ts:875-877`) ended the stopped run `error` and called `onError`.
//
// Through the product path: an installed item's hook set, a run through
// startAssistantRun, the stop through POST /api/assistant/runs/[runId]/cancel,
// the set's last error through GET /api/plugins.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, resetItemPlugins } from "../apps/_item-fixture";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { POST as cancelRoute } from "../../src/app/api/assistant/runs/[runId]/cancel/route";
import { GET as pluginsRoute } from "../../src/app/api/plugins/route";
import type { Run } from "../../src/lib/assistant/run-manager";
import type { PluginStatus } from "../../src/lib/plugins/types";

type Probe = {
  entered: string[];
  ended: Record<string, string>;
  onError: string[];
  finishedSignalAborted?: boolean;
  lateSettled?: boolean;
};
const g = globalThis as unknown as { __067Signal?: Probe };

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("hook-signal");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
  g.__067Signal = { entered: [], ended: {}, onError: [] };
});
test.afterEach(async () => {
  await resetItemPlugins();
  delete g.__067Signal;
  delete (globalThis as Record<string, unknown>).__bosHookSetLastErrors;
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

/** A hook body that waits for ctx.signal and records how it ended. */
const awaitSignal = (hook: string) => `{
  const p = globalThis.__067Signal;
  p.entered.push(${JSON.stringify(hook)});
  await new Promise((_, reject) => ctx.signal.addEventListener("abort", () => {
    p.ended[${JSON.stringify(hook)}] = ctx.signal.reason && ctx.signal.reason.name;
    reject(ctx.signal.reason);
  }));
}`;

const observers = `
  onError: async (error, ctx) => { globalThis.__067Signal.onError.push(error.message); },
  onRunFinished: async (summary, ctx) => { globalThis.__067Signal.finishedSignalAborted = ctx.signal.aborted; },`;

async function installItem(hooks: string): Promise<{ itemId: string; setId: string }> {
  const itemId = `signal-item-${process.pid}-${++seq}`;
  await installOwnItem({
    id: itemId,
    plugin: `  return { activate: async () => {
    sdk.registerHooks({ id: "turn", hooks: { ${hooks} ${observers} } });
  } };`,
  });
  return { itemId, setId: `${itemId}:turn` };
}

async function start(conversationId: string): Promise<Run> {
  const agent = await createSubAgent({ name: "Signal Probe", description: "fixture", systemPrompt: "fixture", tools: [] });
  const { run } = await startAssistantRun({ conversationId, agentId: agent.id, message: '@@e2e {"turns":[{"text":"done"}]}' });
  return run;
}

async function stop(run: Run): Promise<void> {
  const res = await cancelRoute(new NextRequest(`http://bos.local/api/assistant/runs/${run.id}/cancel`, { method: "POST" }), {
    params: Promise.resolve({ runId: run.id }),
  });
  expect(res.status).toBe(200);
}

const finishedOf = (run: Run) => run.events.find((e) => e.type === "run_finished");

for (const hook of ["prepareTurn", "composeSystemPrompt", "injectContext"] as const) {
  test(`a ${hook} that awaits ctx.signal sees it abort on Stop; the run ends cancelled, not failed, and onError is not called`, async () => {
    const signature = hook === "composeSystemPrompt" ? "async (ctx, blocks)" : "async (view, ctx)";
    // (prepareTurn and injectContext both take the view first.)
    await installItem(`${hook}: ${signature} => ${awaitSignal(hook)},`);
    const run = await start(`c-signal-${hook}`);
    await expect.poll(() => g.__067Signal!.entered).toContain(hook);

    await stop(run);
    await run.done;

    expect(g.__067Signal!.ended[hook]).toBe("AbortError");
    expect(finishedOf(run)).toMatchObject({ type: "run_finished", reason: "cancelled" });
    expect((finishedOf(run) as { error?: string }).error).toBeUndefined();
    expect(g.__067Signal!.onError).toEqual([]);
    // After the run, the observer's signal is its own — not the stopped run's.
    expect(g.__067Signal!.finishedSignalAborted).toBe(false);
  });
}

test("a hook that ignores the stop cannot hold the run, and Settings → Hooks says it ignored it", async () => {
  const { setId } = await installItem(`composeSystemPrompt: async (ctx, blocks) => {
    globalThis.__067Signal.entered.push("composeSystemPrompt");
    await new Promise((resolve) => setTimeout(resolve, 2000));
    globalThis.__067Signal.lateSettled = true;
    return "too late";
  },`);
  const run = await start("c-signal-ignores");
  await expect.poll(() => g.__067Signal!.entered).toContain("composeSystemPrompt");

  await stop(run);
  await run.done;
  // The run is over before the hook settled.
  expect(finishedOf(run)).toMatchObject({ reason: "cancelled" });
  expect(g.__067Signal!.lateSettled).toBeUndefined();

  await expect.poll(() => g.__067Signal!.lateSettled, { timeout: 5_000 }).toBe(true);
  await expect
    .poll(async () => {
      const res = await pluginsRoute();
      const { plugins } = (await res.json()) as { plugins: PluginStatus[] };
      return plugins.find((p) => p.id === setId)?.lastError?.what;
    })
    .toBe("composeSystemPrompt settled after the run was stopped — it does not honour ctx.signal");
});
