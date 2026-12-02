// A fake Web Audio context and a pushable PCM stream, for the tests of the
// desktop's audio timeline (spec 070 design D-12) and of the desktop speaker
// that plays on it. Its clock moves only when the test says.

import type { AudioBufferLike, AudioContextLike, AudioSourceLike } from "../../src/lib/voice/client/audio-timeline";

type Source = AudioSourceLike & { at?: number; stopped: boolean; ended: boolean; samples: number[] };

/** A fake AudioContext: buffers keep their samples, sources record when they
 *  were started, and `advance(t)` ends every source whose audio is over. */
export function fakeContext(opts: { state?: string; resume?: () => Promise<void> } = {}) {
  const sources: Source[] = [];
  const ctx = {
    currentTime: 0,
    state: opts.state ?? "running",
    destination: {},
    resume: opts.resume ?? (async () => void (ctx.state = "running")),
    createBuffer(channels: number, length: number, sampleRate: number): AudioBufferLike & { rate: number; channels: Float32Array[] } {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return { duration: length / sampleRate, rate: sampleRate, channels: data, getChannelData: (c: number) => data[c]! };
    },
    createBufferSource(): AudioSourceLike {
      const s: Source = {
        buffer: null,
        onended: null,
        stopped: false,
        ended: false,
        samples: [],
        connect: () => undefined,
        start(when: number) {
          s.at = when;
          s.samples = Array.from((s.buffer as unknown as { channels: Float32Array[] }).channels[0]!);
        },
        stop() {
          s.stopped = true;
          if (!s.ended) {
            s.ended = true;
            s.onended?.();
          }
        },
      };
      sources.push(s);
      return s;
    },
    async decodeAudioData(data: ArrayBuffer) {
      // The test's "clips" are N bytes long: N ms of audio.
      const channels = [new Float32Array(0)];
      return { duration: data.byteLength / 1000, channels, getChannelData: (c: number) => channels[c]! };
    },
  };
  const advance = async (t: number) => {
    ctx.currentTime = t;
    for (const s of sources) {
      if (!s.ended && !s.stopped && s.at !== undefined && s.buffer && s.at + s.buffer.duration <= t + 1e-9) {
        s.ended = true;
        s.onended?.();
      }
    }
    await flush();
  };
  return { ctx: ctx as AudioContextLike & { currentTime: number; state: string }, sources, advance };
}

export const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

/** A stream whose chunks the test pushes. */
export function pushStream() {
  const queue: Uint8Array[] = [];
  let wake: (() => void) | null = null;
  let finished = false;
  let failure: Error | null = null;
  const chunks: AsyncIterable<Uint8Array> = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (queue.length) {
          yield queue.shift()!;
          continue;
        }
        if (failure) throw failure;
        if (finished) return;
        await new Promise<void>((r) => (wake = r));
      }
    },
  };
  const poke = () => {
    const w = wake;
    wake = null;
    w?.();
  };
  return {
    chunks,
    push: async (c: Uint8Array) => {
      queue.push(c);
      poke();
      await flush();
    },
    end: async () => {
      finished = true;
      poke();
      await flush();
    },
    fail: async (err: Error) => {
      failure = err;
      poke();
      await flush();
    },
  };
}

/** `ms` of 16-bit mono PCM at `rate`, every sample `v` (as int16). */
export function pcm(ms: number, rate = 24000, v = 1000, channels = 1): Uint8Array {
  const frames = Math.round((rate * ms) / 1000);
  const b = new Uint8Array(frames * channels * 2);
  const view = new DataView(b.buffer);
  for (let i = 0; i < frames * channels; i++) view.setInt16(i * 2, v, true);
  return b;
}

