// 049-chat-steering FR-008/FR-009 — the client projection of an injected
// message.
//
//   npm run test:unit -- tests/assistant/chat-store-injected.test.ts
//
// The server emits `injected_message` at ENQUEUE and persists the SAME message
// at the next step boundary. That split is what the store has to get right, and
// it has two failure modes that a "does it render?" check would miss:
//   1. the event is unknown → the steer is invisible until the page reloads
//      (the pre-049 store's switch had no case for it and fell through);
//   2. the event and the reloaded transcript BOTH append it → the user sees
//      their correction twice.
// Replay makes (2) easy to hit: attaching with ?since=0 after a reload
// re-delivers every event, including this one, over history already loaded.

import { test } from "@playwright/test";
import { strict as assert } from "node:assert";

import { applyRunEvent, getChatState, setHistory } from "../../src/lib/assistant/client/chat-store";
import type { ChatMessage } from "../../src/lib/assistant/messages";
import type { RunEventInput } from "../../src/lib/assistant/run-events";

let seq = 0;
function event(conversationId: string, e: RunEventInput, runId = "run-1"): void {
  applyRunEvent(conversationId, { ...e, seq: ++seq, ts: Date.now(), runId });
}

const steer: ChatMessage = { id: "m-inject", role: "user", content: "search for X instead", injected: true };

test("an injected_message event renders the message, tagged, right away", () => {
  const c = `c-${Math.random().toString(36).slice(2)}`;
  setHistory(c, [{ id: "m1", role: "user", content: "research Y" }]);

  event(c, { type: "injected_message", message: steer });

  const { messages } = getChatState(c);
  assert.deepEqual(messages.map((m) => m.id), ["m1", "m-inject"]);
  assert.equal(messages[1].role, "user", "a plain user message — no wrapper (FR-005)");
  assert.equal(messages[1].injected, true, "…carrying the marker MessageListV2 draws the Steering tag from (FR-009)");
});

test("a replay of the same event does not render it twice", () => {
  const c = `c-${Math.random().toString(36).slice(2)}`;
  setHistory(c, []);

  event(c, { type: "injected_message", message: steer });
  // Reconnect: the stream is re-read from ?since=0 under a NEW run id guard, so
  // the store's seq short-circuit does not apply and the case must be idempotent
  // on its own.
  applyRunEvent(c, { type: "injected_message", message: steer, seq: 1, ts: Date.now(), runId: "run-2" });

  assert.equal(getChatState(c).messages.filter((m) => m.id === "m-inject").length, 1);
});

test("history loaded from disk already containing the message is not duplicated by the replay", () => {
  const c = `c-${Math.random().toString(36).slice(2)}`;
  // A reload AFTER the loop persisted the injection: the transcript has it at
  // its deterministic position (after the settled tool result), and the replay
  // re-announces it.
  setHistory(c, [
    { id: "m1", role: "user", content: "research Y" },
    { id: "m2", role: "assistant", content: "looking" },
    { id: "m3", role: "tool", toolCallId: "c1", content: "found Y" },
    steer,
  ]);

  event(c, { type: "injected_message", message: steer });

  const { messages } = getChatState(c);
  assert.deepEqual(messages.map((m) => m.id), ["m1", "m2", "m3", "m-inject"]);
  assert.equal(messages.at(-1)?.injected, true, "the tag survives a reload — it rides on the persisted message");
});

test("an ordinary user message is NOT tagged", () => {
  const c = `c-${Math.random().toString(36).slice(2)}`;
  setHistory(c, []);
  event(c, { type: "message", message: { id: "m9", role: "user", content: "a new task" } });
  assert.equal(getChatState(c).messages[0].injected, undefined);
});
