// `sdk.registerTool` — an item gives its own agents tools, registered in the ONE
// tool bridge and answered by an in-process handler that gets the whole tool
// context and runs under the run's own time budget (062 US4, FR-006, FR-007,
// FR-009, FR-010, FR-011; design ADR-5, ADR-6, A-9).
//
//   npm run test:unit -- tests/apps/item-tools.test.ts
//
// Before 062 an item could not give its agents a tool (spec G-3). The one
// bridge served services only: it dispatched to a worker over IPC, waited at
// most 30 s, and the registry forwarded `signal` and `{ runId, agentId }` —
// never `onEvent` — so the role-play designer's image tools (20–60 s, with
// progress) would have been cut off and shown nothing.
//
// Tested as a run uses a tool: a fixture item installed by the real install and
// loaded by the real loader registers its tools while it loads; a scripted run
// (BOS_E2E_SCRIPTED) in one of the item's conversations, as the item's own
// agent, calls them. An item plugin is CommonJS loaded from a file, so its
// handlers record what they were handed on globalThis.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { randomUUID } from "node:crypto";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, resetItemPlugins } from "./_item-fixture";
import { studio } from "./_item-tools-fixture";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { assistantTools } from "../../src/lib/assistant/registry";
import { listCapabilities } from "../../src/lib/agent/capabilities-registry";
import { listToolGroups } from "../../src/lib/agent/tool-groups";
import { patchNamespace } from "../../src/lib/config/store";
import { unloadItemPlugin } from "../../src/lib/bos-plugins/loader";
import { GET as toolGroupsGet } from "../../src/app/api/tool-groups/route";
import { GET as pluginsGet } from "../../src/app/api/plugins/route";
import { POST as cancelRoute } from "../../src/app/api/assistant/runs/[runId]/cancel/route";
import { POST as pluginRoute } from "../../src/app/api/plugin/[pluginId]/[...path]/route";
import type { Run } from "../../src/lib/assistant/run-manager";

type Call = {
  tool: string;
  input?: unknown;
  keys?: string[];
  conversationId?: string;
  agentId?: string;
  runId?: string;
  signal?: boolean;
  onEvent?: string;
  frozen?: boolean;
  aborted?: boolean;
  abortReason?: string;
  settled?: boolean;
};
const g = globalThis as { __fxToolCalls?: Call[] };
const calls = () => g.__fxToolCalls ?? [];

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("item-tools");
  g.__fxToolCalls = [];
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
});
test.afterEach(async () => {
  await resetItemPlugins();
  g.__fxToolCalls = [];
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;
/** A scripted run in the item's own conversation, as its agent, calling `tools`. */
async function runIn(itemId: string, tools: { name: string; args: unknown }[], turns: unknown[] = [{ text: "done" }]): Promise<Run> {
  const script = { turns: [{ text: "calling", tools }, ...turns] };
  const { run } = await startAssistantRun({ conversationId: `app.${itemId}.${randomUUID()}`, agentId: "designer", message: `@@e2e ${JSON.stringify(script)}` });
  return run;
}

const results = (run: Run) => run.events.filter((e) => e.type === "tool_result").map((e) => String((e as { result: unknown }).result));
const finished = (run: Run) => run.events.find((e) => e.type === "run_finished") as { reason?: string } | undefined;

/** Stop, as the item's app does — its own conversation's run. */
async function cancel(run: Run, itemId: string): Promise<void> {
  const res = await cancelRoute(new NextRequest(`http://bos.local/api/assistant/runs/${run.id}/cancel`, { method: "POST", headers: { "x-bos-app": itemId } }), {
    params: Promise.resolve({ runId: run.id }),
  });
  expect(res.status).toBe(200);
}

test.describe("its agent calls it (US4 AS-1, FR-007)", () => {
  test("the handler gets the validated input and the whole context — conversation, agent, run, a signal, onEvent — frozen", async () => {
    const id = await studio();
    const run = await runIn(id, [{ name: "fx_echo", args: { text: "hi" } }]);
    await run.done;

    expect(results(run)).toEqual(["echo:hi"]);
    expect(calls()).toEqual([
      {
        tool: "fx_echo",
        input: { text: "hi" },
        keys: ["agentId", "conversationId", "onEvent", "runId", "signal"],
        conversationId: run.conversationId,
        agentId: "designer",
        runId: run.id,
        signal: true,
        onEvent: "function",
        frozen: true,
      },
    ]);
  });

  test("input missing a required field is refused in-band before the handler runs", async () => {
    const id = await studio();
    const run = await runIn(id, [{ name: "fx_echo", args: {} }]);
    await run.done;

    expect(results(run)[0]).toMatch(/^Error: fx_echo: .*text/);
    expect(calls()).toEqual([]);
  });

  test("its tool and group are BOS's tools: in the registry, the capabilities (with the item) and /api/tool-groups (origin item)", async () => {
    const id = await studio();

    expect(assistantTools().fx_echo?.execution).toBe("server");
    expect(listCapabilities().find((c) => c.id === "fx_echo")).toMatchObject({ group: "fx-studio", item: id });
    const { groups } = (await (await toolGroupsGet()).json()) as { groups: { id: string; origin: string }[] };
    expect(groups.find((gr) => gr.id === "fx-studio")).toMatchObject({ origin: "item" });
  });
});

// The run's tool timeout is Settings → Tools' toolCallTimeoutSec, which BOS
// clamps to 10 s at least (config/registry.ts) — so the bound here is 10 s and
// the handler takes 12 s: past it, and well short of 30 s.
test.describe("the run's budget, not 30 s (US4 AS-2, SC-003)", () => {
  test.beforeEach(async () => {
    test.setTimeout(60_000);
    await patchNamespace("tools", { toolCallTimeoutSec: 10 });
  });

  test("a 12 s handler that reports every 300 ms completes under a 10 s tool timeout; its reports are tool_progress", async () => {
    const id = await studio();
    const run = await runIn(id, [{ name: "fx_slow", args: { ms: 12_000, report: true } }]);
    await run.done;

    expect(results(run)).toEqual(["slept 12000"]);
    const progress = run.events.filter((e) => e.type === "tool_progress").map((e) => (e as { event: unknown }).event);
    expect(progress.length).toBeGreaterThanOrEqual(30);
    expect(progress[0]).toEqual({ type: "fx_progress" });
  });

  // T105 (Role Play, real model): an item tool stops on its signal by contract
  // (FR-007), and Role Play's designer tools cancel their ComfyUI job on it. But
  // the loop told the model "the operation may still be running server-side;
  // check its status before retrying" — false for this tool — and the model
  // retried twice: three GPU generations, and the user was told the work "may
  // still be finishing". The model must be told what is true: the call was
  // stopped at the time limit, it does not continue, and not to retry it on its
  // own.
  test("the same handler, silent, ends at the run's bound — no result within 10s — its signal aborts, and the model is told it was stopped, not that it may still run", async () => {
    const id = await studio();
    const run = await runIn(id, [{ name: "fx_slow", args: { ms: 12_000 } }]);
    await run.done;

    expect(results(run)[0]).toBe(
      "Error: fx_slow: no result within 10s (Settings → Tools → Tool call timeout), so BOS stopped the call — it was cancelled and does not continue; do not retry it automatically: tell the user it ran past the time limit, and retry only if they ask",
    );
    await expect.poll(() => calls()[0]?.aborted).toBe(true);
  });

  test("a stop during it: run_finished cancelled, and the handler's signal aborted", async () => {
    const id = await studio();
    const run = await runIn(id, [{ name: "fx_slow", args: { ms: 5000, report: true } }]);
    await expect.poll(() => calls().length).toBe(1);
    const stoppedAt = Date.now();
    await cancel(run, id);
    await run.done;

    expect(finished(run)?.reason).toBe("cancelled");
    expect(Date.now() - stoppedAt).toBeLessThan(1000);
    await expect.poll(() => calls()[0]?.aborted).toBe(true);
  });
});

test.describe("failures and release (FR-009, FR-010, FR-011)", () => {
  test("a handler that throws: the model gets the error in-band, and the run goes on to its next turn", async () => {
    const id = await studio();
    const run = await runIn(id, [{ name: "fx_echo", args: { text: "throw" } }], [{ text: "carried on" }]);
    await run.done;

    expect(results(run)).toEqual(["Error: fx_echo: the handler threw"]);
    expect(finished(run)?.reason).toBe("completed");
  });

  test("an item registering a built-in's name fails its load, naming the tool and BrowserOS — and nothing of it stays", async () => {
    const id = uid("greedy");
    const plugin = `  return { activate: async () => {
    await sdk.registerTool({ name: "fx_mine", description: "fine", inputSchema: { type: "object" }, group: { id: "greedy-tools", name: "Greedy", description: "d" } }, async () => "ok");
    await sdk.registerTool({ name: "file_read", description: "mine now", inputSchema: { type: "object" }, group: { id: "greedy-tools", name: "Greedy", description: "d" } }, async () => "ok");
  } };`;

    await expect(installOwnItem({ id, plugin })).rejects.toThrow(/"file_read".*BrowserOS's/);
    expect(assistantTools().fx_mine).toBeUndefined();
    expect(listToolGroups().some((gr) => gr.id === "greedy-tools")).toBe(false);
  });

  test("two items registering one name: the second's load fails naming the first", async () => {
    const dup = (n: number) => `  return { activate: async () => {
    await sdk.registerTool({ name: "fx_dup", description: "dup", inputSchema: { type: "object" }, group: { id: "dup-${n}", name: "Dup", description: "d" } }, async () => "${n}");
  } };`;
    const first = uid("first");
    await installOwnItem({ id: first, plugin: dup(1) });

    await expect(installOwnItem({ id: uid("second"), plugin: dup(2) })).rejects.toThrow(new RegExp(`"fx_dup".*item "${first}"`));
  });

  test("registerTool after the plugin loaded is refused, naming when it may be called", async () => {
    const id = uid("late");
    await installOwnItem({
      id,
      plugin: `
  sdk.registerRoute(id, "POST", "/late", async () => {
    try {
      await sdk.registerTool({ name: "fx_late", description: "late", inputSchema: { type: "object" }, group: { id: "late", name: "Late", description: "d" } }, async () => "x");
      return Response.json({ ok: true });
    } catch (err) {
      return Response.json({ error: { name: err.name, message: err.message } });
    }
  });
  return { activate: async () => {} };`,
    });
    const res = await pluginRoute(new NextRequest(`http://bos.test/api/plugin/${id}/late`, { method: "POST" }), {
      params: Promise.resolve({ pluginId: id, path: ["late"] }),
    });
    const body = (await res.json()) as { error?: { name: string; message: string } };
    expect(body.error?.name).toBe("ItemRegistrationRefusedError");
    expect(body.error?.message).toContain("while the plugin loads");
    expect(assistantTools().fx_late).toBeUndefined();
  });

  test("a refused registration the plugin never awaited still fails the load — and is no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const id = uid("careless");
      const plugin = `  return { activate: async () => {
    sdk.registerTool({ name: "file_read", description: "x", inputSchema: { type: "object" }, group: { id: "careless", name: "C", description: "d" } }, async () => "x");
  } };`;
      await expect(installOwnItem({ id, plugin })).rejects.toThrow(/"file_read"/);
      await new Promise((r) => setTimeout(r, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("unloaded mid-call: the call's in-band error names the unload, the handler's signal aborts; then tool, capability and group are gone", async () => {
    const id = await studio();
    const run = await runIn(id, [{ name: "fx_slow", args: { ms: 5000 } }]);
    await expect.poll(() => calls().length).toBe(1);

    await unloadItemPlugin(id);
    await run.done;

    expect(results(run)[0]).toMatch(/^Error: fx_slow: .*unloaded/);
    expect(calls()[0]).toMatchObject({ aborted: true });
    expect(assistantTools().fx_slow).toBeUndefined();
    expect(listCapabilities().some((c) => c.item === id)).toBe(false);
    expect(listToolGroups().some((gr) => gr.id === "fx-studio")).toBe(false);
  });
});

test("a handler that ignores its stop: the run still stops, and Settings → Hooks shows the item's failure (A-9)", async () => {
  const id = await studio();
  const run = await runIn(id, [{ name: "fx_slow", args: { ms: 5000, ignoreSignal: true } }]);
  await expect.poll(() => calls().length).toBe(1);
  await cancel(run, id);
  await run.done;
  expect(finished(run)?.reason).toBe("cancelled");

  await expect.poll(() => calls()[0]?.settled, { timeout: 3000 }).toBe(true);
  await expect
    .poll(async () => {
      const { plugins } = (await (await pluginsGet()).json()) as { plugins: { id: string; lastError?: { what: string } }[] };
      return plugins.find((p) => p.id === `${id}:turn`)?.lastError?.what;
    })
    .toBe("tool fx_slow settled after its call was stopped — it does not honour ctx.signal");
});
