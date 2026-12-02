import "server-only";
import "./openai";    // side-effect: registers "openai-compatible" engine
import "./omnivoice"; // side-effect: registers "omnivoice" engine
import { getVoiceEngine } from "@/lib/voice/engine-registry";
import { checkVoiceParams, currentParams, voiceUnavailableMessage } from "@/lib/voice/voice-check";
import type { EngineVoice, SpeechStream, VoiceEnginePlugin } from "@/lib/bos-plugins/types";
import type { ConversationVoice, VoiceConfig } from "../types";
import { cuesInVocabulary, type SegmentCues } from "@/lib/cues/cues";

/** A request for a voice that is wrong in itself — a malformed voice, a
 *  parameter its engine did not declare. The caller's mistake: 400. */
export class VoiceRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoiceRequestError";
  }
}

/** The voice's engine takes no per-request voice (it declares no
 *  `voiceParams`): asked anyway, it would speak its global one (066 FR-006). */
export class VoiceNotTakenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoiceNotTakenError";
  }
}

/** The voice's engine is not registered — uninstalled, or never loaded
 *  (C-3): the reply is not spoken in any other voice. */
export class VoiceEngineUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoiceEngineUnavailableError";
  }
}

/** The engine no longer has the voice it was asked to speak in — a cloned
 *  voice deleted on its server (067 FR-008, C-4). A plugin engine throws a
 *  plain `Error` NAMED "VoiceNotFoundError" (CommonJS code cannot import this
 *  class); `streamSpeech` makes it this, with core's message. */
export class VoiceNotFoundError extends Error {
  /** `conversationVoice`: the voice was the conversation's own — a voice
   *  failure the conversation can fix — rather than Settings → Voice's. */
  readonly conversationVoice: boolean;
  constructor(
    message: string,
    readonly voiceId?: string,
    opts: { conversationVoice?: boolean; cause?: unknown } = {},
  ) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "VoiceNotFoundError";
    this.conversationVoice = opts.conversationVoice === true;
  }
}

/** A segment ready to be synthesized: every refusal known before audio has
 *  been made (070 design D-6). `voice` is the engine's view of the voice —
 *  its id and its params in TODAY's form (FR-018) — passed only to an engine
 *  declaring `voiceParams`; `cues` only those in its vocabulary. */
export interface PreparedSpeech {
  text: string;
  engine: VoiceEnginePlugin;
  config: Record<string, unknown>;
  cues?: SegmentCues;
  voice?: EngineVoice;
  /** The conversation's voice as asked for — for core's framing of a failure. */
  asked?: ConversationVoice;
}

/** Pick the VOICE's engine when there is a voice (066 C-2), else the
 *  configured one, and refuse by class what cannot be spoken: a voice reaches
 *  only an engine that declares `voiceParams`, with only parameters it
 *  declared (in either form) — a reply is never re-routed to another engine
 *  (C-3). The engine sees only the cues it declared (054 FR-009). */
export function prepareSpeech(text: string, cfg: VoiceConfig, opts: { voice?: ConversationVoice; cues?: SegmentCues } = {}): PreparedSpeech {
  const { voice: asked, cues } = opts;
  const engineId = asked?.engine ?? cfg.ttsProvider;
  const engine = getVoiceEngine(engineId);
  if (!engine) {
    if (asked) throw new VoiceEngineUnavailableError(voiceUnavailableMessage(asked, "is not installed"));
    throw new Error(`Unknown TTS engine: ${cfg.ttsProvider}`);
  }
  let voice: EngineVoice | undefined;
  if (asked) {
    if (!engine.voiceParams) {
      throw new VoiceNotTakenError(voiceUnavailableMessage({ ...asked, engineLabel: asked.engineLabel ?? engine.displayName }, "takes no per-conversation voice"));
    }
    const why = checkVoiceParams(asked, engine.voiceParams);
    if (why) throw new VoiceRequestError(why);
    voice = { id: asked.id, ...(asked.params ? { params: currentParams(asked.params, engine.voiceParams) } : {}) };
  }
  const engineCues = engine.cues && cues ? cuesInVocabulary(cues, engine.cues) : undefined;
  return {
    text,
    engine,
    config: cfg as unknown as Record<string, unknown>,
    ...(engineCues ? { cues: engineCues } : {}),
    ...(voice ? { voice } : {}),
    ...(asked ? { asked } : {}),
  };
}

/** What an engine threw, as core reports it: THE one place an engine's "that
 *  voice is gone" is recognised (067 ADR-8) — by NAME, since a plugin engine
 *  cannot import the class. Core frames it — the conversation's voice, or
 *  Settings' — with the engine's own words after. Anything else passes
 *  through untouched. Used by `speak` and `stream` alike (070 D-6). */
export function engineFailure(p: PreparedSpeech, err: unknown): unknown {
  if ((err as { name?: unknown } | null)?.name !== "VoiceNotFoundError") return err;
  const words = (err as Error).message;
  const voiceId = (err as { voiceId?: unknown }).voiceId;
  const id = typeof voiceId === "string" ? voiceId : p.asked?.id;
  const { asked, engine } = p;
  return new VoiceNotFoundError(
    asked
      ? `${voiceUnavailableMessage({ ...asked, engineLabel: asked.engineLabel ?? engine.displayName }, "no longer has it")} (${words})`
      : `Settings → Voice's voice is not on ${engine.displayName}'s server: ${words}`,
    id,
    { conversationVoice: !!asked, cause: err },
  );
}

/** The whole clip of a prepared segment (today's `speak`). */
export async function speakPrepared(p: PreparedSpeech): Promise<{ durationMs: number; audioUrl?: string; engine: string }> {
  try {
    // `speak`'s optional arguments are passed only when there is one: an
    // engine written before 054/066 is called exactly as it was.
    const result = p.voice
      ? await p.engine.speak(p.text, p.config, "", p.cues, p.voice)
      : p.cues
        ? await p.engine.speak(p.text, p.config, "", p.cues)
        : await p.engine.speak(p.text, p.config, "");
    return { ...result, engine: p.engine.id };
  } catch (err) {
    throw engineFailure(p, err);
  }
}

/** The segment as it streams in (070 FR-001): resolves once the engine knows
 *  the format; a refusal before audio rejects, framed as `speak`'s is. */
export async function streamPrepared(p: PreparedSpeech, signal: AbortSignal, sessionId = ""): Promise<SpeechStream> {
  if (!p.engine.stream) throw new Error(`${p.engine.displayName} cannot stream`);
  try {
    return await p.engine.stream({
      text: p.text,
      config: p.config,
      sessionId,
      ...(p.cues ? { cues: p.cues } : {}),
      ...(p.voice ? { voice: p.voice } : {}),
      signal,
    });
  } catch (err) {
    throw engineFailure(p, err);
  }
}

/** Synthesize one segment as a whole clip — `prepareSpeech` then
 *  `speakPrepared`. `engine` is the one that spoke. */
export async function streamSpeech(
  text: string,
  cfg: VoiceConfig,
  opts: { voice?: ConversationVoice; cues?: SegmentCues } = {},
): Promise<{ durationMs: number; audioUrl?: string; engine: string }> {
  return speakPrepared(prepareSpeech(text, cfg, opts));
}
