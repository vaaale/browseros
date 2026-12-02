// Reads the TTS route's streamed answer in the browser (spec 070 FR-005,
// FR-014; design D-4, D-8). Framework-free.
//
// The body is read to its end whether or not anything is playing it yet — a
// prefetched segment's stream must END for the next request to start (G-4) —
// so its chunks are kept until the player takes them. Every way it can end
// other than `end` is a named failure.

import { parseJsonOrUndefined } from "@/lib/safe-parse";
import { pcmDurationMs, speechFormatRefusal, type SpeechFormat, type SpeechStreamLine } from "../speech-wire";

export interface SpeechStreamClip {
  kind: "stream";
  format: SpeechFormat;
  /** The audio in order, for ONE reader (the player). Throws how it ended
   *  when that was not `end`. */
  chunks: AsyncIterable<Uint8Array>;
  /** Resolves at `end`; rejects as `chunks` throws. */
  ended: Promise<void>;
}

const seconds = (bytes: number, format: SpeechFormat) => Math.round(pcmDurationMs(bytes, format) / 10) / 100;

function base64Bytes(data: string): Uint8Array {
  const binary = atob(data);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Lines of an NDJSON body, as they arrive. */
async function* bodyLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffered += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffered.indexOf("\n")) >= 0) {
      const l = buffered.slice(0, nl).trim();
      buffered = buffered.slice(nl + 1);
      if (l) yield l;
    }
  }
  const rest = (buffered + decoder.decode()).trim();
  if (rest) yield rest;
}

/** A stream answer as a clip, once its `format` line has arrived. */
export async function readSpeechStream(res: Response): Promise<SpeechStreamClip> {
  if (!res.body) throw new Error("the TTS route's stream has no body");
  const lines = bodyLines(res.body);
  const parse = (raw: string): SpeechStreamLine => {
    const parsed = parseJsonOrUndefined(raw) as SpeechStreamLine | undefined;
    if (!parsed || typeof parsed !== "object" || typeof (parsed as { type?: unknown }).type !== "string") {
      throw new Error(`the speech stream sent a line BOS cannot read: ${raw.slice(0, 80)}`);
    }
    return parsed;
  };

  const first = await lines.next();
  if (first.done) throw new Error("the speech stream ended before its format");
  const head = parse(first.value);
  if (head.type === "error") throw new Error(head.error);
  if (head.type !== "format") throw new Error(`the speech stream began with "${head.type}", not its format`);
  const why = speechFormatRefusal(head);
  if (why) throw new Error(`the speech stream's format cannot be played: ${why}`);
  const format: SpeechFormat = { sampleRate: head.sampleRate, channels: head.channels, encoding: "pcm16" };

  // The pump: reads to the end into `kept`, waking the player as it goes.
  const kept: Uint8Array[] = [];
  let bytes = 0;
  let outcome: { ok: true } | { ok: false; error: Error } | null = null;
  let wake: (() => void) | null = null;
  const poke = () => {
    const w = wake;
    wake = null;
    w?.();
  };
  const ended = (async () => {
    try {
      for (;;) {
        const next = await lines.next();
        if (next.done) throw new Error(`the speech stream ended without its final record after ${seconds(bytes, format)} s of audio`);
        const l = parse(next.value);
        if (l.type === "audio") {
          const chunk = base64Bytes(l.data);
          bytes += chunk.length;
          kept.push(chunk);
          poke();
        } else if (l.type === "end") {
          outcome = { ok: true };
          return;
        } else if (l.type === "error") {
          throw new Error(l.error);
        } else {
          throw new Error(`the speech stream sent a second "${l.type}" line`);
        }
      }
    } catch (err) {
      const e = err as Error;
      // A stop is a stop; the network breaking is named with what it broke.
      const error = e.name === "AbortError"
        ? e
        : e instanceof TypeError
          ? new Error(`the speech stream was cut off after ${seconds(bytes, format)} s of audio: ${e.message}`, { cause: e })
          : e;
      outcome = { ok: false, error };
      throw error;
    } finally {
      poke();
    }
  })();

  const chunks: AsyncIterable<Uint8Array> = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (kept.length) {
          yield kept.shift()!;
          continue;
        }
        const now = outcome as { ok: true } | { ok: false; error: Error } | null;
        if (now) {
          if (!now.ok) throw now.error;
          return;
        }
        await new Promise<void>((resolve) => (wake = resolve));
      }
    },
  };
  return { kind: "stream", format, chunks, ended };
}
