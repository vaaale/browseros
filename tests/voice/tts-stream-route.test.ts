// POST /api/voice/tts streams a segment to a caller that asks (spec 070
// FR-001 – FR-008, US1, US4, US5; design D-1 – D-7).
//
//   npm run test:unit -- tests/voice/tts-stream-route.test.ts
//
// The route answered once, in JSON, after the whole clip was synthesized,
// base64-encoded and wrapped (`route.ts`, before 070):
//
//   const result = await streamSpeech(body.text, effectiveCfg, { … });
//   …
//   return NextResponse.json({ ok: true, durationMs: result.durationMs, audioUrl: result.audioUrl ?? null });
//
// so nothing reached the browser before the last byte (G-2): on the new Higgs
// server the first chunk is ready at 206 ms and was heard after ~2 s. Now a
// caller asking `stream: true` gets NDJSON — the format, the audio as it
// arrives, and a final `end` with core's exact duration or an `error` — when
// the engine can stream NOW and no audio sink is active. Everyone else gets
// today's answer, byte for byte.
//
// Through the real handler, with stub engines in the real registry.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { POST as tts } from "../../src/app/api/voice/tts/route";
import { registerVoiceEngine, unregisterVoiceEngine } from "../../src/lib/voice/engine-registry";
import type { SpeechStreamRequest, VoiceEnginePlugin } from "../../src/lib/bos-plugins/types";

const S = `tts-stream-s-${process.pid}`; // streams; takes a voice
const C = `tts-stream-c-${process.pid}`; // whole clips only
const K = `tts-stream-k-${process.pid}`; // an audio sink, when `sinkActive`

type Call = { engine: string; how: "speak" | "stream" | "sink"; text?: string; voice?: unknown; cues?: unknown; durationMs?: number };
let calls: Call[];
let env: ReturnType<typeof useTestDataDir>;
let streamable: boolean;
let sinkActive: boolean;
let seen: SpeechStreamRequest[];
/** What S's stream does: its format, and its audio. */
let behaviour: { format?: unknown; audio: (signal: AbortSignal) => AsyncIterable<Uint8Array>; refuse?: Error };

const chunk = (n: number, fill = 1) => new Uint8Array(n).fill(fill);
async function* chunks(...list: Uint8Array[]) {
  for (const c of list) yield c;
}
const FORMAT = { sampleRate: 24000, channels: 1, encoding: "pcm16" };

function streamingEngine(): VoiceEnginePlugin {
  return {
    id: S,
    displayName: "Engine S",
    voiceParams: [{
      name: "speed", type: "choice", values: ["slow", "normal", "fast"],
      earlier: { type: "number", min: 0.25, max: 4, map: [{ below: 0.95, value: "slow" }, { upTo: 1.1, value: "normal" }, { value: "fast" }] },
    }],
    cues: [{ name: "amusement", kind: "delivery" }],
    async speak(text, _config, _session, cues, voice) {
      calls.push({ engine: S, how: "speak", text, ...(voice ? { voice } : {}), ...(cues ? { cues } : {}) });
      return { durationMs: 1234, audioUrl: "data:audio/wav;base64,UklGRg==" };
    },
    async stream(request) {
      seen.push(request);
      calls.push({ engine: S, how: "stream", text: request.text, ...(request.voice ? { voice: request.voice } : {}), ...(request.cues ? { cues: request.cues } : {}) });
      if (behaviour.refuse) throw behaviour.refuse;
      return { format: (behaviour.format ?? FORMAT) as never, audio: behaviour.audio(request.signal) };
    },
    capabilities: () => ({ stream: streamable }),
    async interrupt() {},
  };
}

test.beforeEach(() => {
  env = useTestDataDir("tts-stream-route");
  calls = [];
  seen = [];
  streamable = true;
  sinkActive = false;
  behaviour = { audio: () => chunks(chunk(4800), chunk(4800), chunk(4800)) };
  writeFileSync(join(env.dir, "voice-config.json"), JSON.stringify({ ttsProvider: S, voiceOutput: "audio" }));
  registerVoiceEngine(streamingEngine());
  registerVoiceEngine({
    id: C,
    displayName: "Engine C",
    async speak(text) {
      calls.push({ engine: C, how: "speak", text });
      return { durationMs: 10, audioUrl: "data:audio/wav;base64,AAAA" };
    },
    async interrupt() {},
  });
  registerVoiceEngine({
    id: K,
    displayName: "Engine K",
    speak: async () => ({ durationMs: 0 }),
    async interrupt() {},
    isSinkActive: () => sinkActive,
    playAudio: async (audio) => void calls.push({ engine: K, how: "sink", durationMs: audio.durationMs }),
  });
});
test.afterEach(async () => {
  for (const id of [S, C, K]) unregisterVoiceEngine(id);
  await env.cleanup();
});

function request(body: Record<string, unknown>, signal?: AbortSignal) {
  return new NextRequest("http://localhost/api/voice/tts", { method: "POST", body: JSON.stringify(body), ...(signal ? { signal } : {}) });
}
async function lines(res: Response): Promise<Record<string, unknown>[]> {
  return (await res.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
}
const bytesOf = (line: Record<string, unknown>) => Buffer.from(String(line.data), "base64");

test("asked for a stream, an engine that can stream answers NDJSON: the format first, the audio in order, the exact duration last (FR-004, FR-005)", async () => {
  behaviour = { audio: () => chunks(chunk(4800, 1), chunk(4801, 2), chunk(4799, 3)) };
  const res = await tts(request({ text: "Hello.", stream: true, voice: { engine: S, id: "mira", params: { speed: 1.2 } }, cues: { delivery: ["amusement", "sigh"], marks: [] } }));
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toMatch(/^application\/x-ndjson/);
  const got = await lines(res);
  expect(got[0]).toEqual({ type: "format", sampleRate: 24000, channels: 1, encoding: "pcm16" });
  expect(got.slice(1, 4).map((l) => [l.type, bytesOf(l).length, bytesOf(l)[0]])).toEqual([["audio", 4800, 1], ["audio", 4801, 2], ["audio", 4799, 3]]);
  // 14 400 bytes of 16-bit mono at 24 kHz: 300 ms — core's count, never the engine's.
  expect(got[4]).toEqual({ type: "end", durationMs: 300, bytes: 14400 });
  expect(got).toHaveLength(5);
  // The engine got speak's arguments: today's form of the voice, its own cues only.
  expect(calls).toEqual([{ engine: S, how: "stream", text: "Hello.", voice: { id: "mira", params: { speed: "fast" } }, cues: { delivery: ["amusement"], marks: [] } }]);
  expect(seen[0]!.signal).toBeInstanceOf(AbortSignal);
});

test("a chunk is sent as it arrives — before the engine has made the next (FR-010)", async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  behaviour = {
    audio: async function* () {
      yield chunk(480);
      await held;
      yield chunk(480);
    },
  };
  const res = await tts(request({ text: "Hello.", stream: true }));
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (text.split("\n").filter(Boolean).length < 2) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`ended early: ${text}`);
    text += decoder.decode(value, { stream: true });
  }
  expect(text.split("\n").filter(Boolean).map((l) => JSON.parse(l).type)).toEqual(["format", "audio"]);
  release();
  while (!(await reader.read()).done);
});

test("not asked for a stream, a bypass call, an engine without stream, or one whose capabilities switch it off: today's JSON, by speak (FR-002, FR-004, FR-016)", async () => {
  const plain = await tts(request({ text: "One." }));
  expect(plain.headers.get("content-type")).toMatch(/^application\/json/);
  expect(await plain.json()).toEqual({ ok: true, durationMs: 1234, audioUrl: "data:audio/wav;base64,UklGRg==" });

  const bypass = await tts(request({ text: "Two.", _bypassEngine: S }));
  expect(await bypass.json()).toMatchObject({ ok: true, durationMs: 1234 });

  const whole = await tts(request({ text: "Three.", stream: true, _bypassEngine: C }));
  expect(whole.status, "a bypass is a sink's raw-audio request — a whole clip by definition (Q-7)").toBe(400);
  expect(String((await whole.json()).error)).toMatch(/stream.*_bypassEngine/);

  writeFileSync(join(env.dir, "voice-config.json"), JSON.stringify({ ttsProvider: C, voiceOutput: "audio" }));
  const noStream = await tts(request({ text: "Four.", stream: true }));
  expect(await noStream.json()).toEqual({ ok: true, durationMs: 10, audioUrl: "data:audio/wav;base64,AAAA" });

  writeFileSync(join(env.dir, "voice-config.json"), JSON.stringify({ ttsProvider: S, voiceOutput: "audio" }));
  streamable = false;
  const off = await tts(request({ text: "Five.", stream: true }));
  expect(off.headers.get("content-type")).toMatch(/^application\/json/);
  expect(await off.json()).toMatchObject({ ok: true, durationMs: 1234 });

  expect(calls.map((c) => `${c.engine === S ? "S" : "C"}:${c.how}:${c.text}`)).toEqual(["S:speak:One.", "S:speak:Two.", "C:speak:Four.", "S:speak:Five."]);
});

test("an active audio sink takes a whole clip — chosen before synthesis, so the engine is never asked to stream (FR-008, US5)", async () => {
  sinkActive = true;
  const res = await tts(request({ text: "Hello.", stream: true }));
  expect(res.headers.get("content-type")).toMatch(/^application\/json/);
  expect(await res.json()).toEqual({ ok: true, durationMs: 1234, audioUrl: null, routedTo: K });
  expect(calls.map((c) => `${c.engine === S ? "S" : "K"}:${c.how}`)).toEqual(["S:speak", "K:sink"]);
  expect(calls[1]!.durationMs).toBe(1234);
});

test("every refusal known before audio keeps today's status and voiceFailure (FR-006) — the engine's own 'no such voice' from stream() included", async () => {
  const notInstalled = await tts(request({ text: "x", stream: true, voice: { engine: "nobody-here", id: "v", label: "V", engineLabel: "Gone" } }));
  expect(notInstalled.status).toBe(503);
  expect(await notInstalled.json()).toMatchObject({ voiceFailure: true });

  const notTaken = await tts(request({ text: "x", stream: true, voice: { engine: C, id: "v" } }));
  expect(notTaken.status).toBe(422);
  expect(await notTaken.json()).toMatchObject({ voiceFailure: true });

  const badParam = await tts(request({ text: "x", stream: true, voice: { engine: S, id: "v", params: { speed: 99 } } }));
  expect(badParam.status).toBe(400);

  behaviour = { audio: () => chunks(), refuse: Object.assign(new Error("Unknown voice 'mira'. Upload a voice first."), { name: "VoiceNotFoundError", voiceId: "mira" }) };
  const gone = await tts(request({ text: "x", stream: true, voice: { engine: S, id: "mira", label: "Mira", engineLabel: "Engine S" } }));
  expect(gone.status).toBe(422);
  expect(await gone.json()).toEqual({
    error: "this conversation's voice “Mira” is a Engine S voice, and Engine S no longer has it (Unknown voice 'mira'. Upload a voice first.)",
    voiceFailure: true,
  });

  behaviour = { audio: () => chunks(), refuse: new Error("the Higgs server refused: bad request") };
  const plain = await tts(request({ text: "x", stream: true }));
  expect(plain.status).toBe(500);
  expect(await plain.json()).toEqual({ error: "the Higgs server refused: bad request" });
});

test("a stream that breaks after some audio ends in an error line, in the engine's words, after the audio that came (FR-014, US4 AS-1)", async () => {
  behaviour = {
    audio: async function* () {
      yield chunk(960);
      throw new Error("the Higgs server's stream broke off after 0.02 s of audio: socket hang up");
    },
  };
  const got = await lines(await tts(request({ text: "x", stream: true })));
  expect(got.map((l) => l.type)).toEqual(["format", "audio", "error"]);
  expect(got[2]).toEqual({ type: "error", error: "the Higgs server's stream broke off after 0.02 s of audio: socket hang up" });
});

test("a stream with no audio fails — it is never an 'end' of silence (spec edge case)", async () => {
  behaviour = { audio: () => chunks() };
  const got = await lines(await tts(request({ text: "x", stream: true })));
  expect(got.slice(1)).toEqual([{ type: "error", error: "Engine S sent no audio" }]);
});

test("a format core cannot play is refused before any audio, naming it — the rate is never guessed (design D-6)", async () => {
  for (const [format, why] of [
    [{ sampleRate: 0, channels: 1, encoding: "pcm16" }, /sample rate/],
    [{ sampleRate: 24000, channels: 3, encoding: "pcm16" }, /channels/],
    [{ sampleRate: 24000, channels: 1, encoding: "pcm24" }, /pcm16/],
  ] as const) {
    let aborted = false;
    behaviour = { format, audio: (signal) => { signal.addEventListener("abort", () => (aborted = true)); return chunks(chunk(2)); } };
    const res = await tts(request({ text: "x", stream: true }));
    expect(res.status).toBe(500);
    expect(String((await res.json()).error)).toMatch(new RegExp(`Engine S.*${why.source}`));
    expect(aborted, "the engine's request is closed").toBe(true);
  }
});

test("the browser closing the stream aborts the engine's upstream request (FR-003, FR-007)", async () => {
  let abortsSeen = 0;
  behaviour = {
    audio: async function* (signal) {
      signal.addEventListener("abort", () => abortsSeen++);
      yield chunk(480);
      await new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
    },
  };
  const res = await tts(request({ text: "x", stream: true }));
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  // Read up to the first audio line: the engine is then mid-stream, waiting.
  while (!text.includes('"audio"')) text += decoder.decode((await reader.read()).value, { stream: true });
  await reader.cancel();
  await expect.poll(() => abortsSeen, { timeout: 5_000 }).toBe(1);
  expect(seen[0]!.signal.aborted).toBe(true);
});

test("the request's own signal aborting (the client went away) aborts the engine too (FR-007)", async () => {
  const client = new AbortController();
  behaviour = {
    audio: async function* (signal) {
      yield chunk(480);
      await new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
    },
  };
  const res = await tts(request({ text: "x", stream: true }, client.signal));
  const reader = res.body!.getReader();
  await reader.read();
  client.abort();
  await expect.poll(() => seen[0]!.signal.aborted).toBe(true);
});
