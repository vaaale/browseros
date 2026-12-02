import { NextRequest, NextResponse } from "next/server";
import { loadVoiceConfig } from "@/lib/voice/config";
import {
  prepareSpeech,
  speakPrepared,
  streamPrepared,
  VoiceEngineUnavailableError,
  VoiceNotFoundError,
  VoiceNotTakenError,
  VoiceRequestError,
} from "@/lib/voice/tts";
import { speechStreamBody } from "@/lib/voice/tts/stream-body";
import { SPEECH_STREAM_CONTENT_TYPE, speechFormatRefusal } from "@/lib/voice/speech-wire";
import { engineCapabilities, listVoiceEngines, findActiveAudioSink } from "@/lib/voice/engine-registry";
import { currentPresenceSession } from "@/lib/voice/presence";
import { readJsonBody } from "@/lib/http/json-body";
import { checkVoiceShape } from "@/lib/voice/voice-check";
import type { ConversationVoice } from "@/lib/voice/types";
import type { SegmentCues } from "@/lib/cues/cues";

export const dynamic = "force-dynamic";

interface TtsBody {
  text?: string;
  /** The conversation's voice (066): `{ engine, id, params? }`, with the
   *  label snapshots it was stored with. Its engine speaks it, or the request
   *  is refused — never spoken in another voice. */
  voice?: unknown;
  /** Refused: no engine contract carries it, and accepting and dropping it
   *  is what 066 G-3 removed. */
  language?: unknown;
  sessionId?: string;
  /** Answer the segment as it is synthesized (070 FR-004): NDJSON, when the
   *  engine can stream now and no audio sink is active; else today's JSON. */
  stream?: unknown;
  /** The segment's speech cues (054) — clean `text` plus where its cues stood. */
  cues?: SegmentCues;
  /**
   * When true: pick the first registered engine that is NOT the currently
   * configured one (prevents infinite recursion when a plugin engine needs
   * to generate audio internally). When a string: use that specific engine id.
   */
  _bypassEngine?: boolean | string;
}

function isSegmentCues(v: unknown): v is SegmentCues {
  const c = v as SegmentCues;
  return !!c && Array.isArray(c.delivery) && c.delivery.every((d) => typeof d === "string")
    && Array.isArray(c.marks) && c.marks.every((m) => !!m && typeof m.name === "string" && Number.isInteger(m.at));
}

export async function POST(req: NextRequest) {
  const bodyResult = await readJsonBody<TtsBody>(req);
  if (!bodyResult.ok) return NextResponse.json({ error: bodyResult.error }, { status: 400 });
  const body: TtsBody = bodyResult.body;
  if (!body.text || typeof body.text !== "string" || !body.text.trim()) {
    return NextResponse.json({ error: "text is required" }, { status: 400 });
  }
  if (body.cues !== undefined && !isSegmentCues(body.cues)) {
    return NextResponse.json({ error: "cues must be { delivery: string[], marks: { at, name }[] }" }, { status: 400 });
  }
  if (body.language !== undefined) {
    return NextResponse.json({ error: "language is not taken here: an engine's language is its own setting (Settings → Voice)" }, { status: 400 });
  }
  if (body.stream !== undefined && typeof body.stream !== "boolean") {
    return NextResponse.json({ error: "stream must be true or false" }, { status: 400 });
  }
  // A bypass call is a sink asking for raw audio to render — a whole clip by
  // definition (070 Q-7). Asked to stream as well, one of the two is a mistake.
  if (body.stream === true && body._bypassEngine !== undefined && body._bypassEngine !== false) {
    return NextResponse.json({ error: "stream cannot be combined with _bypassEngine: a bypass call is a whole-clip request" }, { status: 400 });
  }
  let voice: ConversationVoice | undefined;
  if (body.voice !== undefined) {
    const why = checkVoiceShape(body.voice);
    if (why) return NextResponse.json({ error: why }, { status: 400 });
    voice = body.voice as ConversationVoice;
    // A bypass call asks for an engine; a voice names one. Both, naming two —
    // or "any other" — cannot both be honoured.
    if (body._bypassEngine !== undefined && body._bypassEngine !== false && body._bypassEngine !== voice.engine) {
      return NextResponse.json({ error: `_bypassEngine ${JSON.stringify(body._bypassEngine)} contradicts the voice's engine "${voice.engine}"` }, { status: 400 });
    }
  }
  try {
    const cfg = await loadVoiceConfig();
    // _bypassEngine: lets plugin engines call TTS without infinite recursion.
    let effectiveCfg = cfg;
    if (body._bypassEngine) {
      const engineId =
        typeof body._bypassEngine === "string"
          ? body._bypassEngine
          : listVoiceEngines().find((e) => e.id !== cfg.ttsProvider)?.id ?? "openai-compatible";
      effectiveCfg = { ...cfg, ttsProvider: engineId };
    }
    // Every refusal known before audio (FR-006), whichever path follows.
    const prepared = prepareSpeech(body.text, effectiveCfg, { ...(voice ? { voice } : {}), cues: body.cues });

    // An active audio sink (e.g. a connected Live Avatar) takes over playback
    // with a WHOLE clip — it lip-syncs one (070 FR-008, C-4). Chosen BEFORE
    // synthesis, so the route knows which path it takes (a stream would
    // already be in the browser). Bypass calls are raw audio requests made by
    // a sink itself, so they're never re-routed. The engine that SPEAKS
    // delivers its own audio — the voice's, not the global.
    const sink = body._bypassEngine ? undefined : await findActiveAudioSink(prepared.engine.id);
    if (sink) {
      const result = await speakPrepared(prepared);
      if (result.audioUrl) {
        const sessionId = body.sessionId ?? currentPresenceSession()?.sessionId ?? "";
        await sink.playAudio!({ dataUrl: result.audioUrl, durationMs: result.durationMs }, sessionId);
        return NextResponse.json({ ok: true, durationMs: result.durationMs, audioUrl: null, routedTo: sink.id });
      }
      return NextResponse.json({ ok: true, durationMs: result.durationMs, audioUrl: null });
    }

    if (body.stream === true && (await engineCapabilities(prepared.engine, prepared.config)).stream) {
      return await streamedAnswer(req, prepared);
    }

    const result = await speakPrepared(prepared);
    return NextResponse.json({ ok: true, durationMs: result.durationMs, audioUrl: result.audioUrl ?? null });
  } catch (err) {
    // By class (the RunRequestError precedent): the voice failures are
    // flagged so the desktop says "Not spoken: …" rather than "TTS error".
    if (err instanceof VoiceRequestError) return NextResponse.json({ error: err.message }, { status: 400 });
    if (err instanceof VoiceNotTakenError) return NextResponse.json({ error: err.message, voiceFailure: true }, { status: 422 });
    if (err instanceof VoiceEngineUnavailableError) return NextResponse.json({ error: err.message, voiceFailure: true }, { status: 503 });
    // 067: the engine no longer has the voice. `voiceFailure` means THIS
    // CONVERSATION'S voice — the desktop then offers "pick another voice";
    // Settings' own voice is fixed in Settings, so it is a plain 422.
    if (err instanceof VoiceNotFoundError) {
      return NextResponse.json({ error: err.message, ...(err.conversationVoice ? { voiceFailure: true } : {}) }, { status: 422 });
    }
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}

/** The segment as NDJSON (070 FR-004, FR-005, FR-007; design D-4, D-7). The
 *  engine's signal aborts when the client goes away (`req.signal`) and when the
 *  body is cancelled (the browser closed the stream) — either is enough; both
 *  are the two ends' own contracts. */
async function streamedAnswer(req: NextRequest, prepared: ReturnType<typeof prepareSpeech>): Promise<Response> {
  const upstream = new AbortController();
  const abort = () => upstream.abort();
  req.signal.addEventListener("abort", abort, { once: true });
  // A refusal before audio throws here, and is answered by status like speak's.
  const stream = await streamPrepared(prepared, upstream.signal);
  const why = speechFormatRefusal(stream.format);
  if (why) {
    abort();
    return NextResponse.json({ error: `${prepared.engine.displayName} streamed audio BOS cannot play: ${why}` }, { status: 500 });
  }
  return new Response(speechStreamBody(stream, prepared.engine.displayName, abort), {
    headers: {
      "content-type": `${SPEECH_STREAM_CONTENT_TYPE}; charset=utf-8`,
      "cache-control": "no-cache, no-transform",
      // As the run stream: no proxy may hold the audio back.
      "x-accel-buffering": "no",
    },
  });
}
