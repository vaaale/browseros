// The streamed speech answer of POST /api/voice/tts (spec 070 FR-005; design
// D-4) — framework-free, read by the route that writes it and the desktop
// that reads it. One JSON object per line:
//
//   {"type":"format","sampleRate":24000,"channels":1,"encoding":"pcm16"}   first, always
//   {"type":"audio","data":"<base64>"}                                       per chunk, any byte count
//   {"type":"end","durationMs":5160,"bytes":247680}                          last, on success
//   {"type":"error","error":"<the engine's words>"}                          last, on failure
//
// A stream that stops without `end` or `error` was cut off.

export interface SpeechFormat {
  sampleRate: number;
  channels: 1 | 2;
  encoding: "pcm16";
}

export type SpeechStreamLine =
  | ({ type: "format" } & SpeechFormat)
  | { type: "audio"; data: string }
  | { type: "end"; durationMs: number; bytes: number }
  | { type: "error"; error: string };

/** The answer's content type: what tells a stream from today's JSON (D-1). */
export const SPEECH_STREAM_CONTENT_TYPE = "application/x-ndjson";

/** Why `format` cannot be played, or null (design D-6) — checked by core,
 *  because a wrong rate plays at the wrong pitch: a plausible wrong result. */
export function speechFormatRefusal(format: unknown): string | null {
  const f = format as Partial<Record<keyof SpeechFormat, unknown>> | null;
  if (!f || typeof f !== "object") return "no format";
  if (typeof f.sampleRate !== "number" || !Number.isInteger(f.sampleRate) || f.sampleRate <= 0) return `a sample rate of ${JSON.stringify(f.sampleRate)} (a positive integer is needed)`;
  if (f.channels !== 1 && f.channels !== 2) return `${JSON.stringify(f.channels)} channels (1 or 2)`;
  if (f.encoding !== "pcm16") return `the encoding ${JSON.stringify(f.encoding)} (only pcm16, 16-bit PCM)`;
  return null;
}

/** How long `bytes` of 16-bit PCM in `format` last, in ms — the duration core
 *  reports, never the engine's (070 Q-9). */
export function pcmDurationMs(bytes: number, format: Pick<SpeechFormat, "sampleRate" | "channels">): number {
  return Math.round((bytes / (format.sampleRate * format.channels * 2)) * 1000);
}
