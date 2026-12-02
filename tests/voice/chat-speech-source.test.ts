// A BOS chat run's speech is read from the page's chat store — its own
// messages only, never the history (spec 061 design §3.2).
//
//   npm run test:unit -- tests/voice/chat-speech-source.test.ts
//
// useVoice guessed which messages were new with `isHistory = !running &&
// !prevRunningRef.current`. The source knows: the run's messages are the
// assistant messages that were not in the store when it was asked, plus the
// one streaming. It reports snapshots, so a subscriber that arrives after the
// first deltas loses nothing, and `ended` only once it has seen THIS run.

import { test, expect } from "@playwright/test";
import { applyRunEvent, markRunStarting, setHistory } from "../../src/lib/assistant/client/chat-store";
import { chatStoreSource } from "../../src/lib/voice/client/chat-speech-source";
import type { RunSnapshot } from "../../src/lib/voice/client/speech-controller";
import type { ChatMessage } from "../../src/lib/assistant/messages";

let seq = 0;
const conv = () => `c-speech-source-${process.pid}-${++seq}`;
const at = (n: number) => n;
const ev = (runId: string, seqNo: number, e: Record<string, unknown>) => ({ runId, seq: seqNo, ...e }) as unknown as Parameters<typeof applyRunEvent>[1];
const assistant = (id: string, content: string): ChatMessage => ({ id, role: "assistant", content, createdAt: at(1) }) as ChatMessage;

test("only the run's own messages, streaming then final; the history is never read", async () => {
  const c = conv();
  setHistory(c, [{ id: "u0", role: "user", content: "earlier", createdAt: at(0) } as ChatMessage, assistant("old", "An old reply.")]);
  const snaps: RunSnapshot[] = [];
  const off = chatStoreSource(c, "r1").subscribe((s) => snaps.push(s));

  markRunStarting(c, "r1");
  applyRunEvent(c, ev("r1", 1, { type: "run_started", conversationId: c, agentId: "a" }));
  applyRunEvent(c, ev("r1", 2, { type: "text_delta", messageId: "m1", delta: "Hello " }));
  applyRunEvent(c, ev("r1", 3, { type: "cue", messageId: "m1", at: 6, name: "laughter" }));
  applyRunEvent(c, ev("r1", 4, { type: "text_delta", messageId: "m1", delta: "there." }));
  applyRunEvent(c, ev("r1", 5, { type: "message", message: assistant("m1", "Hello there.") }));
  applyRunEvent(c, ev("r1", 6, { type: "run_finished", reason: "completed" }));
  off();

  const last = snaps.at(-1)!;
  expect(last.ended).toBe(true);
  expect(last.messages.map((m) => [m.id, m.text, m.final])).toEqual([["m1", "Hello there.", true]]);
  // While it streamed, it was there with its cue, not final.
  const streaming = snaps.find((s) => s.messages[0]?.text === "Hello there." && !s.messages[0].final);
  expect(streaming?.messages[0].cues).toEqual([{ at: 6, name: "laughter" }]);
  expect(snaps.some((s) => s.messages.some((m) => m.id === "old"))).toBe(false);
});

test("a subscriber that arrives late is given the run so far", async () => {
  const c = conv();
  setHistory(c, []);
  const source = chatStoreSource(c, "r2");
  markRunStarting(c, "r2");
  applyRunEvent(c, ev("r2", 1, { type: "text_delta", messageId: "m2", delta: "Already said. " }));
  const snaps: RunSnapshot[] = [];
  source.subscribe((s) => snaps.push(s))();
  expect(snaps[0].messages.map((m) => m.text)).toEqual(["Already said. "]);
  expect(snaps[0].ended).toBe(false);
});

test("not ended before the run is seen at all — a request made before its first event", async () => {
  const c = conv();
  setHistory(c, []);
  const snaps: RunSnapshot[] = [];
  chatStoreSource(c, "r3").subscribe((s) => snaps.push(s))();
  expect(snaps.at(-1)!.ended).toBe(false);
});

test("once the run has ended, a version switched in is never one of its messages (064 design §7)", async () => {
  // REPRODUCTION. The run's messages are "every assistant message absent from
  // `before`" — so after a regenerate ends, while its audio still plays, a
  // switch (spec 064) that brings in a kept version the store never held made
  // that version one of the run's messages, and the speaker read it out. A
  // switch starts no run and must speak nothing (FR-008).
  const c = conv();
  setHistory(c, [{ id: "u0", role: "user", content: "a poem", createdAt: at(0) } as ChatMessage]);
  const snaps: RunSnapshot[] = [];
  const off = chatStoreSource(c, "r4").subscribe((s) => snaps.push(s));

  markRunStarting(c, "r4");
  applyRunEvent(c, ev("r4", 1, { type: "run_started", conversationId: c, agentId: "a" }));
  applyRunEvent(c, ev("r4", 2, { type: "message", message: assistant("m2", "The second version.") }));
  applyRunEvent(c, ev("r4", 3, { type: "run_finished", reason: "completed" }));
  expect(snaps.at(-1)!.ended).toBe(true);

  // The switch's answer, applied by the page (run-client's switchReply).
  setHistory(c, [{ id: "u0", role: "user", content: "a poem", createdAt: at(0) } as ChatMessage, assistant("m1", "The first version.")]);
  off();

  expect(snaps.some((s) => s.messages.some((m) => m.id === "m1")), "the switched-in version would be spoken").toBe(false);
  expect(snaps.at(-1)!.messages.map((m) => m.id)).toEqual(["m2"]);
  expect(snaps.at(-1)!.ended).toBe(true);
});
