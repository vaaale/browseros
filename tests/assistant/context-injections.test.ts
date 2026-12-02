// A hook set contributes context for ONE model turn, at a depth, without it
// ever entering the transcript (060 FR-010, FR-011, FR-015, SC-003;
// design §3.5, §8 rows 6, 7).
//
//   npm run test:unit -- tests/assistant/context-injections.test.ts
//
// `beforeRun` could already rewrite the message array, which is why 060
// retires it (ADR-6, FR-012): it hands over the whole array and trusts the
// hook to give back something well-formed, offers no way to say WHERE, runs
// once per RUN rather than once per turn, and what it returns is the array the
// loop then works from — so "never persisted" was a promise about the caller,
// not a property.
//
// `injectContext` is the narrow version of the same need: a read-only view in,
// placed fragments out, recomputed every turn, and structurally unable to
// reach the transcript because the loop never sees the result — only the
// model call does, below compaction.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import {
  insertInjections,
  nearestBoundary,
  renderInjection,
  renderInjections,
  type ContextInjection,
} from "../../src/lib/assistant/turn/injections";
import { runAgentLoop, type AgentLoopDeps } from "../../src/lib/assistant/agent-loop";
import { composeHooks, RUN_HOOK_TIMEOUT_MS, type HookSet, type RunHooks, type ScopedHooks } from "../../src/lib/assistant/hooks";
import type { ChatMessage } from "../../src/lib/assistant/messages";
import { gateGranting } from "./_gate";
import { testHookContext } from "./_scoped-hooks";

const msg = (id: string, role: ChatMessage["role"], content: string): ChatMessage => ({ id, role, content });

/** A transcript with a tool run in the middle: u, a(call), tool, tool, a, u. */
const withToolRun: ChatMessage[] = [
  msg("m1", "user", "one"),
  { id: "m2", role: "assistant", content: "calling", toolCalls: [{ id: "c1", type: "function", function: { name: "t", arguments: "{}" } }] },
  { id: "m3", role: "tool", toolCallId: "c1", content: "result" },
  { id: "m4", role: "tool", toolCallId: "c1", content: "result 2" },
  msg("m5", "assistant", "answered"),
  msg("m6", "user", "two"),
];

const contents = (ms: ChatMessage[]) => ms.map((m) => m.content);

// ── placement (pure) ────────────────────────────────────────────────────────

test("depth 0 is AFTER the last message", () => {
  const out = insertInjections([msg("a", "user", "one"), msg("b", "assistant", "two")], [{ content: "NOW" }]);
  expect(contents(out)).toEqual(["one", "two", "NOW"]);
});

test("depth counts backwards from the end", () => {
  const base = [msg("a", "user", "one"), msg("b", "assistant", "two"), msg("c", "user", "three")];
  expect(contents(insertInjections(base, [{ content: "X", depth: 1 }]))).toEqual(["one", "two", "X", "three"]);
  expect(contents(insertInjections(base, [{ content: "X", depth: 3 }]))).toEqual(["X", "one", "two", "three"]);
});

test("row 7: a depth past the transcript clamps to the start", () => {
  // Compaction legitimately shortens what the depth was measured against, so
  // "too deep" is an ordinary outcome, not a caller error. Refusing would make
  // an injection vanish for a reason the hook cannot see.
  const base = [msg("a", "user", "one"), msg("b", "assistant", "two")];
  expect(contents(insertInjections(base, [{ content: "X", depth: 99 }]))).toEqual(["X", "one", "two"]);
  // And a negative depth is not a way to land past the end.
  expect(contents(insertInjections(base, [{ content: "X", depth: -5 }]))).toEqual(["one", "two", "X"]);
});

test("FR-011: never between a tool call and its results", () => {
  // Depth 3 lands between m3 and m4 — inside the tool run. A model shown a
  // call without its answer gets a malformed request.
  const out = insertInjections(withToolRun, [{ content: "X", depth: 3 }]);
  const at = out.findIndex((m) => m.content === "X");
  expect(at, "the injection must still BE there — moved, not dropped").toBeGreaterThanOrEqual(0);
  const callAt = out.findIndex((m) => m.toolCalls?.length);
  const lastResultAt = out.map((m) => m.role).lastIndexOf("tool");
  expect(at < callAt || at > lastResultAt, `landed at ${at}, inside the tool run`).toBe(true);
});

test("…at every depth, for every transcript shape", () => {
  // The property, not one example: wherever an injection lands, every tool
  // message still follows the assistant message that called it.
  for (let depth = 0; depth <= withToolRun.length + 1; depth++) {
    const out = insertInjections(withToolRun, [{ content: "X", depth }]);
    expect(out.length, `depth ${depth}: the injection was dropped`).toBe(withToolRun.length + 1);
    const callAt = out.findIndex((m) => m.toolCalls?.length);
    for (let i = callAt + 1; i < out.length; i++) {
      if (out[i].role !== "tool") break;
      expect(out[i].toolCallId, `depth ${depth} split the tool run`).toBe("c1");
    }
    // Nothing that is not a tool result sits inside the run.
    const firstTool = out.findIndex((m) => m.role === "tool");
    const lastTool = out.map((m) => m.role).lastIndexOf("tool");
    for (let i = firstTool; i <= lastTool; i++) expect(out[i].role, `depth ${depth}`).toBe("tool");
  }
});

test("nearestBoundary picks the closer edge, and the later one on a tie", () => {
  // Exposed because the tie is a decision, not an accident: a depth asks to be
  // near the end, so when both edges are equally close, the later one is the
  // honest reading of the request.
  expect(nearestBoundary(withToolRun, 2)).toBe(1); // one past the call → back to it
  expect(nearestBoundary(withToolRun, 3)).toBe(4); // equidistant → the later edge
  expect(nearestBoundary(withToolRun, 0)).toBe(0); // outside the run, untouched
  expect(nearestBoundary(withToolRun, 5)).toBe(5);
});

test("several injections all appear, in the order the sets gave them", () => {
  const out = insertInjections(
    [msg("a", "user", "one"), msg("b", "assistant", "two")],
    [{ content: "FIRST" }, { content: "SECOND", depth: 1 }, { content: "THIRD" }],
  );
  // Each depth is resolved against the array AS GIVEN, so no injection's
  // placement depends on another's.
  expect(contents(out)).toEqual(["one", "SECOND", "two", "FIRST", "THIRD"]);
});

test("a system injection is a delimited block in a user turn", () => {
  // ChatMessage has no system role, and inventing one would change a type the
  // UI, the compactor and all three provider converters share.
  const rendered = renderInjection({ content: "You smell smoke.", role: "system", label: "Scene" }, 0);
  expect(rendered.role).toBe("user");
  expect(rendered.content).toBe("[system: Scene]\nYou smell smoke.\n[/system]");

  expect(renderInjection({ content: "c", role: "system" }, 0).content).toBe("[system]\nc\n[/system]");
  // A user or assistant injection is itself — no wrapper, nothing added.
  expect(renderInjection({ content: "plain", label: "ignored" }, 0)).toMatchObject({ role: "user", content: "plain" });
  expect(renderInjection({ content: "a", role: "assistant" }, 0).role).toBe("assistant");
});

test("renderInjections is what compaction measures — same text, no placement", () => {
  const injections: ContextInjection[] = [{ content: "one" }, { content: "two", role: "system", label: "L" }];
  expect(renderInjections(injections).map((m) => m.content)).toEqual(["one", "[system: L]\ntwo\n[/system]"]);
});

// ── through the loop ────────────────────────────────────────────────────────

const set = (id: string, hooks: RunHooks): HookSet => ({ id, hooks, limitMs: RUN_HOOK_TIMEOUT_MS });

interface LoopRun {
  /** What each turn was given, as `streamTurn` received it. */
  turns: { messages: ChatMessage[]; injections: ContextInjection[] }[];
  /** The transcript as it was finally stored. */
  stored: ChatMessage[];
  /** Each read-only view a hook was shown. */
  views: readonly ChatMessage[][];
}

async function loop(sets: HookSet[], opts?: { steps?: number }): Promise<LoopRun> {
  const turns: LoopRun["turns"] = [];
  const store: ChatMessage[] = [];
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
      turns.push({ messages: o.messages, injections: o.injections ?? [] });
      // A tool call on every turn but the last, to get a multi-step run.
      if (turns.length < steps) return { text: "", toolCalls: [{ id: `c${turns.length}`, name: "noop", arguments: "{}" }] };
      return { text: "done", toolCalls: [] };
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
    maxSteps: 5,
    toolTimeoutMs: 1000,
    hooks: scoped,
  };
  await runAgentLoop(deps, { userMessage: { content: "hello" } });
  return { turns, stored: store, views: [] };
}

test("an injection reaches the turn, and the transcript never sees it", async () => {
  const run = await loop([set("role-play:scene", { injectContext: async () => [{ content: "You smell smoke.", role: "system" }] })]);

  expect(run.turns).toHaveLength(1);
  expect(run.turns[0].injections.map((i) => i.content)).toEqual(["You smell smoke."]);

  // SC-003: the stored transcript is byte-identical to one with no injections.
  // Ids and createdAt are per-run by design (059 FR-018) — comparing them
  // would be comparing two clocks, not two transcripts.
  const clean = await loop([]);
  const shape = (ms: ChatMessage[]) => JSON.stringify(ms.map(({ id, createdAt, ...m }) => m));
  expect(shape(run.stored)).toBe(shape(clean.stored));
  for (const m of run.stored) expect(m.content).not.toContain("You smell smoke.");
});

test("FR-010: recomputed every turn of a multi-step run", async () => {
  let n = 0;
  const run = await loop([set("ticker", { injectContext: async () => [{ content: `turn ${++n}` }] })], { steps: 3 });

  expect(run.turns).toHaveLength(3);
  expect(run.turns.map((t) => t.injections[0]?.content)).toEqual(["turn 1", "turn 2", "turn 3"]);
});

test("the hook sees the messages as they stand, and cannot change them", async () => {
  const seen: number[] = [];
  const run = await loop(
    [
      set("watcher", {
        injectContext: async (view) => {
          seen.push(view.length);
          // A hook that tries to rewrite the view changes nothing: the loop
          // works from its own array, which is the structural half of
          // "never persisted" that beforeRun could not offer (ADR-6).
          (view as ChatMessage[]).push(msg("sneaky", "user", "INJECTED BY MUTATION"));
          return [{ content: "ok" }];
        },
      }),
    ],
    { steps: 2 },
  );

  expect(seen.length).toBe(2);
  expect(seen[1], "the second turn sees the first turn's results").toBeGreaterThan(seen[0]);
  for (const m of run.stored) expect(m.content).not.toContain("INJECTED BY MUTATION");
});

test("several sets injecting is the normal case; one failing does not silence the rest", async () => {
  const run = await loop([
    set("a", { injectContext: async () => [{ content: "from a" }] }),
    set("broken", {
      injectContext: async () => {
        throw new Error("scene file unreadable");
      },
    }),
    set("c", { injectContext: async () => [{ content: "from c" }] }),
  ]);

  // A contributor, so a failure is contained and the others still contribute.
  expect(run.turns[0].injections.map((i) => i.content)).toEqual(["from a", "from c"]);
});

test("no hook injecting costs the turn nothing", async () => {
  const run = await loop([set("quiet", { extendSystemPrompt: async () => "hi" })]);
  expect(run.turns[0].injections).toEqual([]);
});
