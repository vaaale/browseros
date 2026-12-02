// The desktop speaker speaks a STREAM: the real SpeechController, with the
// real engine call and player — fetch answering what POST /api/voice/tts
// answers, the one AudioTimeline on a fake AudioContext (spec 070 US1, US2,
// US4, FR-009 – FR-014; design D-8, D-9).
//
//   npm run test:unit -- tests/voice/desktop-speech-stream.test.ts
//
// Before 070 the desktop read every answer as JSON and played it with
// `new Audio(url)` (`desktop-speech.ts`):
//
//   const result = (await res.json()) as { …durationMs?: number; audioUrl?: string | null… };
//   return { audioUrl: result.audioUrl ?? null, durationMs: result.durationMs ?? 3000 };
//
// so nothing was heard before the whole segment had arrived, and an answer
// without a duration became a made-up 3 s (G-5). Asserted on ORDER and on the
// fake clock, never on wall-clock time.

import { test, expect } from "@playwright/test";
import { SpeechController, type RunSnapshot, type RunSpeechSource } from "../../src/lib/voice/client/speech-controller";
import { createSpeechClient } from "../../src/lib/voice/client/speech-client";
import { AudioTimeline } from "../../src/lib/voice/client/audio-timeline";
import type { SpeechSettlement } from "../../src/lib/voice/speech-settlement";
import { fakeContext, flush, pcm } from "./_fake-audio";

const enc = new TextEncoder();
const line = (o: unknown) => enc.encode(JSON.stringify(o) + "\n");
const FORMAT = { type: "format", sampleRate: 24000, channels: 1, encoding: "pcm16" };
const audio = (ms: number) => ({ type: "audio", data: Buffer.from(pcm(ms)).toString("base64") });

/** A fetch answering the TTS route: each request gets a stream the test writes. */
function routeStub() {
  const requests: { body: Record<string, unknown>; signal: AbortSignal }[] = [];
  const answers: { write(o: unknown): Promise<void>; close(): Promise<void>; cut(err: Error): Promise<void> }[] = [];
  let json: unknown = null;
  const fetchStub = (async (_url: string, init: RequestInit) => {
    requests.push({ body: JSON.parse(String(init.body)), signal: init.signal! });
    if (json) return new Response(JSON.stringify(json), { headers: { "content-type": "application/json" } });
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
    init.signal!.addEventListener("abort", () => controller.error(Object.assign(new Error("aborted"), { name: "AbortError" })));
    answers.push({
      write: async (o) => {
        controller.enqueue(line(o));
        await flush();
      },
      close: async () => {
        controller.close();
        await flush();
      },
      cut: async (err) => {
        controller.error(err);
        await flush();
      },
    });
    return new Response(body, { headers: { "content-type": "application/x-ndjson; charset=utf-8" } });
  }) as unknown as typeof fetch;
  return { fetchStub, requests, answers, answerJson: (v: unknown) => void (json = v) };
}

function desk() {
  const route = routeStub();
  const audioCtx = fakeContext();
  const client = createSpeechClient({ fetch: route.fetchStub, timeline: new AudioTimeline({ createContext: () => audioCtx.ctx }) });
  const settled: SpeechSettlement[] = [];
  const interrupts: (string | undefined)[] = [];
  const controller = new SpeechController({
    ...client,
    renew: async () => ({ unknown: [] }),
    settle: async (_caller, _claim, s) => void settled.push(s),
    vocabulary: () => [],
    speakMode: () => "all",
    every: () => () => undefined,
    reportFailure: () => undefined,
    interrupt: (engine) => void interrupts.push(engine),
  });
  return { route, audio: audioCtx, controller, settled, interrupts };
}

/** A run that has said one finished message. */
function said(text: string, id = "m1"): RunSpeechSource {
  return {
    subscribe(cb: (s: RunSnapshot) => void) {
      cb({ messages: [{ id, text, cues: [], final: true }], ended: true });
      return () => undefined;
    },
  };
}

const waitFor = async (what: () => boolean, label: string) => {
  for (let i = 0; i < 50 && !what(); i++) await flush();
  if (!what()) throw new Error(`never: ${label}`);
};

test("a streamed segment is scheduled after its first chunk — before the second exists — and settles spoken ONCE at its last sample (US1, FR-010, FR-012)", async () => {
  const d = desk();
  d.controller.speak({ runId: "r1", claimId: "c1", caller: "bos", source: said("Hello there."), voice: null });
  await waitFor(() => d.route.answers.length === 1, "the TTS request");
  expect(d.route.requests[0]!.body).toMatchObject({ text: "Hello there.", stream: true });
  const answer = d.route.answers[0]!;
  await answer.write(FORMAT);
  await answer.write(audio(100));
  expect(d.audio.sources.map((s) => s.at), "audio is on the timeline with one chunk in").toEqual([0.02]);
  await answer.write(audio(100));
  expect(d.audio.sources.map((s) => s.at)).toEqual([0.02, expect.closeTo(0.12, 9)]);
  await answer.write({ type: "end", durationMs: 200, bytes: 9600 });
  await answer.close();
  await d.audio.advance(0.1);
  expect(d.settled, "not before its last sample").toEqual([]);
  await d.audio.advance(0.25);
  expect(d.settled).toEqual([{ messageId: "m1", outcome: "spoken" }]);
  await d.audio.advance(1);
  expect(d.settled).toHaveLength(1);
});

test("a connection cut mid-stream plays out what arrived, then fails the message naming what broke (US4 AS-2, Q-3)", async () => {
  const d = desk();
  d.controller.speak({ runId: "r1", claimId: "c1", caller: "bos", source: said("Hello there."), voice: null });
  await waitFor(() => d.route.answers.length === 1, "the TTS request");
  await d.route.answers[0]!.write(FORMAT);
  await d.route.answers[0]!.write(audio(100));
  await d.route.answers[0]!.cut(new TypeError("network error"));
  expect(d.settled, "the audio that arrived is still playing").toEqual([]);
  await d.audio.advance(0.2);
  expect(d.settled).toEqual([{ messageId: "m1", outcome: "failed", error: "the speech stream was cut off after 0.1 s of audio: network error" }]);
});

test("the engine's failure mid-stream fails the message in the engine's words; a stream that just stops is named too (US4 AS-1, FR-005)", async () => {
  const d = desk();
  d.controller.speak({ runId: "r1", claimId: "c1", caller: "bos", source: said("One."), voice: null });
  await waitFor(() => d.route.answers.length === 1, "the first TTS request");
  await d.route.answers[0]!.write(FORMAT);
  await d.route.answers[0]!.write({ type: "error", error: "the Higgs server's stream broke off after 0 s of audio: reset" });
  await d.route.answers[0]!.close();
  await d.audio.advance(0.5);
  expect(d.settled).toEqual([{ messageId: "m1", outcome: "failed", error: "the Higgs server's stream broke off after 0 s of audio: reset" }]);

  d.controller.speak({ runId: "r2", claimId: "c2", caller: "bos", source: said("Two.", "m2"), voice: null });
  await waitFor(() => d.route.answers.length === 2, "the second TTS request");
  await d.route.answers[1]!.write(FORMAT);
  await d.route.answers[1]!.write(audio(50));
  await d.route.answers[1]!.close();
  await d.audio.advance(1);
  expect(d.settled[1]).toEqual({ messageId: "m2", outcome: "failed", error: "the speech stream ended without its final record after 0.05 s of audio" });
});

test("an answer for audio played elsewhere without a duration fails, naming it — never a made-up 3 s (FR-012, G-5)", async () => {
  const d = desk();
  d.route.answerJson({ ok: true, audioUrl: null });
  d.controller.speak({ runId: "r1", claimId: "c1", caller: "bos", source: said("Hello."), voice: null });
  await waitFor(() => d.settled.length === 1, "a settlement");
  expect(d.settled).toEqual([{ messageId: "m1", outcome: "failed", error: "the TTS route answered without a duration for audio played elsewhere" }]);
});

test("a stop mid-stream silences every scheduled source, aborts the request, interrupts the engine, and settles stopped once (US2 AS-1, FR-013)", async () => {
  const d = desk();
  d.controller.speak({ runId: "r1", claimId: "c1", caller: "bos", source: said("Hello there."), voice: { engine: "higgs-tts", id: "mira" } });
  await waitFor(() => d.route.answers.length === 1, "the TTS request");
  await d.route.answers[0]!.write(FORMAT);
  await d.route.answers[0]!.write(audio(300));
  await d.route.answers[0]!.write(audio(300));
  d.controller.stopAll();
  await flush();
  expect(d.audio.sources.every((s) => s.stopped)).toBe(true);
  expect(d.route.requests[0]!.signal.aborted).toBe(true);
  expect(d.interrupts).toEqual(["higgs-tts"]);
  await d.audio.advance(2);
  expect(d.settled).toEqual([{ messageId: "m1", outcome: "stopped" }]);
});

test("two segments: the second's request starts when the first stream has ENDED, and it plays at the first's end exactly (G-4, SC-002)", async () => {
  const d = desk();
  d.controller.speak({ runId: "r1", claimId: "c1", caller: "bos", source: said("One. Two three."), voice: null });
  await waitFor(() => d.route.answers.length === 1, "the first TTS request");
  await d.route.answers[0]!.write(FORMAT);
  await d.route.answers[0]!.write(audio(200));
  expect(d.route.requests, "no second request on the first's first chunk").toHaveLength(1);
  await d.route.answers[0]!.write({ type: "end", durationMs: 200, bytes: 9600 });
  await d.route.answers[0]!.close();
  await waitFor(() => d.route.answers.length === 2, "the second TTS request");
  await d.route.answers[1]!.write(FORMAT);
  await d.route.answers[1]!.write(audio(100));
  expect(d.audio.sources.map((s) => s.at)).toEqual([0.02, expect.closeTo(0.22, 9)]);
  await d.route.answers[1]!.write({ type: "end", durationMs: 100, bytes: 4800 });
  await d.route.answers[1]!.close();
  await d.audio.advance(0.4);
  expect(d.settled).toEqual([{ messageId: "m1", outcome: "spoken" }]);
});
