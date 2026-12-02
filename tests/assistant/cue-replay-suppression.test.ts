// A set may declare cues that are not replayed to the model — while the
// transcript keeps every one of them (060 FR-020; design §3.8, §8 row 9).
//
//   npm run test:unit -- tests/assistant/cue-replay-suppression.test.ts
//
// 054 feeds an assistant reply back to the model with its speech cues inline,
// so the model's habits stay consistent turn to turn. That is right for
// delivery cues. It is wrong for an engine's own bookkeeping cues: the model
// wrote `[[state:angry]]` because the engine asked it to, the engine consumed
// it, and replaying it teaches the model that writing more of them is what
// this conversation is made of.
//
// DECLARATIVE, not a hook. There is nothing to decide per turn, and a hook
// would invite one that decides differently each time — which is a transcript
// that reads differently on every replay, for no reason a reader could see.
//
// And a VIEW, not an edit: the stored message keeps its cues, so switching the
// set off restores them with no migration and no lost data. That is the
// property worth protecting here — a "suppression" that edited the transcript
// would be irreversible the moment it ran once.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { runAgentLoop, type AgentLoopDeps } from "../../src/lib/assistant/agent-loop";
import { composeHooks, suppressedCueNames, RUN_HOOK_TIMEOUT_MS, type HookSet, type ScopedHooks } from "../../src/lib/assistant/hooks";
import type { ChatMessage } from "../../src/lib/assistant/messages";
import { gateGranting } from "./_gate";
import { testHookContext } from "./_scoped-hooks";

const set = (id: string, cueReplay?: { suppress: string[] }): HookSet => ({
  id,
  hooks: {},
  limitMs: RUN_HOOK_TIMEOUT_MS,
  ...(cueReplay ? { cueReplay } : {}),
});

/** An earlier reply carrying both an engine cue and a delivery cue. */
const EARLIER: ChatMessage = {
  id: "a1",
  role: "assistant",
  content: "I am fine.",
  cues: [
    { at: 0, name: "state", value: "angry" },
    { at: 0, name: "delivery", value: "warm" },
  ],
};

interface Seen {
  /** What the model was shown, per turn. */
  turns: ChatMessage[][];
  stored: ChatMessage[];
}

async function loop(sets: HookSet[], opts?: { steps?: number }): Promise<Seen> {
  const turns: ChatMessage[][] = [];
  const store: ChatMessage[] = [EARLIER];
  const steps = opts?.steps ?? 1;
  const scoped: ScopedHooks = {
    hooks: composeHooks(sets),
    context: testHookContext({ runId: "r1", conversationId: "c1", agentId: "a1" }),
    sets,
  };
  const deps: AgentLoopDeps = {
    runId: "r1",
    conversationId: "c1",
    agentId: "a1",
    signal: new AbortController().signal,
    emit: () => undefined,
    streamTurn: async (o) => {
      turns.push(o.messages);
      // A tool call is what makes a SECOND turn happen: a reply with none
      // ends the loop, so a multi-step fixture has to actually call something.
      if (turns.length < steps) return { text: "[[state:calm]] thinking", toolCalls: [{ id: `c${turns.length}`, name: "noop", arguments: "{}" }] };
      return { text: "[[state:calm]] done", toolCalls: [] };
    },
    composeSystem: async () => "SYSTEM",
    tools: {
      noop: {
        name: "noop",
        description: "does nothing",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ content: "ok" }),
      } as unknown as AgentLoopDeps["tools"][string],
    },
    gate: gateGranting(["noop"]),
    io: {
      loadMessages: async () => [...store],
      saveMessages: async (m) => void store.splice(0, store.length, ...m),
    },
    awaitFrontendResult: async () => ({ kind: "timeout" }),
    maxSteps: 3,
    toolTimeoutMs: 1000,
    hooks: scoped,
  };
  await runAgentLoop(deps, { userMessage: { content: "how are you" } });
  return { turns, stored: store };
}

const shownToModel = (s: Seen) => JSON.stringify(s.turns[0]);

test("a suppressed cue is absent from the model's view", async () => {
  const s = await loop([set("role-play:turn", { suppress: ["state"] })]);
  expect(shownToModel(s)).not.toContain("state");
});

test("…and the OTHER cues still reach it", async () => {
  // Suppression names cues; it does not turn cue replay off. An engine that
  // hides its bookkeeping must not cost the model its delivery habits.
  const s = await loop([set("role-play:turn", { suppress: ["state"] })]);
  expect(shownToModel(s)).toContain("delivery");
});

test("with no suppression, every cue is replayed — 054 unchanged", async () => {
  const s = await loop([set("quiet")]);
  expect(shownToModel(s)).toContain("state");
  expect(shownToModel(s)).toContain("delivery");
});

test("the stored message keeps ALL its cues — suppression is a view", async () => {
  // The property that makes this reversible. If suppression edited the
  // transcript, switching the set off would restore nothing, and the cue would
  // be gone from the voice too.
  const s = await loop([set("role-play:turn", { suppress: ["state", "delivery"] })]);

  const stored = s.stored.find((m) => m.id === "a1");
  expect(stored?.cues?.map((c) => c.name)).toEqual(["state", "delivery"]);
  expect(shownToModel(s)).not.toContain("state");
});

test("a message whose cues are ALL suppressed still shows its text", async () => {
  // The edge the filter has to get right: nothing left to render must not
  // mean nothing to say.
  const s = await loop([set("role-play:turn", { suppress: ["state", "delivery"] })]);
  expect(shownToModel(s)).toContain("I am fine.");
});

test("this run's OWN replies are filtered too", async () => {
  // A multi-step run re-reads the reply it just wrote. A cue suppressed from
  // the transcript but replayed from the current run would reach the model by
  // the back door — and only in tool-using runs, which is the kind of bug that
  // survives for months.
  const s = await loop([set("role-play:turn", { suppress: ["state"] })], { steps: 2 });

  expect(s.turns.length).toBe(2);
  expect(JSON.stringify(s.turns[1]), "the first turn's own reply leaked its cue").not.toContain("state");
});

test("suppression is the UNION across sets — silence is not permission", async () => {
  // A cue one set wants hidden is not made visible again by another set not
  // mentioning it. Subtractive, so adding a set can only ever hide more.
  expect([...suppressedCueNames([set("a", { suppress: ["state"] }), set("b", { suppress: ["beat"] }), set("c")])].sort()).toEqual([
    "beat",
    "state",
  ]);
  expect(suppressedCueNames(undefined).size).toBe(0);
  expect(suppressedCueNames([set("none")]).size).toBe(0);
});
