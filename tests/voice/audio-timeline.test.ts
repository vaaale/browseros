// The desktop's one audio timeline (spec 070 FR-009, FR-010, FR-013, SC-002;
// design D-12).
//
//   npm run test:unit -- tests/voice/audio-timeline.test.ts
//
// Before 070 the desktop played each segment with `new Audio(clip.audioUrl)`
// and waited for `onended` (`desktop-speech.ts`): one element per segment, so
// a gap between sentences was built in, and Settings → Voice had a second
// player of its own. Now every segment — a streamed one chunk by chunk, a
// whole clip, a clip played elsewhere — is scheduled on ONE AudioContext's
// clock, each buffer at the previous one's end exactly.
//
// A fake AudioContext whose clock the test moves: asserted on the times
// buffers are scheduled at, never on wall-clock time.

import { test, expect } from "@playwright/test";
import { AudioTimeline, type AudioContextLike, type PlaybackProgress, type TimelineClip } from "../../src/lib/voice/client/audio-timeline";
import { fakeContext, flush, pcm, pushStream } from "./_fake-audio";

const MONO = { sampleRate: 24000, channels: 1 as const, encoding: "pcm16" as const };

function progress() {
  const log: string[] = [];
  const p: PlaybackProgress = { scheduled: () => void log.push("scheduled"), started: () => void log.push("started") };
  return { p, log };
}

function timeline(ctx: AudioContextLike, made: { count: number } = { count: 0 }) {
  return new AudioTimeline({
    createContext: () => {
      made.count++;
      return ctx;
    },
  });
}

test("a streamed segment is scheduled on its first chunk — before the next has arrived — and its chunks abut exactly (FR-010, SC-002)", async () => {
  const { ctx, sources, advance } = fakeContext();
  const t = timeline(ctx);
  const s = pushStream();
  const { p, log } = progress();
  let played = false;
  void t.play({ kind: "stream", format: MONO, chunks: s.chunks }, new AbortController().signal, p).then(() => (played = true));
  await s.push(pcm(100));
  expect(sources.map((x) => x.at), "the first chunk is on the timeline before the second exists").toEqual([0.02]);
  await s.push(pcm(100));
  await s.push(pcm(50));
  const starts = sources.map((x) => x.at!);
  expect(starts[1]).toBeCloseTo(0.12, 9);
  expect(starts[2]).toBeCloseTo(0.22, 9);
  expect(log, "its first sample sounds now; it is not all scheduled yet").toEqual(["started"]);
  await s.end();
  expect(log, "scheduled once the stream has ended").toEqual(["started", "scheduled"]);
  await advance(0.2);
  expect(played).toBe(false);
  await advance(0.27);
  expect(played, "played when its LAST sample has played (FR-012)").toBe(true);
});

test("the next segment starts at the previous segment's end exactly — streams and whole clips alike (US1 AS-2)", async () => {
  const { ctx, sources } = fakeContext();
  const t = timeline(ctx);
  const signal = new AbortController().signal;
  const a = pushStream();
  void t.play({ kind: "stream", format: MONO, chunks: a.chunks }, signal, progress().p);
  await a.push(pcm(200));
  await a.end();
  // A whole clip of 300 "ms" (the fake decodes N bytes as N ms).
  void t.play({ kind: "audio", audioUrl: `data:audio/wav;base64,${Buffer.alloc(300).toString("base64")}` }, signal, progress().p);
  await flush();
  const b = pushStream();
  void t.play({ kind: "stream", format: MONO, chunks: b.chunks }, signal, progress().p);
  await b.push(pcm(100));
  expect(sources.map((x) => x.at!)).toEqual([0.02, expect.closeTo(0.22, 9), expect.closeTo(0.52, 9)]);
});

test("a chunk that ends mid-sample keeps the odd byte for the next — never half a sample (spec edge case)", async () => {
  const { ctx, sources } = fakeContext();
  const t = timeline(ctx);
  const s = pushStream();
  void t.play({ kind: "stream", format: MONO, chunks: s.chunks }, new AbortController().signal, progress().p);
  const whole = pcm(1, 24000, 0x1234); // 24 frames, 48 bytes
  await s.push(whole.subarray(0, 5)); // two samples and half of the third
  await s.push(whole.subarray(5));
  expect(sources.map((x) => x.samples.length)).toEqual([2, 22]);
  expect(sources.flatMap((x) => x.samples).every((v) => Math.abs(v - 0x1234 / 32768) < 1e-9), "every sample whole").toBe(true);
});

test("an underrun is a pause: late audio is scheduled from now, never in the past (spec edge case)", async () => {
  const { ctx, sources, advance } = fakeContext();
  const t = timeline(ctx);
  const s = pushStream();
  void t.play({ kind: "stream", format: MONO, chunks: s.chunks }, new AbortController().signal, progress().p);
  await s.push(pcm(100));
  await advance(0.5); // the network was slower than playback
  await s.push(pcm(100));
  expect(sources[1]!.at).toBeCloseTo(0.52, 9);
});

test("each segment plays at its own sample rate on the one timeline (spec edge case); stereo is de-interleaved", async () => {
  const { ctx, sources } = fakeContext();
  const t = timeline(ctx);
  const signal = new AbortController().signal;
  const a = pushStream();
  void t.play({ kind: "stream", format: MONO, chunks: a.chunks }, signal, progress().p);
  await a.push(pcm(100, 24000));
  await a.end();
  const b = pushStream();
  void t.play({ kind: "stream", format: { sampleRate: 16000, channels: 2, encoding: "pcm16" }, chunks: b.chunks }, signal, progress().p);
  await b.push(pcm(100, 16000, 500, 2));
  const [first, second] = sources as unknown as { at: number; buffer: { rate: number; duration: number; channels: Float32Array[] } }[];
  expect([first!.buffer.rate, second!.buffer.rate]).toEqual([24000, 16000]);
  expect(second!.buffer.channels).toHaveLength(2);
  expect(second!.buffer.duration).toBeCloseTo(0.1, 9);
  expect(second!.at).toBeCloseTo(0.12, 9);
});

test("a stop silences everything scheduled at once, rejects as an abort, and the timeline starts afresh (FR-013)", async () => {
  const { ctx, sources, advance } = fakeContext();
  const t = timeline(ctx);
  const ac = new AbortController();
  const a = pushStream();
  const first = t.play({ kind: "stream", format: MONO, chunks: a.chunks }, ac.signal, progress().p);
  await a.push(pcm(500));
  await a.push(pcm(500));
  await advance(0.1);
  ac.abort();
  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  expect(sources.every((x) => x.stopped)).toBe(true);
  // What plays next starts now, not after the audio that was stopped.
  const b = pushStream();
  void t.play({ kind: "stream", format: MONO, chunks: b.chunks }, new AbortController().signal, progress().p);
  await b.push(pcm(100));
  expect(sources.at(-1)!.at).toBeCloseTo(0.12, 9);
});

test("a stream that breaks plays out what arrived, then rejects with its cause (Q-3) — and is never 'scheduled'", async () => {
  const { ctx, advance } = fakeContext();
  const t = timeline(ctx);
  const s = pushStream();
  const { p, log } = progress();
  let outcome: unknown = "pending";
  void t.play({ kind: "stream", format: MONO, chunks: s.chunks }, new AbortController().signal, p).then(() => (outcome = "played"), (e: Error) => (outcome = e.message));
  await s.push(pcm(100));
  await s.fail(new Error("the speech stream was cut off after 0.1 s of audio: network error"));
  expect(outcome, "the audio that arrived is still playing").toBe("pending");
  await advance(0.12);
  expect(outcome).toBe("the speech stream was cut off after 0.1 s of audio: network error");
  expect(log).toEqual(["started"]);
});

test("a clip played elsewhere holds its place on the timeline for its duration (FR-012)", async () => {
  const { ctx, sources, advance } = fakeContext();
  let pending: { ms: number; fn: () => void }[] = [];
  const t = new AudioTimeline({ createContext: () => ctx, after: (ms, fn) => {
    const entry = { ms, fn };
    pending.push(entry);
    return () => void (pending = pending.filter((e) => e !== entry));
  } });
  const signal = new AbortController().signal;
  const a = pushStream();
  void t.play({ kind: "stream", format: MONO, chunks: a.chunks }, signal, progress().p);
  await a.push(pcm(200));
  await a.end();
  let done = false;
  void t.play({ kind: "elsewhere", durationMs: 300 }, signal, progress().p).then(() => (done = true));
  await flush();
  // It ends 300 ms after the stream's end (0.22 s), i.e. at 0.52 s.
  expect(pending.map((e) => e.ms).sort((x, y) => x - y)).toEqual([220, 520]);
  const c = pushStream();
  void t.play({ kind: "stream", format: MONO, chunks: c.chunks }, signal, progress().p);
  await c.push(pcm(100));
  expect(sources.at(-1)!.at, "what follows starts after it").toBeCloseTo(0.52, 9);
  await advance(0.52);
  for (const e of pending.splice(0)) e.fn();
  await flush();
  expect(done).toBe(true);
});

test("one AudioContext for the page, however many segments — nothing is made per segment, so nothing leaks", async () => {
  const { ctx } = fakeContext();
  const made = { count: 0 };
  const t = timeline(ctx, made);
  const signal = new AbortController().signal;
  for (let i = 0; i < 5; i++) {
    const s = pushStream();
    void t.play({ kind: "stream", format: MONO, chunks: s.chunks }, signal, progress().p);
    await s.push(pcm(10));
    await s.end();
  }
  expect(made.count).toBe(1);
});

test("a context the browser will not start fails the segment, named — never a silent wait (autoplay, spec edge case)", async () => {
  const { ctx } = fakeContext({ state: "suspended", resume: () => new Promise<void>(() => undefined) });
  const t = new AudioTimeline({ createContext: () => ctx, startWithinMs: 20 });
  const s = pushStream();
  await expect(t.play({ kind: "stream", format: MONO, chunks: s.chunks }, new AbortController().signal, progress().p)).rejects.toThrow(/browser has not let this page play audio.*autoplay/);
});

test("a whole clip the browser cannot decode fails naming it", async () => {
  const { ctx } = fakeContext();
  (ctx as unknown as { decodeAudioData: () => Promise<never> }).decodeAudioData = async () => {
    throw new DOMException("Unable to decode audio data", "EncodingError");
  };
  const clip: TimelineClip = { kind: "audio", audioUrl: "data:audio/wav;base64,AAAA" };
  await expect(timeline(ctx).play(clip, new AbortController().signal, progress().p)).rejects.toThrow(/browser could not decode the audio.*Unable to decode/);
});
