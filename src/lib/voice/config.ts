import "server-only";
import path from "path";
import { dataDir } from "@/os/data-dir";
import { writeFileAtomic } from "@/os/atomic-write";
import { readJsonFile } from "@/os/json-file";
import { isBlankSecret, maskSecrets } from "@/lib/config/mask";
import type { SpeakMode, VoiceConfig, VoiceOutputMode } from "./types";

/** Resolved per call, never at module load: the data dir is a per-process
 *  setting that tests and DataFS clones change after this module is imported. */
const configPath = () => path.join(dataDir(), "voice-config.json");

/** The file the voice settings are kept in — what the log's redaction of held
 *  secrets stamps to know they changed. */
export function voiceConfigFile(): string {
  return configPath();
}

export const DEFAULT_VOICE_CONFIG: VoiceConfig = {
  sttUrl: "http://localhost:8082",
  sttModel: "Systran/faster-distil-whisper-small.en",
  language: "en",
  activationMode: "button",
  wakeWord: "hey bos",
  wakeWordEngine: "speaches",
  activationKey: "ControlLeft",
  vadThreshold: 0.75,
  minSilenceMs: 700,
  ttsProvider: "omnivoice",
  openai: {
    url: "https://api.openai.com",
    apiKey: "",
    model: "tts-1",
    voice: "nova",
    speed: 1.0,
    responseFormat: "mp3",
  },
  omnivoice: {
    url: "http://localhost:7861",
    voiceSource: "design",
    voice: "nova",
    designGender: "female",
    designAge: "",
    designPitch: "",
    designStyle: "",
    designEnglishAccent: "",
    designChineseDialect: "",
    refAudioPath: "",
    refText: "",
    language: "", // Auto
    format: "mp3",
    // Generation Settings (Omnivoice defaults)
    speed: 1.0,
    numStep: 32,
    guidanceScale: 2.0,
    denoise: true,
    preprocessPrompt: true,
    postprocessOutput: true,
    padDuration: 0.1,
    fadeDuration: 0.1,
    // Advanced Controls
    tShift: 0.1,
    layerPenaltyFactor: 5.0,
    positionTemperature: 5.0,
    classTemperature: 0.0,
    // Stable voice by default: a fixed seed (not randomized) keeps the same
    // voice across every utterance in a conversation. Since this Omnivoice
    // build ignores the OpenAI voice aliases, the seed IS the voice identity
    // in "auto"/alias mode.
    seed: 42,
    randomizeSeed: false,
    // Audio Controls
    pitchSemitones: 0.0,
    tempo: 1.0,
    volume: 1.0,
    normalize: false,
  },
  interruptGraceMs: 2000,
  awakeTimeoutMs: 5000,
  voiceOutput: "off",
  speak: "all",
};

const SPEAK_MODES: readonly SpeakMode[] = ["all", "quoted", "no-asterisks"];

/** Output used to be up to two booleans: an "Enable voice mode" master switch
 *  (older still) and a speakReplies flag that only counted while it was on. */
interface LegacyVoiceConfig {
  enabled?: boolean;
  speakReplies?: boolean;
}

function migrateOutputMode(legacy: LegacyVoiceConfig, stored: Partial<VoiceConfig>): VoiceOutputMode {
  if (stored.voiceOutput) return stored.voiceOutput;
  const spoken = legacy.enabled === undefined
    ? legacy.speakReplies === true
    : legacy.enabled && legacy.speakReplies !== false;
  return spoken ? "audio" : "off";
}

/** The stored voice settings merged over the defaults; the defaults alone when
 *  nothing has been saved yet. A file that exists but cannot be read or parsed
 *  THROWS — read as defaults, the next save would overwrite the user's settings
 *  with them. */
export async function loadVoiceConfig(): Promise<VoiceConfig> {
  const parsed = (await readJsonFile(configPath(), "voice settings file voice-config.json")) as
    | (Partial<VoiceConfig> & LegacyVoiceConfig)
    | undefined;
  if (parsed === undefined) return { ...DEFAULT_VOICE_CONFIG };
  const { enabled, speakReplies, ...stored } = parsed;
  const omnivoice = { ...DEFAULT_VOICE_CONFIG.omnivoice, ...(stored.omnivoice ?? {}) };
  // Migrate configs saved before voiceSource existed: infer the active source
  // from whichever field was populated so an existing clone setup isn't
  // silently downgraded.
  if (stored.omnivoice && !stored.omnivoice.voiceSource) {
    omnivoice.voiceSource = stored.omnivoice.refAudioPath ? "clone" : "alias";
  }
  return {
    ...DEFAULT_VOICE_CONFIG,
    ...stored,
    voiceOutput: migrateOutputMode({ enabled, speakReplies }, stored),
    openai: { ...DEFAULT_VOICE_CONFIG.openai, ...(stored.openai ?? {}) },
    omnivoice,
  };
}

/** A setting's VALUE was refused — the caller's mistake, unlike a file that
 *  cannot be read or written. */
export class VoiceConfigValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoiceConfigValueError";
  }
}

/** A save. The OpenAI key is a secret: answered blank (`redactVoiceConfig`),
 *  so Settings → Voice sends it back blank with every OpenAI field it saves —
 *  and a blank key keeps the stored one (the one masking policy,
 *  src/lib/config/mask.ts). It once stored the mask instead. */
export async function saveVoiceConfig(patch: Partial<VoiceConfig>): Promise<VoiceConfig> {
  if (patch.speak !== undefined && !SPEAK_MODES.includes(patch.speak)) {
    throw new VoiceConfigValueError(`voice setting "speak" must be one of ${SPEAK_MODES.join(", ")}, got "${String(patch.speak)}"`);
  }
  const current = await loadVoiceConfig();
  const { apiKey, ...openaiPatch } = patch.openai ?? {};
  const next: VoiceConfig = {
    ...current,
    ...patch,
    openai: { ...current.openai, ...openaiPatch, ...(isBlankSecret(apiKey) ? {} : { apiKey: apiKey as string }) },
    omnivoice: { ...current.omnivoice, ...(patch.omnivoice ?? {}) },
  };
  await writeFileAtomic(configPath(), JSON.stringify(next, null, 2));
  return next;
}

/** The settings as answered: each secret blank (the one masking policy,
 *  src/lib/config/mask.ts), with `secretsSet` saying which are stored. */
export function maskVoiceConfig(cfg: VoiceConfig): { config: VoiceConfig; secretsSet: Record<string, boolean> } {
  const openai = maskSecrets(cfg.openai as unknown as Record<string, unknown>, ["apiKey"]);
  return {
    config: { ...cfg, openai: openai.values as unknown as VoiceConfig["openai"] },
    secretsSet: { "openai.apiKey": openai.secretsSet.apiKey },
  };
}

/** The settings with each secret blank, for an answer that has no
 *  `secretsSet` (the config registry's `load`). */
export function redactVoiceConfig(cfg: VoiceConfig): VoiceConfig {
  return maskVoiceConfig(cfg).config;
}

/** The secret values the voice settings hold — for the log's redaction of
 *  held secrets (src/lib/config/secret-values.ts); never written anywhere. */
export async function voiceSecretValues(): Promise<string[]> {
  const { openai } = await loadVoiceConfig();
  return openai.apiKey ? [openai.apiKey] : [];
}
