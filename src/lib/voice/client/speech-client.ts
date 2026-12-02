// The desktop speaker's engine call and player (spec 070 design D-8):
// `synthesize` asks the TTS route for a segment, `play` puts it on the one
// AudioTimeline, `complete` says when a stream has ended. Framework-free, with
// fetch and the timeline injected, so the desktop's path is tested as it runs.

import { responseError } from "@/lib/http/response-error";
import { parseJsonOrUndefined } from "@/lib/safe-parse";
import { VoiceFailureError } from "./speech-controller";
import type { AudioTimeline, TimelineClip } from "./audio-timeline";
import { readSpeechStream, type SpeechStreamClip } from "./speech-stream";
import { SPEECH_STREAM_CONTENT_TYPE } from "../speech-wire";
import type { PlayProgress } from "./speech-queue";
import type { SpeechSegment } from "../segments";
import type { ConversationVoice } from "../types";

/** A synthesized segment, as the timeline plays it (design D-8): a whole
 *  clip, a clip played elsewhere, or a stream still arriving. */
export type Clip = Exclude<TimelineClip, { kind: "stream" }> | SpeechStreamClip;

export interface SpeechClientDeps {
  fetch: typeof fetch;
  timeline: Pick<AudioTimeline, "play">;
}

export function createSpeechClient(deps: SpeechClientDeps) {
  async function synthesize(segment: SpeechSegment, voice: ConversationVoice | null, signal: AbortSignal): Promise<Clip> {
    const res = await deps.fetch("/api/voice/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // No session id: the engine session belongs to the presence window, and
      // the server resolves it from the live presence lease (036). The voice
      // is the request's conversation's (066): its engine speaks it, or the
      // route says why not. A stream is asked for; the route answers one only
      // when the engine can stream now and no sink is active (070 FR-004).
      body: JSON.stringify({ text: segment.text, ...(segment.cues ? { cues: segment.cues } : {}), ...(voice ? { voice } : {}), stream: true }),
      signal,
    });
    if (!res.ok) {
      // A refusal of the VOICE is flagged by the route, so it is told as
      // "Not spoken: …" (066 C-3) rather than as an engine error.
      const text = await res.text();
      const body = parseJsonOrUndefined(text) as { error?: unknown; voiceFailure?: unknown } | undefined;
      if (body?.voiceFailure === true && typeof body.error === "string") throw new VoiceFailureError(body.error);
      throw new Error(await responseError(new Response(text, { status: res.status, headers: res.headers })));
    }
    // The answer says what it is by its type (070 D-1).
    if ((res.headers.get("content-type") ?? "").startsWith(SPEECH_STREAM_CONTENT_TYPE)) return readSpeechStream(res);
    const result = (await res.json()) as { ok?: boolean; durationMs?: number; audioUrl?: string | null; error?: string };
    if (!result.ok) throw new Error(result.error ?? "TTS failed");
    if (result.audioUrl) return { kind: "audio", audioUrl: result.audioUrl };
    // An engine or an audio sink plays it elsewhere: the timeline holds its
    // place for exactly its duration — never an invented one (FR-012, G-5).
    if (typeof result.durationMs !== "number" || !Number.isFinite(result.durationMs) || result.durationMs < 0) {
      throw new Error("the TTS route answered without a duration for audio played elsewhere");
    }
    return { kind: "elsewhere", durationMs: result.durationMs };
  }

  return {
    synthesize,
    play: (clip: Clip, signal: AbortSignal, progress: PlayProgress) => deps.timeline.play(clip, signal, progress),
    /** A stream's synthesis is complete when it has ended (FR-011). */
    complete: (clip: Clip): Promise<void> => (clip.kind === "stream" ? clip.ended : Promise.resolve()),
  };
}
