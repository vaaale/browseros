// The page's chat store carries the conversation's reply versions (spec 064
// FR-012a, design §6).
//
//   npm run test:unit -- tests/assistant/chat-store-alternatives.test.ts
//
// The Assistant draws `‹ n / m ›` from `viewOf(state.messages,
// state.alternatives, { running })`, so the store must hold the index the
// server answered — from a history load, a Delete last turn, a switch — and
// replace it when a run that rewound the transcript (`run_started` with
// `truncatedFromMessageId`) brings the post-cut one. Between the two, the
// store's own messages move: while a regenerate runs the reply being written
// is the newest version (mockup 3: `4 / 4`), and when it ends in an error the
// count falls back (`– / 3`, C-8).

import { test, expect } from "@playwright/test";
import { applyRunEvent, getChatState, markRunStarting, setHistory } from "../../src/lib/assistant/client/chat-store";
import { viewOf, type AlternativesIndex } from "../../src/lib/assistant/alternatives";
import type { ChatMessage } from "../../src/lib/assistant/messages";

let seq = 0;
const conv = () => `c-store-alt-${process.pid}-${++seq}`;
const ev = (runId: string, seqNo: number, e: Record<string, unknown>) => ({ runId, seq: seqNo, ...e }) as unknown as Parameters<typeof applyRunEvent>[1];
const user: ChatMessage = { id: "u1", role: "user", content: "a poem" };
const reply = (id: string): ChatMessage => ({ id, role: "assistant", content: `poem ${id}` });

/** Three versions of u1's reply, r3 the transcript's. */
const THREE: AlternativesIndex = { turns: { u1: { order: ["r1", "r2", "r3"], inactive: { r1: ["r1"], r2: ["r2"] } } } };
/** After a regenerate's cut: all three kept. */
const AFTER_CUT: AlternativesIndex = { turns: { u1: { order: ["r1", "r2", "r3"], inactive: { r1: ["r1"], r2: ["r2"], r3: ["r3"] } } } };

const viewNow = (c: string) => {
  const s = getChatState(c);
  return viewOf(s.messages, s.alternatives, { running: s.running }).u1;
};

test("setHistory keeps the index it is given", () => {
  const c = conv();
  setHistory(c, [user, reply("r3")], THREE);
  expect(getChatState(c).alternatives).toEqual(THREE);
  expect(viewNow(c)).toMatchObject({ activeIndex: 2, switchable: true });
  expect(viewNow(c).versions).toHaveLength(3);
});

test("a history with no index has no versions", () => {
  const c = conv();
  setHistory(c, [user, reply("r3")], THREE);
  setHistory(c, [user, reply("r3")]);
  expect(getChatState(c).alternatives).toEqual({ turns: {} });
});

test("a regenerate's run_started replaces the index; while it runs the reply being written is 4 / 4", () => {
  const c = conv();
  setHistory(c, [user, reply("r3")], THREE);
  markRunStarting(c, "run-1");
  applyRunEvent(c, ev("run-1", 1, { type: "run_started", conversationId: c, agentId: "a", truncatedFromMessageId: "r3", alternatives: AFTER_CUT }));

  expect(getChatState(c).alternatives).toEqual(AFTER_CUT);
  expect(getChatState(c).messages.map((m) => m.id), "the old reply left the transcript").toEqual(["u1"]);
  expect(viewNow(c)).toMatchObject({ activeIndex: 3, switchable: false });
  expect(viewNow(c).versions).toHaveLength(4);

  applyRunEvent(c, ev("run-1", 2, { type: "message", message: reply("r4") }));
  expect(viewNow(c).versions.map((v) => v.id)).toEqual(["r1", "r2", "r3", "r4"]);
});

test("a regenerate that ends in an error falls back to – / 3", () => {
  const c = conv();
  setHistory(c, [user, reply("r3")], THREE);
  markRunStarting(c, "run-2");
  applyRunEvent(c, ev("run-2", 1, { type: "run_started", conversationId: c, agentId: "a", truncatedFromMessageId: "r3", alternatives: AFTER_CUT }));
  applyRunEvent(c, ev("run-2", 2, { type: "message", message: { id: "e1", role: "assistant", content: "provider failed", error: true } }));
  applyRunEvent(c, ev("run-2", 3, { type: "run_finished", reason: "error", error: "provider failed" }));

  expect(viewNow(c)).toMatchObject({ activeIndex: null, switchable: true });
  expect(viewNow(c).versions).toHaveLength(3);
});

test("a run_started with no index (a new message) leaves the index alone", () => {
  const c = conv();
  setHistory(c, [user, reply("r3")], THREE);
  markRunStarting(c, "run-3");
  applyRunEvent(c, ev("run-3", 1, { type: "run_started", conversationId: c, agentId: "a" }));
  expect(getChatState(c).alternatives).toEqual(THREE);
});
