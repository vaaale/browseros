// The desktop's one speaker: requests in order, stops that settle, a settlement
// per message (spec 061 US2, US3, FR-001 – FR-004a, FR-007, C-2; design §3.1).
//
//   npm run test:unit -- tests/voice/speech-controller.test.ts
//
// Speech belonged to a chat WINDOW: `useVoice` owned the queue, the player and
// the per-message cursor, and the Assistant and Build Studio each mounted one,
// so two live replies were spoken over each other — and an app had no speaker
// at all. The controller is the desktop's only one. Requests are served in the
// order they were made (C-2), each message settles exactly once, and a stop
// settles what plays AND what waits.
//
// Asserted on the ORDER of events, never on wall-clock time.

import { test, expect } from "@playwright/test";
import { SpeechController, VoiceFailureError, type RunSnapshot, type RunSpeechSource, type SpeechCaller, type SpeechState } from "../../src/lib/voice/client/speech-controller";
import type { SpeechSegment } from "../../src/lib/voice/segments";
import type { SpeechSettlement } from "../../src/lib/voice/speech-settlement";
import type { SpeakMode } from "../../src/lib/voice/types";

const APP: SpeechCaller = { item: "roleplay" };

function rig(opts: { speak?: SpeakMode } = {}) {
  const log: string[] = [];
  const pending: Record<string, () => void> = {};
  const failing = new Set<string>();
  const settled: { caller: string; claimId: string; s: SpeechSettlement }[] = [];
  const renewals: { caller: string; ids: string[] }[] = [];
  const unknownClaims = new Set<string>();
  let renewTick: (() => void) | null = null;
  const wait = (key: string, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      pending[key] = resolve;
      signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    });
  const name = (c: SpeechCaller) => (c === "bos" ? "bos" : c.item);
  const controller = new SpeechController<string>({
    synthesize: async (seg: SpeechSegment) => {
      if (failing.has(seg.text)) throw new Error(`engine refused ${seg.text}`);
      return seg.text;
    },
    play: async (clip, signal) => {
      log.push(`play ${clip}`);
      await wait(clip, signal);
    },
    renew: async (caller, ids) => {
      renewals.push({ caller: name(caller), ids });
      return { unknown: ids.filter((id) => unknownClaims.has(id)) };
    },
    settle: async (caller, claimId, s) => void settled.push({ caller: name(caller), claimId, s }),
    vocabulary: () => [],
    speakMode: () => opts.speak ?? "all",
    every: (_ms, fn) => {
      renewTick = fn;
      return () => (renewTick = null);
    },
    reportFailure: (what, err) => log.push(`failure ${what}: ${err.message}`),
    interrupt: () => void log.push("interrupt"),
  });
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const flush = async () => {
    for (let i = 0; i < 10; i++) await tick();
  };
  /** Let `clip` finish playing. */
  const finish = async (clip: string) => {
    for (let i = 0; i < 50 && !pending[clip]; i++) await tick();
    if (!pending[clip]) throw new Error(`never played: ${clip} — log: ${log.join(" | ")}`);
    pending[clip]!();
    delete pending[clip];
    await flush();
  };
  return {
    controller, log, finish, flush, failing, settled, renewals, unknownClaims,
    renew: async () => {
      renewTick?.();
      await flush();
    },
    outcomes: () => settled.map((x) => `${x.s.messageId}:${x.s.outcome}`),
  };
}

/** A run whose text the test pushes. */
function source() {
  let cb: ((s: RunSnapshot) => void) | null = null;
  let last: RunSnapshot = { messages: [], ended: false };
  const src: RunSpeechSource = {
    subscribe(fn) {
      cb = fn;
      fn(last);
      return () => (cb = null);
    },
  };
  return {
    src,
    push(messages: { id: string; text: string; final?: boolean }[], ended = false) {
      last = { messages: messages.map((m) => ({ id: m.id, text: m.text, cues: [], final: m.final ?? false })), ended };
      cb?.(last);
    },
  };
}

test("two requests are spoken in the order they were made, never interleaved (C-2)", async () => {
  const r = rig();
  const a = source();
  const b = source();
  r.controller.speak({ runId: "ra", claimId: "ca", caller: "bos", source: a.src });
  r.controller.speak({ runId: "rb", claimId: "cb", caller: APP, source: b.src });

  a.push([{ id: "a1", text: "Assistant one. " }]);
  // The app's reply arrives complete while the Assistant's is still streaming…
  b.push([{ id: "b1", text: "App one.", final: true }], true);
  await r.flush();
  await r.finish("Assistant one.");
  // …and waits: nothing of it plays while the Assistant's run is unfinished.
  a.push([{ id: "a1", text: "Assistant one. Assistant two.", final: true }], true);
  await r.finish("Assistant two.");
  await r.finish("App one.");
  expect(r.log).toEqual(["play Assistant one.", "play Assistant two.", "play App one."]);
  expect(r.outcomes()).toEqual(["a1:spoken", "b1:spoken"]);
  expect(r.settled.map((x) => [x.caller, x.claimId])).toEqual([["bos", "ca"], ["roleplay", "cb"]]);
});

test("stopAll settles what plays AND what waits, and later messages of a stopped run settle at once", async () => {
  const r = rig();
  const a = source();
  const b = source();
  r.controller.speak({ runId: "ra", claimId: "ca", caller: "bos", source: a.src });
  r.controller.speak({ runId: "rb", claimId: "cb", caller: APP, source: b.src });
  a.push([{ id: "a1", text: "One. " }]);
  b.push([{ id: "b1", text: "Waiting.", final: true }], true);
  await r.flush();
  expect(r.log).toEqual(["play One."]);

  r.controller.stopAll();
  await r.flush();
  // a1 is still streaming: the server learns of it only when the run
  // finalizes it, so its `stopped` is reported then (next test).
  expect(r.outcomes()).toEqual(["b1:stopped"]);
  // The engine is told to stop too (a GPU mid-synthesis), once.
  expect(r.log).toEqual(["play One.", "interrupt"]);
  // The Assistant's run is still streaming: what it says next is not spoken.
  a.push([{ id: "a1", text: "One. Two.", final: true }, { id: "a2", text: "More.", final: true }], true);
  await r.flush();
  expect(r.log).toEqual(["play One.", "interrupt"]);
  expect(r.outcomes()).toEqual(["b1:stopped", "a1:stopped", "a2:stopped"]);
});

test("an app's stop ends only its own speech; the next request starts", async () => {
  const r = rig();
  const app = source();
  const bos = source();
  r.controller.speak({ runId: "rp", claimId: "cp", caller: APP, source: app.src });
  r.controller.speak({ runId: "rq", claimId: "cq", caller: "bos", source: bos.src });
  app.push([{ id: "p1", text: "Character speaking. " }]);
  bos.push([{ id: "q1", text: "Assistant next.", final: true }], true);
  await r.flush();
  r.controller.stopCaller({ item: "someone-else" });
  await r.flush();
  expect(r.outcomes()).toEqual([]);

  r.controller.stopCaller(APP);
  await r.finish("Assistant next.");
  expect(r.log).toEqual(["play Character speaking.", "interrupt", "play Assistant next."]);
  expect(r.outcomes()).toEqual(["q1:spoken"]);
  app.push([{ id: "p1", text: "Character speaking. Still going.", final: true }], true);
  await r.flush();
  expect(r.outcomes()).toEqual(["q1:spoken", "p1:stopped"]);
});

test("a failed segment settles its message failed with the engine's message; the next message is spoken", async () => {
  const r = rig();
  const a = source();
  const states: SpeechState[] = [];
  r.controller.onState(APP, (s) => states.push(s));
  r.failing.add("Broken.");
  r.controller.speak({ runId: "ra", claimId: "ca", caller: APP, source: a.src });
  a.push([{ id: "m1", text: "Broken.", final: true }, { id: "m2", text: "Fine.", final: true }], true);
  await r.finish("Fine.");
  expect(r.settled.map((x) => [x.s.messageId, x.s.outcome, x.s.error])).toEqual([
    ["m1", "failed", "engine refused Broken."],
    ["m2", "spoken", undefined],
  ]);
  expect(states.some((s) => s.error === "engine refused Broken.")).toBe(true);
});

test("a final message with nothing to read settles spoken at once — a tool step, or narration under Speak: quoted", async () => {
  const r = rig({ speak: "quoted" });
  const a = source();
  r.controller.speak({ runId: "ra", claimId: "ca", caller: APP, source: a.src });
  a.push([{ id: "t1", text: "", final: true }, { id: "n1", text: "*She looks away.*", final: true }, { id: "d1", text: '"Fine."', final: true }], true);
  await r.flush();
  expect(r.outcomes()).toEqual(["t1:spoken", "n1:spoken"]);
  await r.finish("Fine.");
  expect(r.outcomes()).toEqual(["t1:spoken", "n1:spoken", "d1:spoken"]);
});

test("claims are renewed while held — playing or waiting — per caller, and not after their run is settled", async () => {
  const r = rig();
  const a = source();
  const b = source();
  r.controller.speak({ runId: "ra", claimId: "ca", caller: "bos", source: a.src });
  r.controller.speak({ runId: "rb", claimId: "cb", caller: APP, source: b.src });
  r.controller.speak({ runId: "rc", claimId: null, caller: APP, source: source().src });
  a.push([{ id: "a1", text: "One.", final: true }], true);
  b.push([{ id: "b1", text: "Two.", final: true }], true);
  await r.renew();
  expect(r.renewals.sort((x, y) => x.caller.localeCompare(y.caller))).toEqual([
    { caller: "bos", ids: ["ca"] },
    { caller: "roleplay", ids: ["cb"] },
  ]);
  await r.finish("One.");
  r.renewals.length = 0;
  await r.renew();
  expect(r.renewals).toEqual([{ caller: "roleplay", ids: ["cb"] }]);
});

test("a claim the server no longer holds ends its job, and the next request starts", async () => {
  const r = rig();
  const a = source();
  const b = source();
  r.controller.speak({ runId: "ra", claimId: "ca", caller: APP, source: a.src });
  r.controller.speak({ runId: "rb", claimId: "cb", caller: "bos", source: b.src });
  a.push([{ id: "a1", text: "Forgotten. " }]);
  b.push([{ id: "b1", text: "Next.", final: true }], true);
  await r.flush();
  r.unknownClaims.add("ca");
  await r.renew();
  await r.finish("Next.");
  expect(r.log).toEqual(["play Forgotten.", "interrupt", "play Next."]);
  // Nobody waits on "ca" any more, so nothing is reported for it.
  expect(r.outcomes()).toEqual(["b1:spoken"]);
});

test("a request without a claim is spoken and reports nothing", async () => {
  const r = rig();
  const a = source();
  r.controller.speak({ runId: "ra", claimId: null, caller: "bos", source: a.src });
  a.push([{ id: "a1", text: "Hello.", final: true }], true);
  await r.finish("Hello.");
  expect(r.settled).toEqual([]);
});

test("state is told per caller; 'any' follows whoever speaks", async () => {
  const r = rig();
  const a = source();
  const app: boolean[] = [];
  const any: boolean[] = [];
  r.controller.onState(APP, (s) => app.push(s.speaking));
  r.controller.onState("any", (s) => any.push(s.speaking));
  r.controller.speak({ runId: "ra", claimId: null, caller: "bos", source: a.src });
  a.push([{ id: "a1", text: "Hello.", final: true }], true);
  await r.finish("Hello.");
  expect(any).toContain(true);
  expect(any.at(-1)).toBe(false);
  expect(app).not.toContain(true);
});

test("a message the run discarded (a cancelled stream) settles stopped here, and is not reported — the server never knew it", async () => {
  const r = rig();
  const a = source();
  const b = source();
  r.controller.speak({ runId: "ra", claimId: "ca", caller: "bos", source: a.src });
  r.controller.speak({ runId: "rb", claimId: "cb", caller: "bos", source: b.src });
  a.push([{ id: "a1", text: "Half a reply. And then" }]);
  b.push([{ id: "b1", text: "Next.", final: true }], true);
  await r.flush();
  // Cancelled: the chat store drops the stream, and the run ends.
  a.push([], true);
  await r.finish("Half a reply.");
  await r.finish("Next.");
  expect(r.log).toEqual(["play Half a reply.", "play Next."]);
  expect(r.outcomes()).toEqual(["b1:spoken"]);
});

test("a message stopped while still streaming is reported once it is final — the server knows it only then", async () => {
  const r = rig();
  const a = source();
  r.controller.speak({ runId: "ra", claimId: "ca", caller: "bos", source: a.src });
  a.push([{ id: "a1", text: "Streaming. And" }]);
  await r.flush();
  r.controller.stopAll();
  await r.flush();
  expect(r.outcomes()).toEqual([]);
  a.push([{ id: "a1", text: "Streaming. And done.", final: true }], true);
  await r.flush();
  expect(r.outcomes()).toEqual(["a1:stopped"]);
});

// ── 066: a voice per conversation ──────────────────────────────────────────
//
// The controller had one voice — the engine call took a segment and nothing
// else (`synthesize(segment, signal)`), the segmenter was built with the
// GLOBAL engine's vocabulary, and a stop interrupted the global engine. A
// request now carries its conversation's voice, and every segment of it is
// synthesized, segmented and stopped by that voice's engine.

function voiceRig() {
  const seen: { text: string; voice: string | null }[] = [];
  const vocab: (string | undefined)[] = [];
  const interrupts: (string | undefined)[] = [];
  const pending: Record<string, () => void> = {};
  let fail: Error | null = null;
  const states: SpeechState[] = [];
  const settled: { outcome: string; error?: string }[] = [];
  const controller = new SpeechController<string>({
    synthesize: async (seg: SpeechSegment, voice: { engine: string; id: string } | null) => {
      if (fail) throw fail;
      seen.push({ text: seg.text, voice: voice ? `${voice.engine}/${voice.id}` : null });
      return seg.text;
    },
    play: (clip, signal) =>
      new Promise<void>((resolve, reject) => {
        pending[clip] = resolve;
        signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      }),
    renew: async () => ({ unknown: [] }),
    settle: async (_caller, _claim, s) => void settled.push({ outcome: s.outcome, ...(s.error ? { error: s.error } : {}) }),
    vocabulary: (engine: string | undefined) => {
      vocab.push(engine);
      return engine === "A" ? [{ name: "sigh", kind: "positional" as const }] : [];
    },
    speakMode: () => "all",
    every: () => () => undefined,
    reportFailure: () => undefined,
    interrupt: (engine: string | undefined) => void interrupts.push(engine),
  });
  controller.onState("bos", (s) => states.push(s));
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const finish = async (clip: string) => {
    for (let i = 0; i < 50 && !pending[clip]; i++) await new Promise((r) => setTimeout(r, 0));
    if (!pending[clip]) throw new Error(`never played: ${clip}`);
    pending[clip]!();
    delete pending[clip];
    await flush();
  };
  return { controller, seen, vocab, interrupts, states, settled, flush, finish, failWith: (e: Error) => (fail = e) };
}

test("066: each request's voice reaches synthesize on EVERY segment, in order; no voice is the global one (SC-001)", async () => {
  const r = voiceRig();
  const a = source();
  const b = source();
  r.controller.speak({ runId: "ra", claimId: "ca", caller: "bos", source: a.src, voice: { engine: "A", id: "x" } });
  r.controller.speak({ runId: "rb", claimId: "cb", caller: APP, source: b.src, voice: null });
  a.push([{ id: "a1", text: "One. Two. Three.", final: true }], true);
  b.push([{ id: "b1", text: "Four. Five.", final: true }], true);
  await r.flush();
  for (const clip of ["One.", "Two. Three.", "Four.", "Five."]) await r.finish(clip);
  expect(r.seen).toEqual([
    { text: "One.", voice: "A/x" },
    { text: "Two. Three.", voice: "A/x" },
    { text: "Four.", voice: null },
    { text: "Five.", voice: null },
  ]);
});

test("066: each message is segmented with its voice's engine's vocabulary (FR-004a)", async () => {
  const r = voiceRig();
  const a = source();
  const b = source();
  r.controller.speak({ runId: "ra", claimId: null, caller: "bos", source: a.src, voice: { engine: "A", id: "x" } });
  r.controller.speak({ runId: "rb", claimId: null, caller: "bos", source: b.src, voice: null });
  a.push([{ id: "a1", text: "Hi.", final: true }], true);
  b.push([{ id: "b1", text: "Yo.", final: true }], true);
  await r.flush();
  expect(r.vocab).toEqual(["A", undefined]);
});

test("066: a stop while A's voice plays interrupts engine A — not the global engine", async () => {
  const r = voiceRig();
  const a = source();
  r.controller.speak({ runId: "ra", claimId: null, caller: "bos", source: a.src, voice: { engine: "A", id: "x" } });
  a.push([{ id: "a1", text: "Speaking now.", final: true }], true);
  await r.flush();
  r.controller.stopAll();
  expect(r.interrupts).toEqual(["A"]);

  const b = source();
  r.controller.speak({ runId: "rb", claimId: null, caller: "bos", source: b.src, voice: null });
  b.push([{ id: "b1", text: "Global now.", final: true }], true);
  await r.flush();
  r.controller.stopAll();
  expect(r.interrupts).toEqual(["A", undefined]);
});

test("066: a voice failure reaches the caller's state flagged, with the message (C-3)", async () => {
  const r = voiceRig();
  const a = source();
  r.failWith(new VoiceFailureError("this conversation's voice “Mira” is a Higgs voice, and Higgs is not installed"));
  r.controller.speak({ runId: "ra", claimId: null, caller: "bos", source: a.src, voice: { engine: "H", id: "mira" } });
  a.push([{ id: "a1", text: "Hello.", final: true }], true);
  await r.flush();
  expect(r.states.at(-1)).toMatchObject({ speaking: false, voiceFailure: true, error: "this conversation's voice “Mira” is a Higgs voice, and Higgs is not installed" });
});

test("067: a voice its engine no longer has reaches the caller's state as a voice failure, and the message settles failed", async () => {
  // What desktop-speech's synthesize throws for the route's 422 + voiceFailure
  // (VoiceNotFoundError, 067 ADR-8). Green on arrival: it pins the chain —
  // the route's flag, the speaker's state, the settlement — not new code.
  const r = voiceRig();
  const a = source();
  const words = "this conversation's voice “Mira” is a Higgs Audio v3 voice, and Higgs Audio v3 no longer has it (Voice 'mira' not found)";
  r.failWith(new VoiceFailureError(words));
  r.controller.speak({ runId: "ra", claimId: "claim-1", caller: "bos", source: a.src, voice: { engine: "higgs-tts", id: "mira" } });
  a.push([{ id: "a1", text: "Hello.", final: true }], true);
  await r.flush();
  expect(r.states.at(-1)).toMatchObject({ speaking: false, voiceFailure: true, error: words });
  expect(r.settled).toEqual([{ outcome: "failed", error: words }]);
});

test("a failure names the run and message that failed — the playing fields are gone by then (role-play R4, G-7 attribution)", async () => {
  // Found by role-play's character-voice e2e: an app's voice state names the
  // run and message only while speech PLAYS (`stateFor`). A failure arrives
  // after, with neither, so an app with two chats cannot tell whose voice
  // failed, and its voice banner has nowhere to go. The failed ones ride
  // beside the error, in fields of their own: `runId`/`messageId` keep
  // meaning "what is playing now".
  const r = voiceRig();
  const a = source();
  r.failWith(new VoiceFailureError("this conversation's voice “Mira” is a Higgs voice, and Higgs is not installed"));
  r.controller.speak({ runId: "ra", claimId: null, caller: "bos", source: a.src, voice: { engine: "H", id: "mira" } });
  a.push([{ id: "a1", text: "Hello.", final: true }], true);
  await r.flush();
  const last = r.states.at(-1);
  expect(last).toMatchObject({ speaking: false, voiceFailure: true, failedRunId: "ra", failedMessageId: "a1" });
  expect(last?.runId, "nothing is playing").toBeUndefined();
});

// 061 FR-021a (amended 2026-10-26): whether a caller has speech WAITING, not
// only playing. Found building role-play's Stop (FR-028b), which is disabled
// "while Role Play is silent": `speaking` is true only while a clip PLAYS, so
// it is false while the first segment is still being synthesized (seconds on
// a GPU engine), between segments when synthesis is slower than playback, and
// while the app's request waits behind another caller's — every moment the
// user has something to stop, Stop was disabled. `pending` is what `stop()`
// would silence: a live request of this caller, playing or waiting.
test("pending: true while the caller has speech playing or waiting — false once it is spoken or stopped (FR-021a)", async () => {
  const r = rig();
  const states: SpeechState[] = [];
  r.controller.onState(APP, (s) => states.push(s));
  const last = () => states.at(-1)!;
  expect(last()).toMatchObject({ speaking: false, pending: false });

  const a = source();
  const b = source();
  r.controller.speak({ runId: "ra", claimId: "ca", caller: "bos", source: a.src });
  r.controller.speak({ runId: "rb", claimId: null, caller: APP, source: b.src });
  a.push([{ id: "a1", text: "Assistant.", final: true }], true);
  b.push([{ id: "b1", text: "Waiting its turn.", final: true }], true);
  await r.flush();
  // The Assistant plays; the app's request waits behind it: nothing of the
  // app's plays, and yet there is something to stop.
  expect(last()).toMatchObject({ speaking: false, pending: true });

  r.controller.stopCaller(APP);
  await r.flush();
  expect(last()).toMatchObject({ speaking: false, pending: false });
  await r.finish("Assistant.");

  // Spoken to the end: nothing left.
  const c = source();
  r.controller.speak({ runId: "rc", claimId: null, caller: APP, source: c.src });
  expect(last().pending, "a request is pending from the moment it is made").toBe(true);
  c.push([{ id: "c1", text: "Said.", final: true }], true);
  await r.flush();
  expect(last()).toMatchObject({ speaking: true, pending: true });
  await r.finish("Said.");
  expect(last()).toMatchObject({ speaking: false, pending: false });
});

test("pending is the caller's own: another caller's speech never makes it true (FR-021a)", async () => {
  const r = rig();
  const states: SpeechState[] = [];
  r.controller.onState(APP, (s) => states.push(s));
  const a = source();
  r.controller.speak({ runId: "ra", claimId: "ca", caller: "bos", source: a.src });
  a.push([{ id: "a1", text: "Assistant.", final: true }], true);
  await r.flush();
  expect(states.at(-1)).toMatchObject({ speaking: false, pending: false });
});
