// Speech plays without gaps: the next segment is synthesized while the current
// one plays (spec 054 §5.2, acceptance 8).
//
//   npm run test:unit -- tests/voice/speech-queue.test.ts
//
// Before 054, useVoice fetched a segment, played it to the end, and only then
// started the next fetch — a 1.5–2 s silence between every sentence, with every
// engine. The queue keeps exactly one synthesis ahead of playback (the
// reference server serves one request at a time), and a barge-in stops both.
//
// Asserted on the ORDER of events, never on wall-clock time.

import { test, expect } from "@playwright/test";
import { SpeechQueue } from "../../src/lib/voice/client/speech-queue";
import type { SpeechSegment } from "../../src/lib/voice/segments";

/** A controllable stub engine + player that logs every step. */
function rig() {
  const log: string[] = [];
  const pending: Record<string, () => void> = {};
  const signals: Record<string, AbortSignal> = {};
  const failing = new Set<string>();
  const wait = (key: string, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      signals[key] = signal;
      pending[key] = resolve;
      signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    });
  const errors: string[] = [];
  const failedMessages: string[] = [];
  const played: string[] = [];
  const started: string[] = [];
  let idle = 0;
  const queue = new SpeechQueue<string>({
    synthesize: async (seg: SpeechSegment, signal) => {
      log.push(`synth ${seg.text} start`);
      await wait(`synth ${seg.text}`, signal);
      if (failing.has(seg.text)) throw new Error(`engine refused ${seg.text}`);
      log.push(`synth ${seg.text} end`);
      return `clip ${seg.text}`;
    },
    play: async (clip, signal) => {
      log.push(`play ${clip} start`);
      await wait(`play ${clip}`, signal);
      log.push(`play ${clip} end`);
    },
    onError: (err, _segment, messageId) => {
      errors.push(err.message);
      failedMessages.push(messageId);
    },
    onIdle: () => void idle++,
    onPlaying: (messageId) => void started.push(messageId),
    onPlayed: (messageId) => void played.push(messageId),
  });
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const finish = async (key: string) => {
    for (let i = 0; i < 50 && !pending[key]; i++) await tick();
    if (!pending[key]) throw new Error(`never started: ${key} — log: ${log.join(" | ")}`);
    pending[key]!();
    delete pending[key];
    await tick();
  };
  return { queue, log, finish, tick, signals, failing, errors, failedMessages, played, started, idle: () => idle };
}

const seg = (text: string): SpeechSegment => ({ text });

test("the next segment is synthesized while the current one plays — never two syntheses at once", async () => {
  const r = rig();
  r.queue.enqueue("m1", seg("A"));
  r.queue.enqueue("m1", seg("B"));
  r.queue.enqueue("m1", seg("C"));
  await r.finish("synth A");
  await r.finish("synth B");
  await r.finish("play clip A");
  await r.finish("synth C");
  await r.finish("play clip B");
  await r.finish("play clip C");

  expect(r.log).toEqual([
    "synth A start", "synth A end",
    "play clip A start", "synth B start", "synth B end",
    "play clip A end", "play clip B start", "synth C start", "synth C end",
    "play clip B end", "play clip C start", "play clip C end",
  ]);
  expect(r.idle()).toBe(1);
});

test("a segment enqueued while one plays starts synthesizing at once", async () => {
  const r = rig();
  r.queue.enqueue("m1", seg("A"));
  await r.finish("synth A");
  r.queue.enqueue("m1", seg("B"));
  await r.tick();
  expect(r.log).toEqual(["synth A start", "synth A end", "play clip A start", "synth B start"]);
});

test("barge-in stops playback and the prefetch, and nothing further is requested (AC8)", async () => {
  const r = rig();
  for (const t of ["A", "B", "C"]) r.queue.enqueue("m1", seg(t));
  await r.finish("synth A");
  await r.tick(); // A playing, B synthesizing
  r.queue.stop();
  await r.tick();
  expect(r.signals["play clip A"]!.aborted).toBe(true);
  expect(r.signals["synth B"]!.aborted).toBe(true);
  for (let i = 0; i < 5; i++) await r.tick();
  expect(r.log.filter((l) => l.includes("C"))).toEqual([]);
  expect(r.errors).toEqual([]); // stopping is not a failure

  // The queue is usable again after a stop.
  r.queue.enqueue("m2", seg("D"));
  await r.finish("synth D");
  expect(r.log.at(-1)).toBe("play clip D start");
});

test("a failed synthesis is reported once and the rest of that reply is not spoken (FR-019)", async () => {
  const r = rig();
  r.failing.add("B");
  for (const t of ["A", "B", "C"]) r.queue.enqueue("m1", seg(t));
  r.queue.enqueue("m2", seg("D"));
  await r.finish("synth A");
  await r.finish("synth B"); // fails
  await r.finish("play clip A");
  expect(r.errors).toEqual(["engine refused B"]);
  await r.finish("synth D");
  await r.finish("play clip D");
  expect(r.log.some((l) => l.includes(" C "))).toBe(false);
  expect(r.idle()).toBe(1);
});

test("each segment says which message it belonged to as it starts, ends, or fails (061: per-message settlement)", async () => {
  const r = rig();
  r.queue.enqueue("m1", seg("One."));
  r.queue.enqueue("m1", seg("Two."));
  r.queue.enqueue("m2", seg("Three."));
  r.failing.add("Three.");
  await r.finish("synth One.");
  expect(r.started).toEqual(["m1"]);
  await r.finish("synth Two.");
  await r.finish("play clip One.");
  expect(r.played).toEqual(["m1"]);
  await r.finish("synth Three.");
  await r.finish("play clip Two.");
  expect(r.played).toEqual(["m1", "m1"]);
  await r.tick();
  expect(r.failedMessages).toEqual(["m2"]);
});

// ── 070: streams (design D-9; FR-010, FR-011, G-4) ─────────────────────────
//
// `synthesize` used to settle when the clip was WHOLE, and the queue's "one
// synthesis at a time" relied on it (`speech-queue.ts` startSynthesis). A
// stream's clip is playable on its first chunk, so `synthesize` settles then —
// and the queue must still start the next synthesis only once the stream has
// ENDED (`complete`), and hand the next segment to the player once the current
// one is all on the timeline (`scheduled`), so it starts at its end exactly.

/** A rig whose clips stream: synthesize, complete, scheduled, started and
 *  played are each released by the test. */
function streamRig() {
  const log: string[] = [];
  const gates: Record<string, { resolve: () => void; reject: (e: Error) => void }> = {};
  const gate = (key: string, signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      gates[key] = { resolve, reject };
      signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    });
  const progressOf: Record<string, { scheduled(): void; started(): void }> = {};
  const errors: string[] = [];
  const played: string[] = [];
  const started: string[] = [];
  const signals: Record<string, AbortSignal> = {};
  const queue = new SpeechQueue<string>({
    synthesize: async (seg, signal) => {
      log.push(`synth ${seg.text}`);
      signals[`synth ${seg.text}`] = signal;
      await gate(`first ${seg.text}`, signal);
      return seg.text;
    },
    complete: (clip) => gate(`complete ${clip}`).then(() => void log.push(`complete ${clip}`)),
    play: async (clip, signal, progress) => {
      log.push(`play ${clip}`);
      signals[`play ${clip}`] = signal;
      progressOf[clip] = progress;
      await gate(`played ${clip}`, signal);
      log.push(`played ${clip}`);
    },
    onError: (err) => void errors.push(err.message),
    onIdle: () => void log.push("idle"),
    onPlaying: (m) => void started.push(m),
    onPlayed: (m) => void played.push(m),
  });
  const flush = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const release = async (key: string, err?: Error) => {
    for (let i = 0; i < 50 && !gates[key]; i++) await flush();
    if (!gates[key]) throw new Error(`never waited: ${key} — log: ${log.join(" | ")}`);
    const g = gates[key]!;
    delete gates[key];
    if (err) g.reject(err);
    else g.resolve();
    await flush();
  };
  return { queue, log, release, flush, progressOf, errors, played, started, signals };
}

test("070: a streamed segment plays on its first chunk; the next synthesis starts when the stream has ENDED, never on its first chunk (G-4, FR-011)", async () => {
  const r = streamRig();
  r.queue.enqueue("m1", seg("A"));
  r.queue.enqueue("m1", seg("B"));
  await r.release("first A");
  expect(r.log).toEqual(["synth A", "play A"]);
  await r.release("complete A");
  expect(r.log).toEqual(["synth A", "play A", "complete A", "synth B"]);
});

test("070: the next segment goes to the player once the current one is all scheduled — before it has played — and is 'playing' when it starts (FR-010)", async () => {
  const r = streamRig();
  r.queue.enqueue("m1", seg("A"));
  r.queue.enqueue("m2", seg("B"));
  await r.release("first A");
  await r.release("complete A");
  await r.release("first B");
  await r.release("complete B");
  expect(r.log.filter((l) => l.startsWith("play"))).toEqual(["play A"]);
  r.progressOf.A!.started();
  r.progressOf.A!.scheduled();
  await r.flush();
  expect(r.log.filter((l) => l.startsWith("play")), "B is handed over while A still plays").toEqual(["play A", "play B"]);
  expect(r.started).toEqual(["m1"]);
  await r.release("played A");
  expect(r.played).toEqual(["m1"]);
  r.progressOf.B!.started();
  expect(r.started).toEqual(["m1", "m2"]);
  r.progressOf.B!.scheduled();
  await r.release("played B");
  expect(r.played).toEqual(["m1", "m2"]);
  expect(r.log.at(-1)).toBe("idle");
});

test("070: still at most one ahead — C is not synthesized before A has played", async () => {
  const r = streamRig();
  for (const t of ["A", "B", "C"]) r.queue.enqueue("m1", seg(t));
  await r.release("first A");
  await r.release("complete A");
  await r.release("first B");
  await r.release("complete B");
  r.progressOf.A!.scheduled();
  await r.flush();
  expect(r.log.includes("synth C")).toBe(false);
  await r.release("played A");
  expect(r.log.includes("synth C")).toBe(true);
});

test("070: a stream that breaks plays out, then fails its message ONCE; the rest of that message is never synthesized; the next message is spoken (Q-3, FR-014)", async () => {
  const r = streamRig();
  r.queue.enqueue("m1", seg("A"));
  r.queue.enqueue("m1", seg("B"));
  r.queue.enqueue("m2", seg("C"));
  await r.release("first A");
  await r.release("complete A", new Error("the stream broke off"));
  expect(r.log.includes("synth B"), "the rest of the broken message is dropped at once").toBe(false);
  expect(r.errors, "the failure waits for what arrived to play").toEqual([]);
  await r.release("played A", new Error("the stream broke off"));
  expect(r.errors).toEqual(["the stream broke off"]);
  await r.release("first C");
  await r.release("complete C");
  await r.release("played C");
  expect(r.errors).toEqual(["the stream broke off"]);
  expect(r.log.includes("synth B")).toBe(false);
  expect(r.played).toEqual(["m2"]);
});

test("070: a synthesis that fails while an earlier segment still plays is reported when that one has played — never over it", async () => {
  const r = streamRig();
  r.queue.enqueue("m1", seg("A"));
  r.queue.enqueue("m2", seg("B"));
  await r.release("first A");
  await r.release("complete A");
  r.progressOf.A!.scheduled();
  await r.release("first B", new Error("engine refused B"));
  expect(r.errors).toEqual([]);
  await r.release("played A");
  expect(r.errors).toEqual(["engine refused B"]);
});

test("070: a stop while one segment plays and the next is scheduled stops both, and reports nothing", async () => {
  const r = streamRig();
  r.queue.enqueue("m1", seg("A"));
  r.queue.enqueue("m1", seg("B"));
  await r.release("first A");
  await r.release("complete A");
  await r.release("first B");
  await r.release("complete B");
  r.progressOf.A!.scheduled();
  await r.flush();
  r.queue.stop();
  await r.flush();
  expect([r.signals["play A"]!.aborted, r.signals["play B"]!.aborted]).toEqual([true, true]);
  expect(r.errors).toEqual([]);
  expect(r.log.includes("idle")).toBe(false);
});

test("070: a player that resolves a broken stream as played still fails its message — never settled spoken short", async () => {
  const r = streamRig();
  r.queue.enqueue("m1", seg("A"));
  await r.release("first A");
  await r.release("complete A", new Error("the stream broke off"));
  await r.release("played A");
  expect(r.errors).toEqual(["the stream broke off"]);
  expect(r.played).toEqual([]);
});
