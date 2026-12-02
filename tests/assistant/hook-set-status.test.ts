// Settings → Hooks says what went wrong: each hook set's most recent failure,
// and what the set is — where it came from, which hooks it has, where it
// applies (spec 057 FR-010, AS3.1; design §3.6, §8 row 15).
//
//   npm run test:unit -- tests/assistant/hook-set-status.test.ts
//
// A hook that failed was logged (`assistant.hooks`) and nothing else: the page
// that switches hooks on and off had no way to say that one of them had been
// throwing on every tool call. `PluginStatus.error` existed and was never set.
// The failure is kept in memory, per process — the most recent one per set; a
// restart clears it (clarified).

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { freshModule } from "../services/_fresh-module";
import { installOwnItem, resetItemPlugins } from "../apps/_item-fixture";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { runHook } from "../../src/lib/assistant/hooks";
import { reportHookFailure } from "../../src/lib/assistant/run-hooks";
import { getPlugin } from "../../src/lib/plugins/registry";
import { GET } from "../../src/app/api/plugins/route";
import type { PluginStatus } from "../../src/lib/plugins/types";

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
let seq = 0;

test.beforeEach(() => {
  env = useTestDataDir("hook-set-status");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
});

test.afterEach(async () => {
  await resetItemPlugins();
  delete (globalThis as Record<string, unknown>).__bosHookSetLastErrors;
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

/** An item whose hook set `watch` breaks on every tool call. */
async function brokenWatcher(scope?: string): Promise<{ itemId: string; setId: string }> {
  const itemId = `status-item-${process.pid}-${++seq}`;
  await installOwnItem({
    id: itemId,
    name: "Status Probe",
    plugin: `
  sdk.registerHooks({
    id: "watch",
    name: "Watcher",
    ${scope ? `scope: ${scope},` : ""}
    hooks: { afterToolCall: async () => { const card = undefined; return card.name; } },
  });
  return { activate: async () => {} };`,
  });
  return { itemId, setId: `${itemId}:watch` };
}

/** One chat turn whose model calls one tool, so every afterToolCall runs. */
async function chatWithOneToolCall(conversationId: string): Promise<void> {
  const agent = await createSubAgent({ name: "Status Probe Agent", description: "fixture", systemPrompt: "fixture", tools: [] });
  const script = { turns: [{ text: "calling", tools: [{ name: "missing_probe_tool", args: {} }] }, { text: "done" }] };
  const { run } = await startAssistantRun({ conversationId, agentId: agent.id, message: `@@e2e ${JSON.stringify(script)}` });
  await run.done;
}

async function statuses(): Promise<PluginStatus[]> {
  const res = await GET();
  expect(res.status).toBe(200);
  return ((await res.json()) as { plugins: PluginStatus[] }).plugins;
}

test("a hook that throws in a run is the set's last error — what, the cause by name, and when", async () => {
  const { setId } = await brokenWatcher();
  const before = Date.now();
  await chatWithOneToolCall("c-hook-status");

  const row = (await statuses()).find((p) => p.id === setId);
  expect(row?.lastError).toMatchObject({ what: "afterToolCall failed" });
  expect(row?.lastError?.cause).toMatch(/^TypeError: Cannot read properties of undefined/);
  expect(row?.lastError?.at).toBeGreaterThanOrEqual(before);

  const other = freshModule<typeof import("../../src/lib/plugins/status")>(require.resolve("../../src/lib/plugins/status"));
  expect(other.lastErrorOf(setId)).toEqual(row?.lastError);
});

test("a hook that times out, and one that fails after its timeout, are recorded as such", async () => {
  const { setId } = await brokenWatcher();
  const set = { id: setId, hooks: {}, limitMs: 20 };

  await runHook(set, "afterRun", () => new Promise<never>(() => undefined), reportHookFailure);
  expect((await statuses()).find((p) => p.id === setId)?.lastError).toMatchObject({ what: "afterRun timed out after 20 ms" });

  let fail: (e: Error) => void = () => undefined;
  await runHook(set, "onRunFinished", () => new Promise<never>((_, reject) => (fail = reject)), reportHookFailure);
  fail(new RangeError("too late"));
  await new Promise((resolve) => setImmediate(resolve));
  expect((await statuses()).find((p) => p.id === setId)?.lastError).toMatchObject({
    what: "onRunFinished failed after its 20 ms timeout",
    cause: "RangeError: too late",
  });
});

test("a failure that arrives after its set is gone is logged, and gives the page nothing", async () => {
  const { itemId, setId } = await brokenWatcher();
  let fail: (e: Error) => void = () => undefined;
  await runHook({ id: setId, hooks: {}, limitMs: 20 }, "afterRun", () => new Promise<never>((_, reject) => (fail = reject)), reportHookFailure);
  await resetItemPlugins();
  expect(getPlugin(setId)).toBeUndefined();
  fail(new Error("after the uninstall"));
  await new Promise((resolve) => setImmediate(resolve));

  await installOwnItem({ id: itemId, name: "Status Probe", plugin: `sdk.registerHooks({ id: "watch", hooks: { afterRun: async (r) => r } }); return { activate: async () => {} };` });
  expect((await statuses()).find((p) => p.id === setId)?.lastError).toBeUndefined();
});

test("after a restart there is no last error", async () => {
  const { setId } = await brokenWatcher();
  await chatWithOneToolCall("c-hook-status-restart");
  delete (globalThis as Record<string, unknown>).__bosHookSetLastErrors;
  expect((await statuses()).find((p) => p.id === setId)?.lastError).toBeUndefined();
});

test("each set says where it came from, which hooks it has, and where it applies", async () => {
  const { itemId, setId } = await brokenWatcher(`{ owners: ["self"], runKinds: ["chat", "headless"] }`);
  const rows = await statuses();

  expect(rows.find((p) => p.id === setId)).toMatchObject({
    source: { kind: "item", itemId, itemName: "Status Probe" },
    hookPoints: ["afterToolCall"],
    scope: { owners: [{ item: itemId }], runKinds: ["chat", "headless"] },
    ownerNames: { [itemId]: "Status Probe" },
  });
  expect(rows.find((p) => p.id === "bos-self-heal")).toMatchObject({
    source: { kind: "builtin" },
    hookPoints: ["afterToolCall", "onError"],
    scope: { owners: ["bos"], runKinds: ["chat"], reason: expect.stringContaining("headless") },
  });
  expect(rows.find((p) => p.id === "bos-memory")).toMatchObject({ source: { kind: "builtin" }, hookPoints: [], scope: { owners: ["bos"], runKinds: ["chat"] } });
  expect(rows.every((p) => !("error" in p))).toBe(true);
});
