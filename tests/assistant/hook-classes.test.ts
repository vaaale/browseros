// A hook has a CLASS, and the class decides what its failure does
// (060 FR-005, FR-006, FR-014; design §3.2, §8 rows 4, 19).
//
//   npm run test:unit -- tests/assistant/hook-classes.test.ts
//
// `composeHooks` already composed per shape — pipeline for beforeRun,
// concatenate for extendSystemPrompt, first-deny-wins for beforeToolCall, all-run
// for afterToolCall — but the shape was implicit in each branch, and every hook
// was CONTAINED the same way: `contribution()` catches, reports, and returns
// undefined.
//
// That containment is right for a contributor (a missed injection is a smaller
// harm than a dead turn) and right for an observer (an observer that could fail
// a turn is not an observer). It is WRONG for a provider. A provider supplies
// something there is exactly one of — the system prompt, the compactor — so
// swallowing its failure means the model silently receives BOS's default
// instead of the character's, which is AGENTS.md §1.2's worst case: a plausible
// value. A failed turn is better than a turn that quietly became someone else's.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { testHookContext } from "./_scoped-hooks";
import {
  HOOK_CLASSES,
  HOOK_POINTS,
  RUN_HOOK_TIMEOUT_MS,
  composeHooks,
  type HookSet,
  type HookContext,
} from "../../src/lib/assistant/hooks";

const ctx: HookContext = testHookContext({ runId: "r1", conversationId: "c1", agentId: "a1" });
const BLOCKS = {
  dateTime: "now",
  defaultPrompt: "",
  agentPrompt: "",
  memory: "",
  skills: "",
  mcp: "",
  knowledgeBases: "",
  toolGroups: "",
};

const set = (id: string, hooks: HookSet["hooks"]): HookSet => ({ id, hooks, limitMs: RUN_HOOK_TIMEOUT_MS });

test("every hook point has a class — adding one forces the choice", () => {
  for (const point of HOOK_POINTS) {
    expect(HOOK_CLASSES[point], `${point} has no class`).toMatch(/^(preparer|provider|contributor|observer)$/);
  }
  // And nothing is classed that is not a hook point.
  expect(Object.keys(HOOK_CLASSES).sort()).toEqual([...HOOK_POINTS].sort());
});

test("the system prompt is a provider; the observers are observers", () => {
  // 067 ADR-3: every set's prepareTurn runs and its failure fails the run —
  // neither one-per-scope (provider) nor contained (observer).
  expect(HOOK_CLASSES.prepareTurn).toBe("preparer");
  expect(HOOK_CLASSES.composeSystemPrompt).toBe("provider");
  expect(HOOK_CLASSES.afterToolCall).toBe("observer");
  expect(HOOK_CLASSES.onRunFinished).toBe("observer");
  expect(HOOK_CLASSES.onError).toBe("observer");
  expect(HOOK_CLASSES.onSpeechSettled).toBe("observer");
  expect(HOOK_CLASSES.extendSystemPrompt).toBe("contributor");
});

// ── containment, by class ───────────────────────────────────────────────────

test("a PROVIDER's failure fails the turn, and names the set", async () => {
  const hooks = composeHooks([
    set("role-play:turn", {
      composeSystemPrompt: async () => {
        throw new Error("the character sheet could not be read");
      },
    }),
  ]);

  const err = await hooks.composeSystemPrompt!(ctx, BLOCKS).catch((e: Error) => e);
  expect(err, "a provider that throws must not be swallowed").toBeInstanceOf(Error);
  expect((err as Error).message).toContain("role-play:turn");
  expect((err as Error).message).toContain("the character sheet could not be read");
});

test("a CONTRIBUTOR's failure is contained and reported", async () => {
  const reported: string[] = [];
  const hooks = composeHooks(
    [
      set("bad", {
        extendSystemPrompt: async () => {
          throw new Error("nope");
        },
      }),
      set("good", { extendSystemPrompt: async () => "still here" }),
    ],
    (_m, f) => reported.push(`${f.set}:${f.hook}`),
  );

  // The good one still contributes — one bad contributor must not silence the rest.
  expect(await hooks.extendSystemPrompt(ctx)).toBe("still here");
  expect(reported).toContain("bad:extendSystemPrompt");
});

test("an OBSERVER's failure is contained and reported", async () => {
  const reported: string[] = [];
  const hooks = composeHooks(
    [
      set("bad", {
        onRunFinished: async () => {
          throw new Error("nope");
        },
      }),
    ],
    (_m, f) => reported.push(`${f.set}:${f.hook}`),
  );

  await hooks.onRunFinished({ reason: "completed" }, ctx);
  expect(reported).toContain("bad:onRunFinished");
});

test("a speech-settled observer's failure is contained and reported (061)", async () => {
  const reported: string[] = [];
  const heard: string[] = [];
  const hooks = composeHooks(
    [
      set("bad", { onSpeechSettled: async () => { throw new Error("nope"); } }),
      set("good", { onSpeechSettled: async (s) => { heard.push(s.outcome); } }),
    ],
    (_m, f) => reported.push(`${f.set}:${f.hook}`),
  );
  await hooks.onSpeechSettled!({ messageId: "m", outcome: "spoken" }, ctx);
  expect(reported).toContain("bad:onSpeechSettled");
  expect(heard, "one broken observer does not silence the next").toEqual(["spoken"]);
});

// ── exactly one provider ────────────────────────────────────────────────────

test("one provider supplies the whole prompt", async () => {
  const hooks = composeHooks([set("role-play:turn", { composeSystemPrompt: async () => "You are Marisol." })]);
  expect(await hooks.composeSystemPrompt!(ctx, BLOCKS)).toBe("You are Marisol.");
});

test("a provider that DECLINES leaves the default composition", async () => {
  // Absent is "not mine". An empty string is a deliberately empty prompt, and
  // the two must stay distinguishable or "no prompt at all" becomes
  // unexpressible (Clarify).
  const declines = composeHooks([set("x", { composeSystemPrompt: async () => undefined })]);
  expect(await declines.composeSystemPrompt!(ctx, BLOCKS)).toBeUndefined();

  const empty = composeHooks([set("x", { composeSystemPrompt: async () => "" })]);
  expect(await empty.composeSystemPrompt!(ctx, BLOCKS)).toBe("");
});

test("a provider receives BOS's blocks, each a string", async () => {
  let seen: Record<string, unknown> | undefined;
  const hooks = composeHooks([
    set("x", {
      composeSystemPrompt: async (_c, blocks) => {
        seen = blocks as unknown as Record<string, unknown>;
        return "ok";
      },
    }),
  ]);
  await hooks.composeSystemPrompt!(ctx, BLOCKS);
  expect(Object.keys(seen!).sort()).toEqual(Object.keys(BLOCKS).sort());
  for (const [k, v] of Object.entries(seen!)) expect(typeof v, k).toBe("string");
});
