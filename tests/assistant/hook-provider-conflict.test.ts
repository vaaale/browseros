// Two sets cannot provide the same thing for one scope
// (060 FR-005, FR-022; design §3.2, §8 row 5).
//
//   npm run test:unit -- tests/assistant/hook-provider-conflict.test.ts
//
// A provider supplies something there is exactly one of — the system prompt,
// the compactor. With two registered for a scope, `composeHooks` would take
// whichever came first in the order Settings → Hooks happens to list them, and
// nothing would say the other existed. That is the quietest possible failure:
// the user installs a second item and their character's prompt is replaced by a
// stranger's, with no error anywhere.
//
// Detected at SELECTION, not at call time, so the message can name both sets —
// at call time only the winner is in hand, and "something else also wanted
// this" is unanswerable.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { selectRunHooks, HookProviderConflictError } from "../../src/lib/assistant/run-hooks";
import { RUN_HOOK_TIMEOUT_MS, type HookSet } from "../../src/lib/assistant/hooks";
import { NEVER_ABORTS } from "./_scoped-hooks";

const provider = (id: string): HookSet => ({
  id,
  limitMs: RUN_HOOK_TIMEOUT_MS,
  hooks: { composeSystemPrompt: async () => `prompt from ${id}` },
});

const contributor = (id: string): HookSet => ({
  id,
  limitMs: RUN_HOOK_TIMEOUT_MS,
  hooks: { extendSystemPrompt: async () => `extra from ${id}` },
});

const req = (perRun: HookSet[]) => ({
  runId: "r1",
  conversationId: "c-conflict",
  agentId: "assistant",
  runKind: "chat" as const,
  perRun,
  signal: NEVER_ABORTS,
});

test("one provider is fine", async () => {
  const { cleanup } = useTestDataDir("conflict-one");
  try {
    const scoped = await selectRunHooks(req([provider("role-play:turn")]));
    expect(await scoped.hooks.composeSystemPrompt!(scoped.context, BLOCKS)).toBe("prompt from role-play:turn");
  } finally {
    await cleanup();
  }
});

test("TWO providers for one scope is an error that names both", async () => {
  const { cleanup } = useTestDataDir("conflict-two");
  try {
    const err = await selectRunHooks(req([provider("role-play:turn"), provider("narrator:prompt")])).catch(
      (e: Error) => e,
    );

    expect(err).toBeInstanceOf(HookProviderConflictError);
    // Both, because naming only the loser or only the winner leaves the user
    // guessing which switch to flip.
    expect((err as Error).message).toContain("role-play:turn");
    expect((err as Error).message).toContain("narrator:prompt");
    expect((err as Error).message).toContain("composeSystemPrompt");
  } finally {
    await cleanup();
  }
});

test("contributors never conflict — several is the normal case", async () => {
  const { cleanup } = useTestDataDir("conflict-contributors");
  try {
    const scoped = await selectRunHooks(req([contributor("a"), contributor("b"), contributor("c")]));
    expect(await scoped.hooks.extendSystemPrompt!(scoped.context)).toContain("extra from a");
    expect(await scoped.hooks.extendSystemPrompt!(scoped.context)).toContain("extra from c");
  } finally {
    await cleanup();
  }
});

test("a conflict carries which hook and which sets, for Settings to show", async () => {
  const { cleanup } = useTestDataDir("conflict-shape");
  try {
    const err = (await selectRunHooks(req([provider("one"), provider("two")])).catch((e) => e)) as HookProviderConflictError;
    expect(err.hook).toBe("composeSystemPrompt");
    expect([...err.setIds].sort()).toEqual(["one", "two"]);
  } finally {
    await cleanup();
  }
});

const BLOCKS = {
  dateTime: "",
  defaultPrompt: "",
  agentPrompt: "",
  memory: "",
  skills: "",
  mcp: "",
  knowledgeBases: "",
  toolGroups: "",
};
