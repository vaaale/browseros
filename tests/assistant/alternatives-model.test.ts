// The pure model of message alternatives (spec 064, design §2).
//
//   npm run test:unit -- tests/assistant/alternatives-model.test.ts
//
// The transcript stays ONE list — `messages` holds the active reply of every
// turn — and the kept versions live beside it, with no "active" pointer
// (ADR-3). That only works if every reader and writer brings the stored record
// back in line with the transcript the same way, because an OLDER BOS shares
// this data dir and rewrites the transcript knowing nothing of the record
// (design §8): its Regenerate destroys the active reply and writes another; its
// edit or Delete last turn removes a whole turn.
//
// `reconcile` is that one way. Its four rules, each pinned below:
//   1. an entry whose turn is not a user message in the transcript is dropped;
//   2. the transcript's reply, if it is a version, is in `order`;
//   3. `order` holds only inactive ids and the transcript's version id;
//   4. the transcript wins over an inactive copy of its own reply, and an entry
//      with no inactive version left is removed.
//
// And `viewOf` is what the Assistant draws `‹ n / m ›` from.

import { test, expect } from "@playwright/test";
import {
  indexOf,
  isVersion,
  reconcile,
  replyRange,
  viewOf,
  type StoredAlternatives,
} from "../../src/lib/assistant/alternatives";
import type { ChatMessage } from "../../src/lib/assistant/messages";

const user = (id: string): ChatMessage => ({ id, role: "user", content: `question ${id}` });
const reply = (id: string, content = `answer ${id}`): ChatMessage => ({ id, role: "assistant", content });
const errorCard = (id: string): ChatMessage => ({ id, role: "assistant", content: "provider failed", error: true });

/** u1 → a1 · u2 → b2 (the last turn). */
const transcript = (): ChatMessage[] => [user("u1"), reply("a1"), user("u2"), reply("b2")];

const stored = (turns: StoredAlternatives["turns"]): StoredAlternatives => ({ v: 1, turns });

test("replyRange is everything after the user message up to the next one", () => {
  const messages = [user("u1"), reply("a1"), { id: "t1", role: "tool", toolCallId: "c", content: "{}" } as ChatMessage, reply("a2"), user("u2"), reply("b2")];
  expect(replyRange(messages, "u1")).toEqual({ start: 1, end: 4 });
  expect(replyRange(messages, "u2")).toEqual({ start: 5, end: 6 });
  expect(replyRange(messages, "a1"), "a reply is not a turn").toBeUndefined();
  expect(replyRange(messages, "nope")).toBeUndefined();
});

test("a version is a non-empty reply that does not end in an error card (C-4)", () => {
  expect(isVersion([reply("a1")])).toBe(true);
  expect(isVersion([reply("a1"), errorCard("e1")]), "a partial followed by its error card").toBe(false);
  expect(isVersion([errorCard("e1")])).toBe(false);
  expect(isVersion([]), "an empty reply is not a reply").toBe(false);
});

test("a conversation that never regenerated stores nothing at all", () => {
  expect(reconcile(transcript(), undefined)).toBeUndefined();
});

test("rule 1 — an entry whose turn is gone from the transcript is dropped", () => {
  // An older BOS's edit or Delete last turn cut u2; its kept versions went with it.
  const messages = [user("u1"), reply("a1")];
  const out = reconcile(messages, stored({ u2: { order: ["b1", "b2"], inactive: { b1: [reply("b1")] } } }));
  expect(out).toBeUndefined();
});

test("rule 2 — the transcript's reply is appended to order when absent (a run, or an older BOS, just wrote it)", () => {
  const messages = [user("u1"), reply("a1"), user("u2"), reply("b3")];
  const out = reconcile(messages, stored({ u2: { order: ["b1"], inactive: { b1: [reply("b1")] } } })) as StoredAlternatives;
  expect(out.turns.u2.order).toEqual(["b1", "b3"]);
  expect(Object.keys(out.turns.u2.inactive)).toEqual(["b1"]);
});

test("rule 3 — an order id that is neither inactive nor the transcript's is dropped (an older Regenerate destroyed it)", () => {
  const messages = [user("u1"), reply("a1"), user("u2"), reply("b3")];
  const out = reconcile(messages, stored({ u2: { order: ["b1", "b2"], inactive: { b1: [reply("b1")] } } })) as StoredAlternatives;
  expect(out.turns.u2.order).toEqual(["b1", "b3"]);
});

test("rule 4 — the transcript wins over an inactive copy of its own reply, and an entry left with no inactive version goes", () => {
  const out = reconcile(transcript(), stored({ u2: { order: ["b2"], inactive: { b2: [reply("b2", "a stale copy")] } } }));
  expect(out).toBeUndefined();
});

test("an error-ending reply is not a version: it is not in order, and the kept ones stay", () => {
  const messages = [user("u1"), reply("a1"), user("u2"), errorCard("e1")];
  const out = reconcile(messages, stored({ u2: { order: ["b1", "b2"], inactive: { b1: [reply("b1")], b2: [reply("b2")] } } })) as StoredAlternatives;
  expect(out.turns.u2.order).toEqual(["b1", "b2"]);
});

test("an unknown version is returned untouched, and indexes as no alternatives", () => {
  const future = { v: 2, somethingNew: { u2: ["b1"] } };
  expect(reconcile(transcript(), future)).toBe(future);
  expect(indexOf(future)).toEqual({ turns: {} });
});

test("the index carries ids only — never an inactive version's text (FR-004)", () => {
  const record = stored({ u2: { order: ["b1", "b2"], inactive: { b1: [reply("b1"), { id: "t1", role: "tool", content: "secret" } as ChatMessage] } } });
  const index = indexOf(record);
  expect(index).toEqual({ turns: { u2: { order: ["b1", "b2"], inactive: { b1: ["b1", "t1"] } } } });
  expect(JSON.stringify(index)).not.toContain("secret");
});

test("viewOf: the last turn is switchable and reports which version is active", () => {
  const index = indexOf(stored({ u2: { order: ["b1", "b2"], inactive: { b1: [reply("b1")] } } }));
  const view = viewOf(transcript(), index);
  expect(view.u2).toEqual({
    turnId: "u2",
    versions: [
      { id: "b1", messageIds: ["b1"] },
      { id: "b2", messageIds: ["b2"] },
    ],
    activeIndex: 1,
    switchable: true,
  });
});

test("viewOf: an older turn's versions are kept, frozen (C-1, C-2)", () => {
  const index = indexOf(stored({ u1: { order: ["a0", "a1"], inactive: { a0: [reply("a0")] } } }));
  const view = viewOf(transcript(), index);
  expect(view.u1.switchable).toBe(false);
  expect(view.u1.activeIndex).toBe(1);
  expect(view.u1.versions.map((v) => v.id)).toEqual(["a0", "a1"]);
});

test("viewOf: a current reply that is an error card has no active index; the kept versions are still there (C-8)", () => {
  const messages = [user("u1"), reply("a1"), user("u2"), errorCard("e1")];
  const index = indexOf(stored({ u2: { order: ["b1", "b2"], inactive: { b1: [reply("b1")], b2: [reply("b2")] } } }));
  const view = viewOf(messages, index);
  expect(view.u2.activeIndex).toBeNull();
  expect(view.u2.versions.map((v) => v.id)).toEqual(["b1", "b2"]);
  expect(view.u2.switchable).toBe(true);
});

test("viewOf while a regenerate runs: the reply being written is the newest version — n+1 / n+1 — and nothing switches", () => {
  // The cut has happened (b2 is kept), and nothing of the new reply has landed yet.
  const messages = [user("u1"), reply("a1"), user("u2")];
  const index = indexOf(stored({ u2: { order: ["b1", "b2"], inactive: { b1: [reply("b1")], b2: [reply("b2")] } } }));
  const view = viewOf(messages, index, { running: true });
  expect(view.u2.versions).toHaveLength(3);
  expect(view.u2.activeIndex).toBe(2);
  expect(view.u2.switchable).toBe(false);

  // Its first message has landed: still the third, not a fourth.
  const landed = viewOf([...messages, reply("b3")], index, { running: true });
  expect(landed.u2.versions.map((v) => v.id)).toEqual(["b1", "b2", "b3"]);
  expect(landed.u2.activeIndex).toBe(2);
});

test("viewOf after a regenerate ended in an error: the count falls back (– / n)", () => {
  const messages = [user("u1"), reply("a1"), user("u2"), errorCard("e1")];
  const index = indexOf(stored({ u2: { order: ["b1", "b2"], inactive: { b1: [reply("b1")], b2: [reply("b2")] } } }));
  const view = viewOf(messages, index, { running: false });
  expect(view.u2.versions).toHaveLength(2);
  expect(view.u2.activeIndex).toBeNull();
});

test("viewOf ignores an index entry whose turn is not in the messages", () => {
  const index = indexOf(stored({ gone: { order: ["x1", "x2"], inactive: { x1: [reply("x1")] } } }));
  expect(viewOf(transcript(), index)).toEqual({});
});

// ── C-8: the arrows ────────────────────────────────────────────────────────

test("stepTarget: with an active version, the neighbours — no wrap-around", async () => {
  const { stepTarget } = await import("../../src/lib/assistant/alternatives");
  const index = indexOf(stored({ u2: { order: ["b1", "b2", "b3"], inactive: { b1: [reply("b1")], b3: [reply("b3")] } } }));
  const view = viewOf(transcript(), index).u2; // b2 active
  expect(stepTarget(view, "prev")).toBe("b1");
  expect(stepTarget(view, "next")).toBe("b3");
  const first = viewOf([user("u1"), reply("a1"), user("u2"), reply("b1")], indexOf(stored({ u2: { order: ["b1", "b2"], inactive: { b2: [reply("b2")] } } }))).u2;
  expect(stepTarget(first, "prev"), "no wrap-around").toBeNull();
  expect(stepTarget(first, "next")).toBe("b2");
});

test("stepTarget: with the current reply not a version (– / n), ‹ goes to the LAST version and › to the FIRST (C-8)", async () => {
  const { stepTarget } = await import("../../src/lib/assistant/alternatives");
  const messages = [user("u1"), reply("a1"), user("u2"), errorCard("e1")];
  const view = viewOf(messages, indexOf(stored({ u2: { order: ["b1", "b2", "b3"], inactive: { b1: [reply("b1")], b2: [reply("b2")], b3: [reply("b3")] } } }))).u2;
  expect(stepTarget(view, "prev")).toBe("b3");
  expect(stepTarget(view, "next")).toBe("b1");
  // And an EMPTY reply (a regenerate stopped with nothing kept) the same.
  const empty = viewOf([user("u1"), reply("a1"), user("u2")], indexOf(stored({ u2: { order: ["b1", "b2"], inactive: { b1: [reply("b1")], b2: [reply("b2")] } } }))).u2;
  expect(stepTarget(empty, "prev")).toBe("b2");
  expect(stepTarget(empty, "next")).toBe("b1");
});

test("stepTarget: a frozen or running view goes nowhere", async () => {
  const { stepTarget } = await import("../../src/lib/assistant/alternatives");
  const frozen = viewOf(transcript(), indexOf(stored({ u1: { order: ["a0", "a1"], inactive: { a0: [reply("a0")] } } }))).u1;
  expect(stepTarget(frozen, "prev")).toBeNull();
  const running = viewOf([user("u1"), reply("a1"), user("u2")], indexOf(stored({ u2: { order: ["b1"], inactive: { b1: [reply("b1")] } } })), { running: true }).u2;
  expect(stepTarget(running, "prev")).toBeNull();
  expect(stepTarget(running, "next")).toBeNull();
});
