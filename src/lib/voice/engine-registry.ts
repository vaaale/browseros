import type { VoiceEnginePlugin } from "@/lib/bos-plugins/types";
import { isPresenceLive } from "./presence";
import { checkVoiceParamSpec } from "./voice-check";

const KEY = "__bos_voice_engines__" as const;

function getRegistry(): Map<string, VoiceEnginePlugin> {
  const g = globalThis as Record<string, unknown>;
  if (!g[KEY]) g[KEY] = new Map<string, VoiceEnginePlugin>();
  return g[KEY] as Map<string, VoiceEnginePlugin>;
}

/** An engine whose voice capabilities do not hold together (066 FR-002a,
 *  design ADR-2) — refused where it arrives, naming what is wrong. */
export class VoiceEngineRegistrationError extends Error {
  constructor(engineId: string, why: string) {
    super(`voice engine "${engineId}" cannot be registered: ${why}`);
    this.name = "VoiceEngineRegistrationError";
  }
}

/** Why `engine`'s voice members cannot work, or null. Checked once, at
 *  registration: a voice is passed only to an engine declaring `voiceParams`,
 *  so `voices`/`createVoice`/`deleteVoice` without it would offer voices no
 *  request could use. */
function voiceSupportRefusal(engine: VoiceEnginePlugin): string | null {
  // Members core CALLS (070): one that is not a function would fail in the
  // middle of a reply, far from the engine that declared it.
  for (const member of ["stream", "capabilities"] as const) {
    if (engine[member] !== undefined && typeof engine[member] !== "function") return `${member} must be a function`;
  }
  for (const member of ["voices", "createVoice", "deleteVoice"] as const) {
    if (engine[member] !== undefined && engine.voiceParams === undefined) {
      return `it declares ${member} but no voiceParams — an engine that takes a voice declares the parameters one may carry ([] for none)`;
    }
  }
  if (engine.deleteVoice !== undefined && engine.createVoice === undefined) return "it declares deleteVoice but no createVoice — it can only delete voices it can make";
  if (engine.voiceParams === undefined) return null;
  if (!Array.isArray(engine.voiceParams)) return "voiceParams must be a list of parameter declarations";
  const seen = new Set<string>();
  for (const spec of engine.voiceParams) {
    const why = checkVoiceParamSpec(spec);
    if (why) return why;
    if (seen.has(spec.name)) return `voice parameter "${spec.name}" is declared twice`;
    seen.add(spec.name);
  }
  return null;
}

export function registerVoiceEngine(engine: VoiceEnginePlugin): void {
  const why = voiceSupportRefusal(engine);
  if (why) throw new VoiceEngineRegistrationError(engine.id, why);
  getRegistry().set(engine.id, engine);
}

export function unregisterVoiceEngine(id: string): void {
  getRegistry().delete(id);
}

/** What `engine` can do now, in `config` (070 FR-017, design D-2) — the ONE
 *  place core asks. A member the engine does not declare is never on. */
export async function engineCapabilities(engine: VoiceEnginePlugin, config: Record<string, unknown>): Promise<{ stream: boolean; deleteVoice: boolean }> {
  const now = engine.capabilities ? await engine.capabilities(config) : {};
  return {
    stream: !!engine.stream && now?.stream !== false,
    deleteVoice: !!engine.deleteVoice && now?.deleteVoice !== false,
  };
}

export function getVoiceEngine(id: string): VoiceEnginePlugin | undefined {
  return getRegistry().get(id);
}

export function listVoiceEngines(): VoiceEnginePlugin[] {
  return [...getRegistry().values()];
}

/** The engine currently able to render audio generated elsewhere (see
 *  VoiceEnginePlugin.isSinkActive), excluding `excludeId` — the configured
 *  engine already delivers its own audio.
 *
 *  An engine with a surface must ALSO hold a live presence lease: "the plugin
 *  says its socket is up" is not evidence that anything is on screen, and
 *  routing audio to a surface that isn't rendering loses the reply entirely
 *  (036 FR-013). Engines with no surface — a speaker, a phone bridge — have
 *  nothing to render and are trusted on isSinkActive() alone. */
export async function findActiveAudioSink(excludeId: string): Promise<VoiceEnginePlugin | undefined> {
  for (const engine of listVoiceEngines()) {
    if (engine.id === excludeId || !engine.isSinkActive || !engine.playAudio) continue;
    if (engine.surface && !isPresenceLive(engine.id)) continue;
    if (await engine.isSinkActive()) return engine;
  }
  return undefined;
}
