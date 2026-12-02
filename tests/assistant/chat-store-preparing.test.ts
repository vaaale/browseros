// The Assistant shows "Preparing…" while a hook set prepares the run, from the
// run's own events (spec 067 FR-002, US2 AS-3; design §4.2, mockup screen 2).
//
//   npm run test:unit -- tests/assistant/chat-store-preparing.test.ts
//
// Before 067 nothing was drawn between Send and the first delta, so a run that
// prepared for a minute looked stuck. `turn_preparing` sets the store's
// `preparing`; the model turn beginning — or the run ending — clears it.

import { test, expect } from "@playwright/test";
import { applyRunEvent, getChatState, markRunStarting } from "../../src/lib/assistant/client/chat-store";
import type { RunEvent, RunEventInput } from "../../src/lib/assistant/run-events";

let seq = 0;
const conv = () => `c-prep-${Math.random().toString(36).slice(2)}`;
function event(c: string, e: RunEventInput, runId = "run-1"): RunEvent {
  const full = { ...e, seq: ++seq, ts: Date.now(), runId } as RunEvent;
  applyRunEvent(c, full);
  return full;
}
const SET = "roleplay:turn";

test("turn_preparing sets what is being prepared; a later one replaces the text", () => {
  const c = conv();
  event(c, { type: "turn_preparing", set: SET });
  expect(getChatState(c).preparing).toEqual({ set: SET });
  event(c, { type: "turn_preparing", set: SET, text: "re-indexing 340 of 912 messages" });
  expect(getChatState(c).preparing).toEqual({ set: SET, text: "re-indexing 340 of 912 messages" });
});

const CLEARERS: RunEventInput[] = [
  { type: "step_started", step: 0 },
  { type: "text_delta", messageId: "m1", delta: "Hi" },
  { type: "reasoning_delta", messageId: "m1", delta: "hm" },
  { type: "run_finished", reason: "cancelled" },
];

for (const e of CLEARERS) {
  test(`${e.type} clears it`, () => {
    const c = conv();
    event(c, { type: "turn_preparing", set: SET, text: "warming up" });
    expect(getChatState(c).preparing, "it was preparing").toBeDefined();
    event(c, e);
    expect(getChatState(c).preparing).toBeUndefined();
  });
}

test("a new run's start clears it", () => {
  const c = conv();
  event(c, { type: "turn_preparing", set: SET });
  expect(getChatState(c).preparing, "it was preparing").toBeDefined();
  markRunStarting(c, "run-2");
  expect(getChatState(c).preparing).toBeUndefined();
});

test("a replayed event at or below lastSeq changes nothing", () => {
  const c = conv();
  const old = event(c, { type: "turn_preparing", set: SET, text: "first" });
  expect(getChatState(c).preparing, "it was preparing").toBeDefined();
  event(c, { type: "step_started", step: 0 });
  applyRunEvent(c, old);
  expect(getChatState(c).preparing).toBeUndefined();
});
