// The desktop's ONE audio timeline (spec 070 FR-009, FR-010, FR-013; design
// D-12). Framework-free: the AudioContext is injected (the browser's in
// desktop-speech.ts, a fake in the tests).

import type { SpeechFormat } from "../speech-wire";

/** The parts of an AudioBuffer the timeline uses. */
export interface AudioBufferLike {
  readonly duration: number;
  getChannelData(channel: number): Float32Array;
}

/** The parts of an AudioBufferSourceNode the timeline uses. */
export interface AudioSourceLike {
  buffer: AudioBufferLike | null;
  onended: (() => void) | null;
  connect(destination: unknown): unknown;
  start(when: number): void;
  stop(): void;
}

/** The parts of an AudioContext the timeline uses. */
export interface AudioContextLike {
  readonly currentTime: number;
  readonly state: string;
  readonly destination: unknown;
  resume(): Promise<void>;
  createBuffer(channels: number, length: number, sampleRate: number): AudioBufferLike;
  createBufferSource(): AudioSourceLike;
  decodeAudioData(data: ArrayBuffer): Promise<AudioBufferLike>;
}

/** What the timeline plays: a whole clip, a clip played elsewhere (a sink, a
 *  plugin's own speaker), or a stream whose chunks are still arriving. */
export type TimelineClip =
  | { kind: "audio"; audioUrl: string }
  | { kind: "elsewhere"; durationMs: number }
  | { kind: "stream"; format: SpeechFormat; chunks: AsyncIterable<Uint8Array> };

/** How a segment's playback is going (design D-9): `scheduled` — all its audio
 *  is on the timeline, so the next segment may follow it there; `started` —
 *  its first sample is sounding. */
export interface PlaybackProgress {
  scheduled(): void;
  started(): void;
}

export interface AudioTimelineDeps {
  createContext(): AudioContextLike;
  /** Run `fn` in `ms`; returns a cancel. setTimeout by default. */
  after?(ms: number, fn: () => void): () => void;
  /** How long a suspended context may take to start (autoplay). */
  startWithinMs?: number;
}

/** Audio is never scheduled closer to now than this: a buffer started in the
 *  past is cut at its start (spec edge case: an underrun). */
export const SCHEDULE_LEAD_S = 0.02;
const START_WITHIN_MS = 1_000;

const abortError = () => Object.assign(new Error("aborted"), { name: "AbortError" });

/** The browser would not start audio on this page (its autoplay policy). */
export class AudioBlockedError extends Error {
  constructor(cause?: unknown) {
    super("the browser has not let this page play audio (its autoplay policy) — click anywhere in BOS and try again", cause === undefined ? undefined : { cause });
    this.name = "AudioBlockedError";
  }
}

function defaultAfter(ms: number, fn: () => void): () => void {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
}

/** The bytes of a `data:` URL — whole clips arrive as one (the route's JSON). */
function dataUrlBytes(url: string): ArrayBuffer {
  const comma = url.indexOf(",");
  if (!url.startsWith("data:") || comma < 0 || !url.slice(0, comma).endsWith(";base64")) throw new Error("the TTS route's audio is not a base64 data URL");
  const binary = atob(url.slice(comma + 1));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out.buffer;
}

/** ONE per page: every segment of every speaker request is scheduled on this
 *  context's clock, each buffer at the timeline's end — so chunks and segments
 *  abut exactly whenever audio is ahead of playback (SC-002). */
export class AudioTimeline {
  private ctx: AudioContextLike | null = null;
  /** Where the timeline ends, in context seconds. */
  private end = 0;
  /** Segments are scheduled in the order they were handed over: the next
   *  waits until the one before it is all on the timeline (or settled). */
  private chain: Promise<void> = Promise.resolve();
  private readonly after: (ms: number, fn: () => void) => () => void;

  constructor(private readonly deps: AudioTimelineDeps) {
    this.after = deps.after ?? defaultAfter;
  }

  /** Play `clip` after everything already on the timeline; resolves when its
   *  last sample has played (FR-012), rejects with an AbortError on a stop, or
   *  — for a stream that broke — with its cause once what arrived has played
   *  (Q-3). `progress.scheduled` is never called for a stream that broke. */
  async play(clip: TimelineClip, signal: AbortSignal, progress: PlaybackProgress): Promise<void> {
    if (signal.aborted) throw abortError();
    const before = this.chain;
    let release!: () => void;
    this.chain = new Promise<void>((r) => (release = r));
    try {
      await before;
      if (signal.aborted) throw abortError();
      const ctx = await this.context();
      const segment = new Segment(ctx, this, signal, progress, release);
      return await segment.play(clip);
    } finally {
      release();
    }
  }

  /** The page's context, made on first use and kept — never one per segment. */
  private async context(): Promise<AudioContextLike> {
    this.ctx ??= this.deps.createContext();
    const ctx = this.ctx;
    if (ctx.state !== "running") {
      let cancel: () => void = () => undefined;
      const late = new Promise<"late">((r) => (cancel = this.after(this.deps.startWithinMs ?? START_WITHIN_MS, () => r("late"))));
      let answer: "late" | "resumed";
      try {
        answer = await Promise.race([ctx.resume().then(() => "resumed" as const), late]);
      } catch (err) {
        throw new AudioBlockedError(err);
      } finally {
        cancel();
      }
      if (answer === "late" || ctx.state !== "running") throw new AudioBlockedError();
    }
    return ctx;
  }

  /** Reserve `seconds` at the timeline's end, from `now + LEAD` at the earliest. */
  reserve(ctx: AudioContextLike, seconds: number, earliest = ctx.currentTime + SCHEDULE_LEAD_S): number {
    const at = Math.max(this.end, earliest);
    this.end = at + seconds;
    return at;
  }

  /** A stop: what follows starts now, not after the audio that was stopped. */
  reset(ctx: AudioContextLike): void {
    this.end = ctx.currentTime;
  }

  timer(ms: number, fn: () => void): () => void {
    return this.after(Math.max(0, ms), fn);
  }
}

/** How a segment's playback ended. Never a rejection: the feed may still be
 *  waiting on its stream when a stop ends the segment. */
type Outcome = { ok: true } | { ok: false; error: Error };

/** One segment's playback on the timeline. */
class Segment {
  private readonly sources = new Set<AudioSourceLike>();
  private readonly timers = new Set<() => void>();
  private live = 0;
  private allScheduled = false;
  private startedOnce = false;
  /** A clip that plays elsewhere: it holds its place for its duration. */
  private elsewhere = false;
  private finish!: (outcome: Outcome) => void;
  private readonly done: Promise<Outcome>;
  private failure: Error | null = null;

  constructor(
    private readonly ctx: AudioContextLike,
    private readonly timeline: AudioTimeline,
    private readonly signal: AbortSignal,
    private readonly progress: PlaybackProgress,
    private readonly scheduledHandOff: () => void,
  ) {
    this.done = new Promise<Outcome>((resolve) => (this.finish = resolve));
  }

  async play(clip: TimelineClip): Promise<void> {
    const onAbort = () => this.abort();
    this.signal.addEventListener("abort", onAbort, { once: true });
    try {
      // The feed schedules as audio arrives; `done` is the authority on how
      // the segment ended — a stop ends it while the feed may still wait.
      void this.feed(clip);
      const outcome = await this.done;
      if (!outcome.ok) throw outcome.error;
    } finally {
      this.signal.removeEventListener("abort", onAbort);
      for (const cancel of this.timers) cancel();
    }
  }

  /** Never rejects: every failure becomes the segment's outcome. */
  private async feed(clip: TimelineClip): Promise<void> {
    try {
      if (clip.kind === "elsewhere") this.holdPlace(clip.durationMs);
      else if (clip.kind === "audio") await this.playClip(clip.audioUrl);
      else await this.playStream(clip);
    } catch (err) {
      if (!this.signal.aborted) this.fail(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private async playClip(url: string): Promise<void> {
    let buffer: AudioBufferLike;
    try {
      buffer = await this.ctx.decodeAudioData(dataUrlBytes(url));
    } catch (err) {
      if (this.signal.aborted) return;
      return this.fail(new Error(`the browser could not decode the audio: ${(err as Error).message}`, { cause: err }));
    }
    if (this.signal.aborted) return;
    this.schedule(buffer);
    this.scheduledAll();
  }

  private async playStream(clip: Extract<TimelineClip, { kind: "stream" }>): Promise<void> {
    const { sampleRate, channels } = clip.format;
    const frameBytes = 2 * channels;
    let carry = new Uint8Array(0);
    try {
      for await (const chunk of clip.chunks) {
        if (this.signal.aborted) return;
        const bytes = carry.length ? concat(carry, chunk) : chunk;
        const frames = Math.floor(bytes.length / frameBytes);
        // A chunk may end mid-sample: the rest waits for the next chunk.
        carry = bytes.slice(frames * frameBytes);
        if (!frames) continue;
        this.schedule(pcmBuffer(this.ctx, bytes, frames, channels, sampleRate));
      }
    } catch (err) {
      if (this.signal.aborted) return;
      // Q-3: what arrived plays out; then the segment fails with the cause.
      this.failure = err instanceof Error ? err : new Error(String(err));
      this.allScheduled = true;
      this.maybeDone();
      return;
    }
    if (this.signal.aborted) return;
    this.scheduledAll();
  }

  /** A clip that plays elsewhere: its place on the timeline, for its duration. */
  private holdPlace(durationMs: number): void {
    this.elsewhere = true;
    const at = this.timeline.reserve(this.ctx, durationMs / 1000, this.ctx.currentTime);
    this.scheduledAll();
    this.startAt(at);
    this.timers.add(this.timeline.timer((at + durationMs / 1000 - this.ctx.currentTime) * 1000, () => this.finish({ ok: true })));
  }

  private schedule(buffer: AudioBufferLike): void {
    const at = this.timeline.reserve(this.ctx, buffer.duration);
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.ctx.destination);
    this.live++;
    this.sources.add(source);
    source.onended = () => {
      this.sources.delete(source);
      this.live--;
      this.maybeDone();
    };
    source.start(at);
    this.startAt(at);
  }

  /** `started` when the segment's first sample sounds. */
  private startAt(at: number): void {
    if (this.startedOnce) return;
    this.startedOnce = true;
    const wait = (at - this.ctx.currentTime - SCHEDULE_LEAD_S) * 1000;
    if (wait <= 0) this.progress.started();
    else this.timers.add(this.timeline.timer(wait + SCHEDULE_LEAD_S * 1000, () => this.progress.started()));
  }

  private scheduledAll(): void {
    this.allScheduled = true;
    this.progress.scheduled();
    this.scheduledHandOff();
    this.maybeDone();
  }

  private maybeDone(): void {
    // A clip played elsewhere is done by its end timer, never here.
    if (this.elsewhere || !this.allScheduled || this.live > 0 || this.signal.aborted) return;
    this.finish(this.failure ? { ok: false, error: this.failure } : { ok: true });
  }

  private fail(err: Error): void {
    this.failure = err;
    this.allScheduled = true;
    this.maybeDone();
  }

  private abort(): void {
    for (const source of this.sources) {
      source.onended = null;
      source.stop();
    }
    this.sources.clear();
    this.live = 0;
    for (const cancel of this.timers) cancel();
    this.timers.clear();
    this.timeline.reset(this.ctx);
    this.finish({ ok: false, error: abortError() });
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** `frames` of little-endian interleaved int16 as a buffer at its own rate. */
function pcmBuffer(ctx: AudioContextLike, bytes: Uint8Array, frames: number, channels: number, sampleRate: number): AudioBufferLike {
  const buffer = ctx.createBuffer(channels, frames, sampleRate);
  const view = new DataView(bytes.buffer, bytes.byteOffset, frames * channels * 2);
  for (let c = 0; c < channels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < frames; i++) data[i] = view.getInt16((i * channels + c) * 2, true) / 32768;
  }
  return buffer;
}
