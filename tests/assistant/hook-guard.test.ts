// One hook guard and one composer: every failure, timeout and late failure of a
// hook is reported naming its set, its hook and its limit (055 D-1,
// FR-001/FR-002, SC-001; design §3.1).
//
//   npm run test:unit -- tests/assistant/hook-guard.test.ts
//
// Before: two copies of `guarded()` — src/lib/assistant/hooks.ts (10 s) and
// src/lib/plugins/registry.ts (15 s) — whose timer branch `resolve(undefined)`d:
// a hook that threw was reported, a hook that HUNG was treated as having chosen
// to do nothing. The two were also NESTED: start-run.ts composed the plugin
// pipeline into one RunHooks object and passed it as one set into
// composeHooks, so every plugin hook was guarded twice, the 15 s plugin limit
// could never fire first, and a report never named the plugin.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import {
  PLUGIN_HOOK_TIMEOUT_MS,
  pluginHookSets,
  registerPlugin,
  unregisterPlugin,
  writePluginsConfig,
} from "../../src/lib/plugins/registry";
import {
  RUN_HOOK_TIMEOUT_MS,
  composeHooks,
  globalRunHooks,
  runHook,
  POST_RUN_POINTS,
  unregisterRunHooks,
  type HookContext,
  type HookFailure,
  type HookPoint,
  type HookSet,
  type RunHooks,
} from "../../src/lib/assistant/hooks";
import { registerVoiceModeHook } from "../../src/lib/voice/voice-hook";
import { captureLogs } from "../_capture-logs";
import { testHookContext } from "./_scoped-hooks";
import type { PluginDefinition } from "../../src/lib/plugins/types";


let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;

test.beforeEach(() => {
  env = useTestDataDir("hook-guard");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
});

test.afterEach(async () => {
  await unregisterPlugin("probe-throws");
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

test("a failing plugin hook is reported by the run naming the plugin, the hook and the cause", async () => {
  const probe: PluginDefinition = {
    manifest: { id: "probe-throws", name: "probe-throws", version: "0.0.0", type: "server-plugin", provides: ["extendSystemPrompt"] },
    hooks: {
      extendSystemPrompt: async () => {
        throw new Error("broken");
      },
    },
  };
  registerPlugin(probe);
  await writePluginsConfig({ active: ["probe-throws"], config: {} });
  const agent = await createSubAgent({
    name: "Hook Guard Probe",
    description: "fixture agent for hook reports",
    systemPrompt: "You are a fixture.",
    tools: [],
  });

  const { records } = await captureLogs(async () => {
    const { run } = await startAssistantRun({
      conversationId: "c-hook-guard-naming",
      agentId: agent.id,
      message: '@@e2e {"turns":[{"text":"done"}]}',
    });
    await run.done;
  });

  const report = records.find((r) => r.level === "error" && r.component === "assistant.hooks");
  expect(report?.msg).toBe("hook extendSystemPrompt of probe-throws failed: broken");
  expect(report?.data).toMatchObject({ set: "probe-throws", hook: "extendSystemPrompt", kind: "failed", limitMs: 15_000 });
});

// ── The guard, through the composer startAssistantRun uses ───────────────────

const ctx: HookContext = testHookContext({ runId: "r1", conversationId: "c1", agentId: "a1" });
const CALL = { id: "call-1", name: "tool", arguments: "{}" };
const never = () => new Promise<never>(() => {});

type Sink = { msgs: string[]; failures: HookFailure[]; report: (msg: string, f: HookFailure) => void };
function sink(): Sink {
  const s: Sink = { msgs: [], failures: [], report: (msg, f) => { s.msgs.push(msg); s.failures.push(f); } };
  return s;
}
const probeSet = (hooks: RunHooks): HookSet => ({ id: "probe-set", hooks, limitMs: 20 });

/** Every hook point, invoked once through a composed RunHooks. */
const POINTS: Array<[HookPoint, RunHooks, (h: RunHooks) => Promise<unknown>]> = [
  ["injectContext", { injectContext: never }, (h) => h.injectContext!([], ctx)],
  ["extendSystemPrompt", { extendSystemPrompt: never }, (h) => h.extendSystemPrompt!(ctx)],
  ["beforeToolCall", { beforeToolCall: never }, (h) => h.beforeToolCall!(CALL, ctx)],
  ["afterToolCall", { afterToolCall: never }, (h) => h.afterToolCall!(CALL, "ok", ctx)],
  ["afterRun", { afterRun: never }, (h) => h.afterRun!({ text: "t", toolCalls: [] }, ctx)],
  ["onRunFinished", { onRunFinished: never }, (h) => h.onRunFinished!({ reason: "completed" }, ctx)],
  ["onError", { onError: never }, (h) => h.onError!(new Error("e"), ctx)],
];

for (const [point, hooks, invoke] of POINTS) {
  test(`a ${point} hook that never settles is reported as a timeout, and the composer returns`, async () => {
    const s = sink();
    await invoke(composeHooks([probeSet(hooks)], s.report));
    expect(s.msgs).toEqual([`hook ${point} of probe-set timed out after 20 ms`]);
    expect(s.failures[0]).toMatchObject({ kind: "timed-out", set: "probe-set", hook: point, limitMs: 20 });
  });
}

/** A hook whose promise the TEST settles, after the composer has returned. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("a hook that fails after its timeout is reported again, never as an unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const s = sink();
    const late = deferred<string | undefined>();
    const h = composeHooks([probeSet({ extendSystemPrompt: () => late.promise })], s.report);
    expect(await h.extendSystemPrompt!(ctx)).toBeUndefined();
    late.reject(new Error("late"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(s.msgs).toEqual([
      "hook extendSystemPrompt of probe-set timed out after 20 ms",
      "hook extendSystemPrompt of probe-set failed after its 20 ms timeout: late",
    ]);
    expect(s.failures[1]).toMatchObject({ kind: "failed-after-timeout", cause: expect.objectContaining({ message: "late" }) });
    await new Promise((resolve) => setImmediate(resolve));
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("a hook that succeeds after its timeout is ignored; only the timeout is reported", async () => {
  const s = sink();
  const late = deferred<string | undefined>();
  const h = composeHooks([probeSet({ extendSystemPrompt: () => late.promise })], s.report);
  expect(await h.extendSystemPrompt!(ctx)).toBeUndefined();
  late.resolve("too late");
  await new Promise((resolve) => setImmediate(resolve));
  expect(s.msgs).toEqual(["hook extendSystemPrompt of probe-set timed out after 20 ms"]);
});

test("a hook that throws is reported naming its set, with the error as the cause", async () => {
  const s = sink();
  const broken = new Error("broken");
  const h = composeHooks([probeSet({ extendSystemPrompt: async () => { throw broken; } })], s.report);
  expect(await h.extendSystemPrompt!(ctx)).toBeUndefined();
  expect(s.msgs).toEqual(["hook extendSystemPrompt of probe-set failed: broken"]);
  expect(s.failures[0]).toMatchObject({ kind: "failed", set: "probe-set", cause: broken });
});

test("each composer keeps its limit: run-hook sets 10 s, each plugin 15 s", async () => {
  // registerVoiceModeHook writes the process-global run-hook registry; put it
  // back as it was, so no later file in this worker sees a stray registration.
  const hadVoiceMode = globalRunHooks().some((s) => s.id === "voice-mode");
  registerVoiceModeHook();
  try {
    expect(globalRunHooks().find((s) => s.id === "voice-mode")).toMatchObject({ limitMs: RUN_HOOK_TIMEOUT_MS });
  } finally {
    if (!hadVoiceMode) unregisterRunHooks("voice-mode");
  }
  expect(RUN_HOOK_TIMEOUT_MS).toBe(10_000);
  const plugin: PluginDefinition = {
    manifest: { id: "probe-limit", name: "probe-limit", version: "0.0.0", type: "server-plugin", provides: [] },
    hooks: { onRunFinished: async () => undefined },
  };
  expect(pluginHookSets([plugin])).toEqual([{ id: "probe-limit", hooks: plugin.hooks, limitMs: PLUGIN_HOOK_TIMEOUT_MS }]);
  expect(PLUGIN_HOOK_TIMEOUT_MS).toBe(15_000);
});

// ── The run's stop reaches every hook (067 FR-003, ADR-2) ────────────────────
// Before: "hooks get no signal". A provider hook could neither stop when the
// user pressed Stop nor when its own limit passed — its work ran on unobserved
// — and the run waited for it.

/** A hook that waits for its signal and says how it ended. */
function awaitsSignal(seen: { reason?: unknown }) {
  return (signal: AbortSignal) =>
    new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => {
        seen.reason = signal.reason;
        reject(signal.reason);
      });
    });
}

test("the invocation's signal aborts with an AbortError when the run is stopped — at once, nothing reported", async () => {
  const s = sink();
  const run = new AbortController();
  const seen: { reason?: unknown } = {};
  const pending = runHook(probeSet({}), "extendSystemPrompt", awaitsSignal(seen), s.report, run.signal);
  run.abort();
  expect(await pending).toEqual({ ok: false, aborted: true });
  expect((seen.reason as Error).name).toBe("AbortError");
  await new Promise((resolve) => setImmediate(resolve));
  expect(s.msgs).toEqual([]);
});

test("the invocation's signal aborts with a TimeoutError naming the limit when the limit passes", async () => {
  const s = sink();
  const seen: { reason?: unknown } = {};
  const outcome = await runHook(probeSet({}), "extendSystemPrompt", awaitsSignal(seen), s.report, new AbortController().signal);
  expect(outcome).toMatchObject({ ok: false, failure: { kind: "timed-out", limitMs: 20 } });
  expect((seen.reason as Error).name).toBe("TimeoutError");
  expect((seen.reason as Error).message).toBe("hook extendSystemPrompt of probe-set timed out after 20 ms");
  await new Promise((resolve) => setImmediate(resolve));
  // It honoured its signal: the rejection with the signal's own reason is not a second failure.
  expect(s.msgs).toEqual(["hook extendSystemPrompt of probe-set timed out after 20 ms"]);
});

test("a hook that ignores the stop and then resolves is reported as ignoring it; one that rejects with AbortError is not", async () => {
  const s = sink();
  const ignores = deferred<string>();
  const honours = deferred<string>();
  const run = new AbortController();
  const a = runHook({ ...probeSet({}), limitMs: 5_000 }, "prepareTurn", () => ignores.promise, s.report, run.signal);
  const b = runHook({ ...probeSet({}), id: "honours", limitMs: 5_000 }, "prepareTurn", () => honours.promise, s.report, run.signal);
  run.abort();
  expect(await a).toEqual({ ok: false, aborted: true });
  expect(await b).toEqual({ ok: false, aborted: true });
  ignores.resolve("done anyway");
  honours.reject(new DOMException("the run was stopped", "AbortError"));
  await new Promise((resolve) => setImmediate(resolve));
  expect(s.msgs).toEqual(["hook prepareTurn of probe-set settled after the run was stopped — it does not honour ctx.signal"]);
  expect(s.failures).toEqual([expect.objectContaining({ kind: "ignored-stop", set: "probe-set", hook: "prepareTurn" })]);
});

test("a run already stopped calls no further in-run hook", async () => {
  const s = sink();
  const run = new AbortController();
  run.abort();
  let called = false;
  const outcome = await runHook(probeSet({}), "injectContext", async () => {
    called = true;
    return [];
  }, s.report, run.signal);
  expect(outcome).toEqual({ ok: false, aborted: true });
  expect(called).toBe(false);
});

test("the after-run points ignore the run's stop: onRunFinished of a stopped run gets a live signal", async () => {
  expect([...POST_RUN_POINTS].sort()).toEqual(["onRunFinished", "onSpeechSettled"]);
  const run = new AbortController();
  run.abort();
  for (const point of POST_RUN_POINTS) {
    let aborted: boolean | undefined;
    const outcome = await runHook(probeSet({}), point, async (signal) => {
      aborted = signal.aborted;
      return "ran";
    }, undefined, run.signal);
    expect(outcome, point).toEqual({ ok: true, value: "ran" });
    expect(aborted, point).toBe(false);
  }
});
