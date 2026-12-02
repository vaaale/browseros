// The compactor is PROVIDED, and BOS's own is the default implementation of
// the same contract (060 FR-021, FR-022, FR-022a; design §3.7, §8 rows 10, 11).
//
//   npm run test:unit -- tests/agent/compaction-provider.test.ts
//
// `model-turn.ts` called `compactChatMessages` directly, so no other compactor
// was reachable at all. The role-play item wants a different one — a scene
// summary reads nothing like a tool-call transcript — but the deeper reason is
// the shape: BOS's compactor is registered as the DEFAULT IMPLEMENTATION of
// the provider rather than sitting behind an `if`.
//
// That distinction is the whole of FR-022a. With an `if`, "the item's
// compactor was uninstalled mid-run" is a rescue path somebody has to
// remember to write and nobody can test the absence of. With a default
// implementation, falling back is simply SELECTING THE DEFAULT AGAIN — the
// same mechanism, one line, and the failure is still reported.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { selectRunHooks } from "../../src/lib/assistant/run-hooks";
import { composeHooks, RUN_HOOK_TIMEOUT_MS, RUN_KINDS, HOOK_CLASSES, type HookSet, type CompactionRequest, type HookContext } from "../../src/lib/assistant/hooks";
import type { ChatMessage } from "../../src/lib/assistant/messages";
import { installConversationOwner } from "../apps/_item-fixture";
import { NEVER_ABORTS, testHookContext } from "../assistant/_scoped-hooks";

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("compaction-provider");
});
test.afterEach(async () => {
  await env.cleanup();
});

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;

const ctx: HookContext = testHookContext({ runId: "r1", conversationId: "c1", agentId: "a1" });
const LONG: ChatMessage[] = [
  { id: "u1", role: "user", content: "one" },
  { id: "a1", role: "assistant", content: "two" },
];
const REQUEST: CompactionRequest = {
  conversationId: "c1",
  system: "s",
  messages: LONG,
  reservedTokens: 0,
  draft: false,
};

const set = (id: string, hooks: HookSet["hooks"], extra: Partial<HookSet> = {}): HookSet => ({
  id,
  hooks,
  limitMs: RUN_HOOK_TIMEOUT_MS,
  ...extra,
});

const bosDefault = (marker: string) =>
  set("bos-compactor", { compact: async () => [{ id: "d", role: "user", content: marker }] }, { defaults: ["compact"] });

test("it is a provider, like the prompt and the run options", () => {
  expect(HOOK_CLASSES.compact).toBe("provider");
});

// ── row 10: selection ───────────────────────────────────────────────────────

test("an item's compactor is used where it applies; BOS's default elsewhere", async () => {
  const theirs = set("role-play:compact", { compact: async () => [{ id: "x", role: "user", content: "A SCENE SO FAR" }] });

  const withItem = composeHooks([bosDefault("BOS"), theirs]);
  expect((await withItem.compact!(REQUEST, ctx))?.[0].content).toBe("A SCENE SO FAR");

  const withoutItem = composeHooks([bosDefault("BOS")]);
  expect((await withoutItem.compact!(REQUEST, ctx))?.[0].content).toBe("BOS");
});

test("the default is NOT a rival provider — registering one is not a conflict", async () => {
  // If it were counted, every run with an item compactor would be refused as
  // a conflict with BOS's own, which is the opposite of the intent.
  const { cleanup } = useTestDataDir("compactor-no-conflict");
  try {
    const scoped = await selectRunHooks({
      runId: "r1",
      conversationId: "c-compact-ok",
      agentId: "a1",
      runKind: "chat",
      perRun: [set("role-play:compact", { compact: async () => LONG })],
      signal: NEVER_ABORTS,
    });
    expect(scoped.sets.map((s) => s.id)).toContain("bos-compactor");
  } finally {
    await cleanup();
  }
});

test("TWO item compactors for one scope is still an error", async () => {
  const { cleanup } = useTestDataDir("compactor-conflict");
  try {
    const err = await selectRunHooks({
      runId: "r1",
      conversationId: "c-compact-clash",
      agentId: "a1",
      runKind: "chat",
      perRun: [set("one", { compact: async () => LONG }), set("two", { compact: async () => LONG })],
      signal: NEVER_ABORTS,
    }).catch((e: Error) => e);

    expect((err as Error).message).toContain("compact");
    expect((err as Error).message).toContain("one");
    expect((err as Error).message).toContain("two");
  } finally {
    await cleanup();
  }
});

test("BOS's compactor is selected for EVERY owner and EVERY run kind", async () => {
  // `model-turn.ts` has no `if` and no direct call: a run whose scope had no
  // compactor would send its transcript uncompacted, silently, and only on
  // long conversations. So the guarantee has to be that the default is always
  // there — including in a delegation, a headless run, and an item's own
  // conversation, none of which the DEFAULT hook scope would have covered.
  const owner = await installConversationOwner(uid("compactor-scope"));
  for (const conversationId of ["c-bos-owned", owner.conversationId()]) {
    for (const runKind of RUN_KINDS) {
      const scoped = await selectRunHooks({ runId: "r1", conversationId, agentId: "a1", runKind, signal: NEVER_ABORTS });
      expect(scoped.sets.map((s) => s.id), `${conversationId} / ${runKind}`).toContain("bos-compactor");
      expect(await scoped.hooks.compact!(REQUEST, { ...ctx, conversationId, runKind })).toBeTruthy();
    }
  }
});

// ── row 11: the uninstall mid-run ───────────────────────────────────────────

test("FR-022a: the item's compactor fails mid-run — the run falls back and finishes", async () => {
  // What an uninstall looks like from inside a run that already selected the
  // item's set: the plugin is gone, so calling its hook throws.
  const reported: string[] = [];
  const gone = set("role-play:compact", {
    compact: async () => {
      throw new Error("item plugin was unloaded");
    },
  });

  const hooks = composeHooks([bosDefault("BOS'S OWN"), gone], (_m, f) => reported.push(`${f.set}:${f.hook}`));
  const out = await hooks.compact!(REQUEST, ctx);

  // Fell back to the DEFAULT — the same contract, selected again.
  expect(out?.[0].content).toBe("BOS'S OWN");
  // And said so. Falling back is not swallowing: a compactor that disappeared
  // mid-run is worth a line in the log even though the run survived it.
  expect(reported).toContain("role-play:compact:compact");
});

test("a compactor that never returns falls back at its limit", async () => {
  const hooks = composeHooks([
    bosDefault("BOS'S OWN"),
    set("hung", { compact: () => new Promise<ChatMessage[]>(() => {}) }, { limitMs: 20 }),
  ]);
  expect((await hooks.compact!(REQUEST, ctx))?.[0].content).toBe("BOS'S OWN");
});

test("with NO default registered, a provider's failure still fails the turn", async () => {
  // The fallback is a property of having a default implementation, not a
  // softening of what a provider is. Nothing registers a default system
  // prompt, so that one is unchanged.
  const hooks = composeHooks([
    set("broken", {
      composeSystemPrompt: async () => {
        throw new Error("nope");
      },
    }),
  ]);
  await expect(
    hooks.composeSystemPrompt!(ctx, {
      dateTime: "",
      defaultPrompt: "",
      agentPrompt: "",
      memory: "",
      skills: "",
      mcp: "",
      knowledgeBases: "",
      toolGroups: "",
    }),
  ).rejects.toThrow(/broken/);
});

test("a compactor that DECLINES leaves the transcript as it stands", async () => {
  // Declining is not failing, here as everywhere: an item's compactor may
  // decide this conversation needs nothing done to it.
  const hooks = composeHooks([set("picky", { compact: async () => undefined })]);
  expect(await hooks.compact!(REQUEST, ctx)).toBeUndefined();
});

// ── A-1 (067): a compactor that DECLINES is served by BOS's ──────────────────
// `provideOne` returned an owner's `undefined` as THE answer whenever a default
// existed, and `model-turn.ts` then sent the transcript uncompacted — while
// the hook's own contract (`hooks.ts`: "Returns the messages to send, or
// `undefined` to decline") and role-play's compactor ("Undefined leaves BOS's
// default") say declining hands the turn to BOS's compactor. Through the
// product path: an installed item's compactor, a real run, the request the
// model stub received.

test("an installed item's compactor that declines: BOS's compactor runs, and the model sees the compacted view", async () => {
  const { installOwnItem, resetItemPlugins } = await import("../apps/_item-fixture");
  const { startModelStub, writeProvider } = await import("./_model-stub");
  const { startAssistantRun } = await import("../../src/lib/assistant/start-run");
  const { createSubAgent } = await import("../../src/lib/agent/subagents/store");
  const { patchPluginConfig } = await import("../../src/lib/plugins/registry");
  const { _resetCompactionConfigCache } = await import("../../src/lib/agent/compaction/config");
  const vfs = await import("../../src/os/vfs");
  const { CHATS_DIR, conversationPath } = await import("../../src/os/chats-dir");

  const stub = await startModelStub(() => ({ text: ["answered"] }));
  try {
    // A small window, so the budget is the compaction config's few thousand tokens.
    writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 512, maxInputTokens: 4096 });
    const itemId = uid("declines");
    await installOwnItem({
      id: itemId,
      plugin: `  return { activate: async () => {
    sdk.registerHooks({ id: "memory", hooks: { compact: async () => { globalThis.__067Declined = true; return undefined; } } });
  } };`,
    });
    // A tool-heavy conversation far over a tiny budget (compaction-toggle.test.ts).
    await patchPluginConfig("bos-compaction", { assumedContextTokens: 4096, keepToolResults: 1 });
    _resetCompactionConfigCache();
    const messages: ChatMessage[] = [];
    for (let i = 0; i < 6; i++) {
      messages.push({ id: `u${i}`, role: "user", content: `question ${i}` });
      messages.push({ id: `a${i}`, role: "assistant", content: "", toolCalls: [{ id: `t${i}`, type: "function", function: { name: "file_read", arguments: "{}" } }] });
      messages.push({ id: `r${i}`, role: "tool", toolCallId: `t${i}`, content: `result ${i} `.repeat(800) });
      messages.push({ id: `f${i}`, role: "assistant", content: `answer ${i}` });
    }
    const conversationId = "c-declining-compactor";
    await vfs.mkdir(CHATS_DIR);
    await vfs.writeText(conversationPath(conversationId), JSON.stringify({ id: conversationId, messages }));

    const agent = await createSubAgent({ name: "Decline Probe", description: "fixture", systemPrompt: "fixture", tools: [] });
    const { run } = await startAssistantRun({ conversationId, agentId: agent.id, message: "now answer" });
    await run.done;

    expect((globalThis as Record<string, unknown>).__067Declined).toBe(true);
    const reply = stub.requests.filter((r) => JSON.stringify(r.body).includes("now answer")).at(-1);
    expect(reply, "the model was asked").toBeTruthy();
    // BOS's compactor cleared the old tool results: the model never saw them whole.
    expect(JSON.stringify(reply!.body)).not.toContain("result 0 result 0");
    await resetItemPlugins();
  } finally {
    delete (globalThis as Record<string, unknown>).__067Declined;
    _resetCompactionConfigCache();
    await stub.close();
  }
});
