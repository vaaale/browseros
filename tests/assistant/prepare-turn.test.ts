// `prepareTurn`: long work the reply needs done first, once per run, before
// anything composes the prompt (spec 067 FR-002, C-1, US2; design ADR-3 – ADR-5).
//
//   npm run test:unit -- tests/assistant/prepare-turn.test.ts
//
// The reproduction: role-play's recall re-indexes a chat before the reply
// after the embeddings model changed — one embeddings request may take 60 s,
// a long chat several. It ran inside `composeSystemPrompt`, under the item's
// 15 s limit, so it timed out; and it was asked again on every tool step.
//
// Through the product path: installed items (installItem, the real load), runs
// through startAssistantRun, the run's own events, the conversation on disk.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, resetItemPlugins } from "../apps/_item-fixture";
import { startModelStub, writeProvider, type ModelStub } from "../agent/_model-stub";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { runManager, type Run } from "../../src/lib/assistant/run-manager";
import { readConversationFile } from "../../src/lib/assistant/conversation-store";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { limitFor, PREPARE_TURN_CEILING_MS, RUN_HOOK_TIMEOUT_MS, type HookSet } from "../../src/lib/assistant/hooks";
import { PLUGIN_HOOK_TIMEOUT_MS } from "../../src/lib/plugins/registry";
import type { RunEvent } from "../../src/lib/assistant/run-events";

type Probe = {
  log: string[];
  /** What each prepareTurn was handed. */
  prepared: { set: string; lastMessage?: string; generation?: string }[];
  /** Hold a preparation until the test releases it. */
  gate?: Promise<void>;
};
const g = globalThis as unknown as { __067Prep?: Probe };

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
let stub: ModelStub | undefined;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("prepare-turn");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
  g.__067Prep = { log: [], prepared: [] };
});
test.afterEach(async () => {
  await resetItemPlugins();
  await stub?.close();
  stub = undefined;
  delete g.__067Prep;
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

/** An item with one set `turn` whose prepareTurn runs `body` (with `view`,
 *  `ctx`, `p` = the probe in scope) and logs its start and end; its other
 *  hook that composes the prompt logs that it ran. */
async function preparingItem(name: string, body = "", extra = ""): Promise<string> {
  const itemId = `prep-${name}-${process.pid}-${++seq}`;
  await installOwnItem({
    id: itemId,
    plugin: `  return { activate: async () => {
    sdk.registerHooks({ id: "turn", ${extra} hooks: {
      prepareTurn: async (view, ctx) => {
        const p = globalThis.__067Prep;
        p.log.push("prepareTurn:start:" + ${JSON.stringify(name)});
        p.prepared.push({ set: id + ":turn", lastMessage: view.at(-1) && view.at(-1).content, generation: ctx.generation });
        if (p.gate) await p.gate;
        ${body}
        p.log.push("prepareTurn:end:" + ${JSON.stringify(name)});
      },
      // A contributor, not the prompt provider: two items here would be two
      // providers of one prompt, which the selection refuses.
      extendSystemPrompt: async () => { globalThis.__067Prep.log.push("extendSystemPrompt:" + ${JSON.stringify(name)}); return undefined; },
    } });
  } };`,
  });
  return `${itemId}:turn`;
}

const script = (turns: unknown[]) => `@@e2e ${JSON.stringify({ turns })}`;
const DONE = script([{ text: "done" }]);

/** Start a run and put its events into the shared log as they happen. */
async function startLogged(opts: Parameters<typeof startAssistantRun>[0]): Promise<Run> {
  const { run } = await startAssistantRun(opts);
  // The loop runs detached and is at its first await here: no hook has run.
  runManager().subscribe(run, 0, (e) => g.__067Prep!.log.push(`event:${e.type}`));
  return run;
}

const agent = () => createSubAgent({ name: "Prepare Probe", description: "fixture", systemPrompt: "fixture", tools: [] });
const finished = (run: Run) => run.events.find((e): e is Extract<RunEvent, { type: "run_finished" }> => e.type === "run_finished");

test("it runs once per run — not per step — after the user's message is saved, before the prompt and the first step", async () => {
  await preparingItem("a");
  const a = await agent();
  let release!: () => void;
  g.__067Prep!.gate = new Promise((r) => (release = r));
  const message = script([{ text: "calling", tools: [{ name: "missing_probe_tool", args: {} }] }, { text: "done" }]);
  const run = await startLogged({ conversationId: "c-prep-order", agentId: a.id, message });

  // While it prepares, the user's message is on disk, and it was in its view.
  await expect.poll(() => g.__067Prep!.prepared.length).toBe(1);
  const onDisk = await readConversationFile("c-prep-order");
  expect(onDisk?.messages.at(-1)).toMatchObject({ role: "user", content: message });
  expect(g.__067Prep!.prepared[0].lastMessage).toBe(message);
  release();
  await run.done;

  expect(finished(run)).toMatchObject({ reason: "completed" });
  const log = g.__067Prep!.log;
  expect(log.filter((l) => l.startsWith("prepareTurn:start"))).toHaveLength(1);
  expect(log.filter((l) => l === "event:step_started")).toHaveLength(2);
  const at = (entry: string) => log.indexOf(entry);
  expect(at("event:message")).toBeLessThan(at("prepareTurn:start:a"));
  expect(at("prepareTurn:end:a")).toBeLessThan(at("extendSystemPrompt:a"));
  expect(at("prepareTurn:end:a")).toBeLessThan(at("event:step_started"));
});

test("two items' preparers both run, one after the other, in set order", async () => {
  const first = await preparingItem("first", "await new Promise((r) => setTimeout(r, 50));");
  const second = await preparingItem("second");
  const a = await agent();
  const run = await startLogged({ conversationId: "c-prep-two", agentId: a.id, message: DONE });
  await run.done;
  expect(finished(run)).toMatchObject({ reason: "completed" });
  expect(g.__067Prep!.log.filter((l) => l.startsWith("prepareTurn"))).toEqual([
    "prepareTurn:start:first",
    "prepareTurn:end:first",
    "prepareTurn:start:second",
    "prepareTurn:end:second",
  ]);
  expect(g.__067Prep!.prepared.map((p) => p.set)).toEqual([first, second]);
});

test("a throw fails the run: no later preparer runs, no model request is made, the user's message stays", async () => {
  delete process.env.BOS_E2E_SCRIPTED;
  stub = await startModelStub([{ text: ["never"] }]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase });
  await preparingItem("broken", 'throw new Error("recall could not search the story — the index is gone");');
  await preparingItem("later");
  const a = await agent();
  const run = await startLogged({ conversationId: "c-prep-throw", agentId: a.id, message: "hello" });
  await run.done;

  expect(finished(run)).toMatchObject({ reason: "error" });
  expect(finished(run)!.error).toContain("recall could not search the story — the index is gone");
  expect(g.__067Prep!.log).not.toContain("prepareTurn:start:later");
  expect(g.__067Prep!.log.some((l) => l.startsWith("extendSystemPrompt"))).toBe(false);
  expect(stub.requests).toHaveLength(0);
  const onDisk = await readConversationFile("c-prep-throw");
  expect(onDisk?.messages.map((m) => m.role)).toEqual(["user"]);
});

test("turn_preparing carries the set at its start, then its progress texts", async () => {
  const set = await preparingItem("progress", 'ctx.progress("re-indexing 1 of 2"); ctx.progress("re-indexing 2 of 2");');
  const a = await agent();
  const run = await startLogged({ conversationId: "c-prep-progress", agentId: a.id, message: DONE });
  await run.done;
  const preparing = run.events.filter((e) => e.type === "turn_preparing").map(({ type, set, text }: Extract<RunEvent, { type: "turn_preparing" }>) => ({ type, set, text }));
  expect(preparing).toEqual([
    { type: "turn_preparing", set, text: undefined },
    { type: "turn_preparing", set, text: "re-indexing 1 of 2" },
    { type: "turn_preparing", set, text: "re-indexing 2 of 2" },
  ]);
  // All before the model turn began.
  const lastPreparing = run.events.findLastIndex((e) => e.type === "turn_preparing");
  expect(lastPreparing).toBeLessThan(run.events.findIndex((e) => e.type === "step_started"));
});

test("a draft and a continue prepare too, and say which they are", async () => {
  await preparingItem("gen");
  const a = await agent();
  const first = await startLogged({ conversationId: "c-prep-gen", agentId: a.id, message: DONE });
  await first.done;

  const cont = await startLogged({ conversationId: "c-prep-gen", agentId: a.id, generation: "continue" });
  await cont.done;
  const draft = await startLogged({ conversationId: "c-prep-gen", agentId: a.id, generation: "draft", instruction: DONE });
  await draft.done;

  expect(g.__067Prep!.prepared.map((p) => p.generation)).toEqual([undefined, "continue", "draft"]);
});

test("a message steered into a running run does not prepare it again", async () => {
  await preparingItem("steer");
  const a = await agent();
  let release!: () => void;
  g.__067Prep!.gate = new Promise((r) => (release = r));
  const run = await startLogged({ conversationId: "c-prep-steer", agentId: a.id, message: DONE });
  await expect.poll(() => g.__067Prep!.prepared.length).toBe(1);

  const steered = await startAssistantRun({ conversationId: "c-prep-steer", agentId: a.id, message: "and one more thing", mode: "steer" });
  expect(steered.steered).toBe(true);
  release();
  await run.done;

  expect(g.__067Prep!.prepared).toHaveLength(1);
});

test("limitFor: an item's prepareTurn without a budget keeps 15 s; BOS's sets 10 s", () => {
  const item: HookSet = { id: "x:turn", hooks: {}, limitMs: PLUGIN_HOOK_TIMEOUT_MS };
  const bos: HookSet = { id: "feature-branch", hooks: {}, limitMs: RUN_HOOK_TIMEOUT_MS };
  expect(limitFor(item, "prepareTurn")).toBe(15_000);
  expect(limitFor(bos, "prepareTurn")).toBe(10_000);
  expect(PREPARE_TURN_CEILING_MS).toBe(600_000);
});

test("a declared budget, not the set's 15 s, governs its prepareTurn — one that never settles fails the run at 300 ms", async () => {
  await preparingItem("slow", "await new Promise(() => undefined);", "budgets: { prepareTurn: 300 },");
  const a = await agent();
  const started = Date.now();
  const run = await startLogged({ conversationId: "c-prep-budget", agentId: a.id, message: DONE });
  await run.done;
  expect(Date.now() - started, "it did not wait the set's 15 s").toBeLessThan(10_000);
  expect(finished(run)).toMatchObject({ reason: "error" });
  expect(finished(run)!.error).toContain("300 ms");
});

test("limitFor answers a set's declared budget for prepareTurn, and its limit for every other point", () => {
  const set: HookSet = { id: "x:turn", hooks: {}, limitMs: PLUGIN_HOOK_TIMEOUT_MS, budgets: { prepareTurn: 300 } };
  expect(limitFor(set, "prepareTurn")).toBe(300);
  expect(limitFor(set, "composeSystemPrompt")).toBe(15_000);
});
