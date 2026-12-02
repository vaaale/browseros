import "server-only";
import { registerVoiceEngine } from "@/lib/voice/engine-registry";
import type { VoiceConfig, VoiceListing } from "../types";
import type { SegmentCues } from "@/lib/cues/cues";
import type { EngineVoice } from "@/lib/bos-plugins/types";

/** OpenAI-compatible aliases OmniVoice always accepts. */
const BUILTIN_ALIASES = ["alloy", "echo", "fable", "onyx", "nova", "shimmer"];
const ALIAS = "alias:";
const DESIGN = "design:";

/** OmniVoice answers its profiles in a few shapes (array of strings, of
 *  {name|id|voice}, or {voices|speakers:[...]}) — a flat list of names. */
function extractNames(payload: unknown): string[] {
  const arr = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { voices?: unknown[] })?.voices)
      ? (payload as { voices: unknown[] }).voices
      : Array.isArray((payload as { speakers?: unknown[] })?.speakers)
        ? (payload as { speakers: unknown[] }).speakers
        : [];
  const names: string[] = [];
  for (const item of arr) {
    if (typeof item === "string") names.push(item);
    else if (item && typeof item === "object") {
      const o = item as { name?: unknown; id?: unknown; voice?: unknown };
      const n = o.name ?? o.id ?? o.voice;
      if (typeof n === "string") names.push(n);
    }
  }
  return names;
}

/** The server's saved voice profiles. Throws, with the reason, when they
 *  cannot be read — the listing shows it beside the engine (066 ADR-8). */
async function serverProfiles(url: string): Promise<string[]> {
  let res: Response;
  try {
    res = await fetch(`${url}/tts/voices`, { signal: AbortSignal.timeout(5000) });
  } catch (err) {
    throw new Error(`Omnivoice unreachable: ${(err as Error).message}`, { cause: err });
  }
  if (!res.ok) throw new Error(`Omnivoice answered HTTP ${res.status} for its voices`);
  return extractNames(await res.json());
}

/** A conversation voice's request fields (066 ADR-2): `alias:<name>` →
 *  `voice`, `design:<instruct>` → `instruct`. OmniVoice's clone source is a
 *  path on its server, not a nameable voice, so it is not one (O-2). */
function voiceFields(voice: EngineVoice): { voice: string } | { instruct: string } {
  if (voice.id.startsWith(ALIAS) && voice.id.length > ALIAS.length) return { voice: voice.id.slice(ALIAS.length) };
  if (voice.id.startsWith(DESIGN) && voice.id.length > DESIGN.length) return { instruct: voice.id.slice(DESIGN.length) };
  throw new Error(`OmniVoice has no voice "${voice.id}" — its voices are alias:<name> and design:<instruct>`);
}

function composeInstruct(ov: VoiceConfig["omnivoice"]): string | undefined {
  const parts = [
    ov.designGender,
    ov.designAge,
    ov.designPitch,
    ov.designStyle,
    ov.designEnglishAccent,
    ov.designChineseDialect,
  ]
    .map((s) => s.trim())
    .filter((s) => s && s.toLowerCase() !== "no preference" && s.toLowerCase() !== "auto");
  return parts.length ? parts.join(", ") : undefined;
}

/** Omnivoice rejects expressive bracket tags ("[laughter]", "[sigh]") in every
 *  mode except Voice Clone, so they must be removed rather than passed through
 *  — an LLM reply containing one would otherwise fail the whole utterance. */
function stripBracketTags(text: string): string {
  return text.replace(/\[[^\]\n]*\]/g, " ").replace(/\s{2,}/g, " ").trim();
}

/** `voice`: a conversation's (066), which replaces the settings' voice
 *  source; its `speed` and `seed` win over the settings'. */
async function streamOmnivoice(text: string, cfg: VoiceConfig, voice?: EngineVoice): Promise<Response> {
  const ov = cfg.omnivoice;
  const body: Record<string, unknown> = {
    text,
    format: ov.format,
    speed: typeof voice?.params?.speed === "number" ? voice.params.speed : ov.speed,
    num_step: ov.numStep,
    guidance_scale: ov.guidanceScale,
    denoise: ov.denoise,
    preprocess_prompt: ov.preprocessPrompt,
    postprocess_output: ov.postprocessOutput,
    pad_duration: ov.padDuration,
    fade_duration: ov.fadeDuration,
    t_shift: ov.tShift,
    layer_penalty_factor: ov.layerPenaltyFactor,
    position_temperature: ov.positionTemperature,
    class_temperature: ov.classTemperature,
    pitch_semitones: ov.pitchSemitones,
    tempo: ov.tempo,
    volume: ov.volume,
    normalize: ov.normalize,
    randomize_seed: ov.randomizeSeed,
  };

  if (ov.language) body.language = ov.language;

  if (voice) {
    Object.assign(body, voiceFields(voice));
  } else if (ov.voiceSource === "design") {
    const instruct = composeInstruct(ov);
    if (instruct) body.instruct = instruct;
  } else if (ov.voiceSource === "clone" && ov.refAudioPath) {
    body.ref_audio = ov.refAudioPath;
    if (ov.refText) body.ref_text = ov.refText;
  } else if (ov.voice) {
    body.voice = ov.voice;
  }
  // The seed is the voice's identity (config.ts): a conversation's own wins.
  if (typeof voice?.params?.seed === "number") body.seed = voice.params.seed;
  else if (!ov.randomizeSeed && ov.seed !== null) body.seed = ov.seed;

  const res = await fetch(`${ov.url}/tts/stream-chunks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    let errText: string;
    try {
      errText = await res.text();
    } catch (err) {
      // The answer itself failed — say so, with why, rather than passing its
      // status text off as the server's reason (067 A-6).
      throw new Error(`Omnivoice TTS error ${res.status} (its body could not be read: ${(err as Error).message})`, { cause: err });
    }
    throw new Error(`Omnivoice TTS error ${res.status}: ${errText}`);
  }
  return res;
}

/** OmniVoice's expressive tags (054 FR-011), all positional. Accepted in
 *  voice-clone mode only, so that is the only mode that advertises them. */
const OMNIVOICE_TAGS = [
  "laughter", "sigh", "confirmation-en", "question-en", "question-ah", "question-oh",
  "question-ei", "question-yi", "surprise-ah", "surprise-oh", "surprise-wa", "surprise-yo",
  "dissatisfaction-hnn",
];

/** The text with each cue as OmniVoice's own `[tag]`, where it stood. */
function withOmnivoiceTags(text: string, cues: SegmentCues | undefined): string {
  let out = "";
  let pos = 0;
  for (const mark of [...(cues?.marks ?? [])].sort((a, b) => a.at - b.at)) {
    const next = text[mark.at];
    out += text.slice(pos, mark.at) + `[${mark.name}]` + (next && !/\s/.test(next) ? " " : "");
    pos = mark.at;
  }
  return out + text.slice(pos);
}

registerVoiceEngine({
  id: "omnivoice",
  displayName: "OmniVoice TTS",
  cues: OMNIVOICE_TAGS.map((name) => ({ name, kind: "positional" as const })),
  voiceParams: [
    { name: "speed", label: "Speed", type: "number", min: 0.5, max: 1.5, step: 0.05 },
    { name: "seed", label: "Seed", type: "integer", min: 0, max: 2 ** 31 - 1 },
  ],
  /** The built-in aliases and the server's profiles, then the current
   *  design from Settings (066 mockup screen 1). */
  async voices(config): Promise<VoiceListing[]> {
    const cfg = config as unknown as VoiceConfig;
    const profiles = await serverProfiles(cfg.omnivoice.url);
    const seen = new Set<string>();
    const out: VoiceListing[] = [];
    for (const name of [...BUILTIN_ALIASES, ...profiles]) {
      const t = name.trim();
      if (!t || seen.has(t.toLowerCase())) continue;
      seen.add(t.toLowerCase());
      out.push({ id: `${ALIAS}${t}`, label: t });
    }
    const instruct = composeInstruct(cfg.omnivoice);
    if (instruct) out.push({ id: `${DESIGN}${instruct}`, label: `Design: ${instruct}` });
    // The voice Settings speaks with is the listed default (067 A-6): the
    // alias in alias mode, the design in design mode. A clone is a path on
    // the server, never a listed voice, so clone mode marks none.
    const settings =
      cfg.omnivoice.voiceSource === "alias" && cfg.omnivoice.voice
        ? `${ALIAS}${cfg.omnivoice.voice.trim()}`
        : cfg.omnivoice.voiceSource === "design" && instruct
          ? `${DESIGN}${instruct}`
          : undefined;
    return out.map((v) => (settings && v.id.toLowerCase() === settings.toLowerCase() ? { ...v, default: true as const } : v));
  },
  promptInstructions(config, voice) {
    const cfg = config as unknown as VoiceConfig;
    // Tags are accepted in clone mode only — and a conversation's voice is
    // never the clone source, so it is taught none (066 ADR-2).
    if (voice || cfg.omnivoice.voiceSource !== "clone") return undefined;
    return [
      "Speech cues: you may add these sounds where they fit, written as a cue in double brackets,",
      `e.g. [[laughter]] or [[sigh]] — ${OMNIVOICE_TAGS.map((t) => `[[${t}]]`).join(", ")}.`,
      "Use them sparingly. They are heard, never shown.",
    ].join(" ");
  },
  async speak(text, config, _sessionId, cues, voice) {
    const cfg = config as unknown as VoiceConfig;
    // Clone mode is the only one that accepts tags. The others still strip
    // single-bracket tags: an agent prompt edited before 054 may yet tell the
    // model to write `[laughter]` itself, and those modes reject the utterance.
    // A conversation's voice is an alias or a design, never the clone (O-2).
    if (voice) voiceFields(voice);
    const spoken = !voice && cfg.omnivoice.voiceSource === "clone" ? withOmnivoiceTags(text, cues) : stripBracketTags(text);
    if (!spoken) return { durationMs: 0 };
    const res = await streamOmnivoice(spoken, cfg, voice);
    const buffer = await res.arrayBuffer();
    const mimeType = res.headers.get("content-type") ?? "audio/mpeg";
    const bitrate = 128000;
    const durationMs = Math.round((buffer.byteLength * 8 / bitrate) * 1000);
    const base64 = Buffer.from(buffer).toString("base64");
    return { durationMs: Math.max(durationMs, 500), audioUrl: `data:${mimeType};base64,${base64}` };
  },
  async interrupt() {},
});
