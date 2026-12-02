export type TTSProviderType = "openai-compatible" | "omnivoice";
/** How the agent's replies reach the user (036). One setting, so "a face on
 *  screen with the sound off" is not a representable state:
 *  - "off"    — replies are text only; nothing is synthesized.
 *  - "audio"  — replies are spoken.
 *  - "avatar" — replies are spoken by an embodied engine in the presence window. */
export type VoiceOutputMode = "off" | "audio" | "avatar";
export type VoiceActivationMode = "button" | "wake-word" | "key";
export type WakeWordEngine = "speaches" | "onnx";
export type VoiceStatus =
  | "idle"
  | "dormant"       // always-on: waiting for wake word
  | "awake"         // wake word detected — ready to receive utterance (green mic)
  | "listening"     // recording speech
  | "transcribing"
  | "thinking"
  | "speaking"
  | "interrupting";

export interface OpenAITTSConfig {
  url: string;
  apiKey: string;
  model: string;
  voice: string;
  speed: number;
  responseFormat: "mp3" | "wav" | "opus" | "aac" | "flac";
}

export type OmnivoiceVoiceSource = "alias" | "design" | "clone";
export type OmnivoiceFormat = "mp3" | "wav" | "flac" | "ogg";

export interface OmnivoiceTTSConfig {
  url: string;
  /** Which voice input is active — the provider sends ONLY the matching field
   *  (alias→voice, design→instruct, clone→ref_audio) so a leftover value in
   *  another field can't override the selection. */
  voiceSource: OmnivoiceVoiceSource;
  voice: string;

  // Voice design — structured attributes composed into the `instruct` string
  // (empty string = "no preference", dropped from the composition). Order:
  // gender, age, pitch, style, english accent, chinese dialect, then manual.
  designGender: string;
  designAge: string;
  designPitch: string;
  designStyle: string;
  designEnglishAccent: string;
  designChineseDialect: string;

  // Voice clone
  refAudioPath: string;
  refText: string;

  // Speech
  language: string; // "" = Auto
  format: OmnivoiceFormat;

  // Generation Settings
  speed: number;              // 0.5–1.5
  numStep: number;            // 4–64
  guidanceScale: number;      // 0–4
  denoise: boolean;
  preprocessPrompt: boolean;
  postprocessOutput: boolean;
  padDuration: number;
  fadeDuration: number;

  // Advanced Controls (nested under Generation Settings in Omnivoice's UI)
  tShift: number;             // 0.01–1
  layerPenaltyFactor: number; // 0–10
  positionTemperature: number;// 0–10
  classTemperature: number;   // 0–2
  seed: number | null;
  randomizeSeed: boolean;

  // Audio Controls
  pitchSemitones: number;     // -12–12
  tempo: number;              // 0.5–2
  volume: number;             // 0–2
  normalize: boolean;
}

export interface VoiceConfig {
  // STT
  sttUrl: string;
  sttModel: string;
  language: string;

  // Activation
  activationMode: VoiceActivationMode;
  wakeWord: string;
  wakeWordEngine: WakeWordEngine;
  /** KeyboardEvent.code used for key-to-talk (e.g. "ControlLeft"). Held-down =
   *  recording; release = submit. Ignored in other activation modes. */
  activationKey: string;

  // VAD
  vadThreshold: number;
  minSilenceMs: number;

  // TTS
  ttsProvider: string; // "openai-compatible" | "omnivoice" | plugin-registered id
  openai: OpenAITTSConfig;
  omnivoice: OmnivoiceTTSConfig;

  // Real-time conversation
  /** Interruptions within this window (ms) after the agent starts speaking
   *  amend + resubmit the previous message; later interruptions start a new turn. */
  interruptGraceMs: number;
  /** How long (ms) the agent stays awake (no wake word needed) after a turn. */
  awakeTimeoutMs: number;
  /** THE output switch, driven by the speaker and video buttons in the Assistant
   *  input row. Nothing else gates speech: if this isn't "off", replies are
   *  spoken — whether the message was typed or dictated. */
  voiceOutput: VoiceOutputMode;
  /** What of a reply is read aloud (061 FR-014): everything, only "quoted"
   *  speech, or everything except single-*asterisk* narration. Asterisks
   *  themselves are never read. A file without it reads as "all". */
  speak: SpeakMode;
}

export type SpeakMode = "all" | "quoted" | "no-asterisks";

// ── A voice (066) ──────────────────────────────────────────────────────────
// Framework-free, like the rest of this file: the server, the desktop's
// speaker and the popover's sliders all read these.

/** A voice's parameters — only those its engine declares (FR-002a). */
export type VoiceParams = Record<string, number | boolean | string>;

/** An engine's voice by its own id (FR-001). Core does not interpret `id`. */
export interface Voice {
  engine: string;
  id: string;
  params?: VoiceParams;
}

/** One parameter a voice of this engine may carry, with its range. */
export type VoiceParamSpec = { name: string; label?: string } & (
  | { type: "number"; min: number; max: number; step?: number }
  | { type: "integer"; min: number; max: number }
  | { type: "boolean" }
  | { type: "choice"; values: string[]; earlier?: EarlierForm }
);

/** A parameter's EARLIER form (070 FR-018, design D-10): the stored values it
 *  still accepts, and what each means today — data, so the server, core's
 *  picker and an app's picker read one declaration. A number within
 *  `min`–`max` names today's value by the first `map` entry whose bound holds;
 *  the last entry has no bound. */
export interface EarlierForm {
  type: "number";
  min: number;
  max: number;
  map: ({ below: number; value: string } | { upTo: number; value: string } | { value: string })[];
}

/** One voice an engine lists (FR-002). */
export interface VoiceListing {
  id: string;
  label: string;
  /** The voice this engine speaks when no conversation voice is given — what
   *  Settings → Voice speaks with when the engine is the global one (067
   *  ADR-7). At most one. */
  default?: true;
  cloned?: true;
}

/** A conversation's voice as stored: a Voice plus display snapshots core takes
 *  at set time and never interprets (design ADR-1, O-1) — so a failure can name
 *  "Mira (cloned)" and "Higgs Audio v3" after that engine is gone. */
export interface ConversationVoice extends Voice {
  label?: string;
  engineLabel?: string;
}

/** A listed voice, with what core knows of it beside its engine (066 ADR-8). */
export interface LibraryVoice extends VoiceListing {
  /** The VFS path it was cloned from (core's clone record) — answered to
   *  Settings and to the app that cloned it, never to another app. */
  reference?: string;
  /** How many conversations use it — for Settings only, when asked. */
  usage?: number;
}

/** One engine that takes a voice, as the voice library lists it. */
export interface EngineVoices {
  engine: string;
  displayName: string;
  params: VoiceParamSpec[];
  canList: boolean;
  canClone: boolean;
  canDelete: boolean;
  voices?: LibraryVoice[];
  /** The speech cues a voice of this engine is spoken with — the names a run
   *  in its voice is taught (067 FR-005, G-4); [] = none. Absent only beside
   *  an `error` saying why it could not be told. */
  cues?: string[];
  /** The engine's own reason its voices — or its cues — could not be told. */
  error?: string;
}

/** What Settings → Voice speaks with (067 FR-006, G-5): the global engine and
 *  the voice it speaks when no conversation voice is given. */
export interface SettingsVoice {
  engine: string;
  engineLabel: string;
  /** The engine's listed `default`; null when it lists no voices. */
  voice: { id: string; label: string } | null;
  /** The cues the global voice is spoken with; [] = none. */
  cues: string[];
  /** The engine is not installed, or its list or cues could not be read. */
  error?: string;
}

/** The voice library's answer: every engine that takes a voice, and what
 *  Settings → Voice uses. */
export interface VoiceLibrary {
  engines: EngineVoices[];
  settings: SettingsVoice;
}

/** A clone's reference: a VFS path to read — or bytes (base64) saved THERE
 *  first (066 C-5). */
export type CloneAudio = { path: string } | { path: string; bytes: string; mimeType?: string };
