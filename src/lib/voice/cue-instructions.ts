import "server-only";
import { logger } from "@/lib/logging";
import { loadVoiceConfig } from "./config";
import { getVoiceEngine } from "./engine-registry";
import type { ConversationVoice, VoiceParams } from "./types";
import type { VoiceEnginePlugin } from "@/lib/bos-plugins/types";
import "./tts"; // side-effect: the built-in engines are registered before one is looked up

/** The `voiceCues` instruction block (061 FR-012): the SPEAKING engine's own
 *  instructions for its speech cues (054 FR-007), while voice output is on —
 *  the conversation's voice's engine when it has one (066 FR-004a, C-2), else
 *  the active engine. Never an agent's prompt, which would advertise one
 *  engine's vocabulary whatever engine is selected.
 *
 *  A voice whose engine is not installed, or takes no voice, teaches nothing
 *  and logs nothing: the reply's speech fails, named, at synthesis (066
 *  ADR-6), and a run is not taught cues no one will speak.
 *
 *  Containment, deliberately: a voice config that cannot be read, or an engine
 *  whose instructions throw, leaves the block empty and is logged with its
 *  cause — the run goes on without cues. That is what the voice-mode hook's
 *  guard did for these same instructions before they were a block, and a
 *  damaged voice-config.json must not take every chat down with it (it is
 *  reported where it is edited: Settings → Voice, and the voice-mode hook). */
export async function voiceCuesBlock(voice?: ConversationVoice | null): Promise<string> {
  try {
    const cfg = await loadVoiceConfig();
    if (cfg.voiceOutput === "off") return "";
    const engine = getVoiceEngine(voice?.engine ?? cfg.ttsProvider);
    if (voice && !engine?.voiceParams) return "";
    const engineVoice = voice ? { id: voice.id, ...(voice.params ? { params: voice.params } : {}) } : undefined;
    const config = cfg as unknown as Record<string, unknown>;
    const text = engineVoice ? await engine?.promptInstructions?.(config, engineVoice) : await engine?.promptInstructions?.(config);
    return text?.trim() ?? "";
  } catch (err) {
    logger().error("voice", "the voice engine's cue instructions were left out of the prompt", undefined, { error: (err as Error).message });
    return "";
  }
}

/** The cue names a voice of `engine` is SPOKEN with (067 FR-005, ADR-7) — by
 *  the rule that decides what a run is taught (`voiceCuesBlock`): the names of
 *  `engine.cues` when its instructions for that voice are non-empty, else [].
 *  Asked with no voice, as the global run is taught. An engine that teaches
 *  nothing for a voice (OmniVoice for a conversation voice) has no cues there,
 *  whatever it declares: saying otherwise would promise feelings never heard.
 *  An instructions throw propagates — the caller names it. */
export async function spokenCueNames(
  engine: VoiceEnginePlugin,
  config: Record<string, unknown>,
  voice?: { id: string; params?: VoiceParams },
): Promise<string[]> {
  if (!engine.cues?.length || !engine.promptInstructions) return [];
  const engineVoice = voice ? { id: voice.id, ...(voice.params ? { params: voice.params } : {}) } : undefined;
  const text = engineVoice ? await engine.promptInstructions(config, engineVoice) : await engine.promptInstructions(config);
  return text?.trim() ? engine.cues.map((c) => c.name) : [];
}
