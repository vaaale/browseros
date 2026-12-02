// Marking a run as starting must not wipe what that same run has already said
// (found by spec 061's e2e: e2e/061-app-voice.spec.ts).
//
//   npm run test:unit -- tests/assistant/mark-run-starting.test.ts
//
// run-client's startRun calls `markRunStarting(conversationId, runId)` when
// the POST answers — which resets the live projection: stream text, cues,
// tool cards, `lastSeq`. But another attach to the same run (the
// conversation's active-run probe, a second window) can have applied its first
// events before that answer arrives. The reset then threw the first delta
// away, the stream restarted from the second, and `attachToRun` (idempotent
// per run) never replayed it: the live reply read "t one." for "Assistant
// one." until it finalized — and speech, which segments the live text, said
// "t one." and then said "three" twice.

import { test, expect } from "@playwright/test";
import { applyRunEvent, getChatState, markRunStarting, setHistory } from "../../src/lib/assistant/client/chat-store";

const ev = (runId: string, seq: number, e: Record<string, unknown>) => ({ runId, seq, ...e }) as unknown as Parameters<typeof applyRunEvent>[1];

test("a run's own events applied before markRunStarting survive it", () => {
  const c = `c-mark-${process.pid}-1`;
  setHistory(c, []);
  applyRunEvent(c, ev("r1", 1, { type: "run_started", conversationId: c, agentId: "a" }));
  applyRunEvent(c, ev("r1", 2, { type: "text_delta", messageId: "m1", delta: "Assistan" }));
  markRunStarting(c, "r1");
  applyRunEvent(c, ev("r1", 3, { type: "text_delta", messageId: "m1", delta: "t one." }));
  expect(getChatState(c).streamText).toBe("Assistant one.");
  expect(getChatState(c).lastSeq).toBe(3);
});

test("a NEW run still starts from a clean projection", () => {
  const c = `c-mark-${process.pid}-2`;
  setHistory(c, []);
  applyRunEvent(c, ev("r1", 1, { type: "text_delta", messageId: "m1", delta: "Old run." }));
  applyRunEvent(c, ev("r1", 2, { type: "run_finished", reason: "completed" }));
  markRunStarting(c, "r2");
  const s = getChatState(c);
  expect([s.runId, s.running, s.streamText, s.lastSeq]).toEqual(["r2", true, "", 0]);
});
