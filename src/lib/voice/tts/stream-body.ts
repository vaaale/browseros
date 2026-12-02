import "server-only";
import type { SpeechStream } from "@/lib/bos-plugins/types";
import { pcmDurationMs, type SpeechStreamLine } from "../speech-wire";

// The body of a streamed TTS answer (spec 070 FR-005, FR-007; design D-4, D-6,
// D-7): the engine's audio as NDJSON lines, ending with core's exact duration
// or the engine's own words. Pull-based, so a slow reader slows the engine's
// read rather than buffering it here.

const encoder = new TextEncoder();
const line = (l: SpeechStreamLine) => encoder.encode(JSON.stringify(l) + "\n");

/** `stream` (its format already checked) as a response body. `abort` stops the
 *  engine's upstream request: called when the reader cancels — the browser
 *  closed the stream — as well as by the route on `req.signal`. */
export function speechStreamBody(stream: SpeechStream, engineLabel: string, abort: () => void): ReadableStream<Uint8Array> {
  const { format } = stream;
  const audio = stream.audio[Symbol.asyncIterator]();
  let bytes = 0;
  let started = false;
  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      if (!started) {
        started = true;
        controller.enqueue(line({ type: "format", sampleRate: format.sampleRate, channels: format.channels, encoding: "pcm16" }));
        return;
      }
      let next: IteratorResult<Uint8Array>;
      try {
        next = await audio.next();
      } catch (err) {
        // The stream broke, in the engine's words; what came before stands.
        controller.enqueue(line({ type: "error", error: (err as Error).message || String(err) }));
        controller.close();
        return;
      }
      if (next.done) {
        controller.enqueue(line(bytes ? { type: "end", durationMs: pcmDurationMs(bytes, format), bytes } : { type: "error", error: `${engineLabel} sent no audio` }));
        controller.close();
        return;
      }
      if (!next.value.length) return;
      bytes += next.value.length;
      controller.enqueue(line({ type: "audio", data: Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength).toString("base64") }));
    },
    cancel: () => {
      abort();
      // Let the engine's iterator end its own request too.
      void audio.return?.().then(undefined, (err: Error) => console.warn(`[voice] ${engineLabel}'s stream did not close cleanly: ${err.message}`));
    },
  });
}
