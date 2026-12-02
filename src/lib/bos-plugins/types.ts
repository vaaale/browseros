import type { CueSpec, SegmentCues } from "@/lib/cues/cues";
import type { VoiceListing, VoiceParams, VoiceParamSpec } from "@/lib/voice/types";
import type { BosPluginHooks } from "@/lib/plugins/types";
import type { HookScopeDeclaration } from "@/lib/assistant/hooks";
import type { EventEmitDeclaration } from "@/os/types";
// Framework-free — no server-only, no React. Safe to import from client.

/** One hook set an item's plugin registers (`sdk.registerHooks`, 057 FR-001).
 *  It becomes a plugin in the one plugin registry, id `<itemId>:<id>`, listed in
 *  Settings → Hooks as "<item> · <name ?? id>". */
export interface ItemHookSetDeclaration {
  /** Unique within the item: /^[a-z0-9][a-z0-9._-]{0,63}$/. */
  id: string;
  name?: string;
  description?: string;
  /** Where it applies. Absent: BOS-owned chat runs (FR-007). `"self"` is this item. */
  scope?: HookScopeDeclaration;
  hooks: Partial<BosPluginHooks>;
  /** Cue names this set does not want replayed into the model's view
   *  (060 FR-020). Declarative — there is nothing to decide per turn. The
   *  stored message keeps its cues; this is a view. */
  cueReplay?: { suppress: string[] };
  /** A longer limit, in ms, for the points that take one — `prepareTurn`
   *  only, and only when the set declares it; at most 600000 (10 min), BOS's
   *  ceiling (067 ADR-4). Every other hook keeps 15000 ms. Refused by name at
   *  load otherwise. */
  budgets?: { prepareTurn?: number };
}

export interface PluginRouteContext {
  pluginId: string;
  log: { info(msg: string): void; warn(msg: string): void; error(msg: string): void };
}

export type RouteMethod = "GET" | "POST" | "PUT" | "DELETE" | "PATCH";

export type RouteHandler = (
  req: Request,
  ctx: PluginRouteContext,
) => Promise<Response>;

export interface RouteRegistration {
  method: RouteMethod;
  /** Normalised path, e.g. "/session" or "/app/bundle.js". Leading slash required. */
  path: string;
  handler: RouteHandler;
}

export interface SettingsPanelRegistration {
  pluginId: string;
  label: string;
  /** lucide-react icon name */
  icon: string;
  order: number;
  configSchema: Record<string, unknown>;
  /** Keys whose values are stored in the secrets store and never returned to the browser. */
  secretFields: string[];
}

/** What an item's PLUGIN may declare it uses (065 FR-009, C-2), in
 *  `plugin/bos-plugin.json`'s `"uses"`. A declaration the user is SHOWN — with
 *  the install consent and in Settings → Apps — not a grant they toggle;
 *  `sdk.<use>` refuses an item that did not declare it. Framework-free, so the
 *  client renders from it. A second use is a row here. */
export const PLUGIN_USES = {
  embeddings: {
    label: "Embeddings",
    /** Settings → Apps: the item's line, and the plugin-only row's chip title. */
    settings:
      "sends text to your embeddings model (Settings → AI Provider) to find related passages. Declared by the item; uninstall it to stop.",
    /** The Marketplace's consent dialogs: "It also …" / "<item> now also …". */
    consent: "sends text to your embeddings model (Settings → AI Provider) — on a paid provider, that is billed to you.",
    /** The words of `consent` the dialogs set in bold. */
    term: "embeddings model",
  },
  /** 062 FR-012, C-4: `sdk.mcp` — as the item's own agents, through each
   *  agent's allow-list (Settings → Agents). Item tools need no declaration. */
  mcp: {
    label: "MCP servers",
    settings:
      "calls servers you configured, as its own agents; each agent's servers are allowed in Settings → Agents. Declared by the item; uninstall it to stop.",
    consent:
      "calls MCP servers you configured (Settings → MCP Servers), as its own agents — which servers each may reach is yours to allow in Settings → Agents.",
    term: "MCP servers",
  },
} as const;

export type PluginUse = keyof typeof PLUGIN_USES;

/** A known declaration — for a manifest, and for a server answer. */
export function isPluginUse(u: unknown): u is PluginUse {
  return typeof u === "string" && Object.hasOwn(PLUGIN_USES, u);
}

export interface BosPluginManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  bosVersion?: string;
  sdkVersion?: string;
  entry?: string;
  /** What the plugin uses beyond running (PLUGIN_USES). Absent: nothing. */
  uses?: PluginUse[];
  /** 086: the event types this plugin emits (see ServiceManifest.emits). */
  emits?: EventEmitDeclaration[];
}

export interface BosPluginContext {
  pluginId: string;
  log: PluginRouteContext["log"];
}

export interface BosPluginModule {
  activate?(ctx: BosPluginContext): Promise<void>;
  deactivate?(ctx: BosPluginContext): Promise<void>;
}

/** A voice as an engine receives it: its own id, and the parameters it
 *  declared (066). The engine is implied — it is the one called. */
export interface EngineVoice {
  id: string;
  params?: VoiceParams;
}

/** What an engine can do in its CURRENT configuration (070 FR-017): a member
 *  it declares may be switched off — never on. Absent or `undefined`: what is
 *  declared works. */
export interface EngineCapabilities {
  stream?: boolean;
  deleteVoice?: boolean;
}

/** The audio format of a streamed segment (070 FR-001): little-endian,
 *  interleaved, signed 16-bit PCM. */
export interface SpeechStreamFormat {
  sampleRate: number;
  channels: 1 | 2;
  encoding: "pcm16";
}

/** A segment as it streams in (070 FR-001, design D-3): its format, known
 *  before any audio, and the audio in order. A throw from `audio` is the
 *  stream breaking, in the engine's own words. */
export interface SpeechStream {
  format: SpeechStreamFormat;
  audio: AsyncIterable<Uint8Array>;
}

/** What `stream` is handed: `speak`'s arguments, and the signal that aborts
 *  the engine's upstream request (barge-in, the browser going away). `cues`
 *  and `voice` follow `speak`'s rules. */
export interface SpeechStreamRequest {
  text: string;
  config: Record<string, unknown>;
  sessionId: string;
  cues?: SegmentCues;
  voice?: EngineVoice;
  signal: AbortSignal;
}

export interface VoiceEnginePlugin {
  id: string;
  displayName: string;
  // An engine's settings are its item's settings panel (registerSettingsPanel),
  // drawn by Settings → Voice beside the engine — there is no per-engine schema.
  /**
   * A visual presence for the agent — BOS hosts this URL in its presence window
   * and drives its lifecycle (036). The surface renders media, reports its aspect
   * ratio and whether it is actually playing; it owns no connect/disconnect UI.
   * Absent for engines that only produce sound.
   */
  surface?: { url: string; label?: string };
  onSessionStart?(sessionId: string): Promise<void>;
  onSessionEnd?(sessionId: string): Promise<void>;
  /**
   * The speech cues this engine understands (054). Absent: the engine gets
   * clean text and no cues at all. Every cue outside the list is dropped
   * before `speak` is called.
   */
  cues?: CueSpec[];
  /**
   * How to use those cues, appended to the agent's system prompt while this is
   * the active engine and voice output is on. Must depend only on
   * configuration, so it is identical turn to turn. Undefined/empty: nothing
   * is advertised (e.g. a mode of the engine that accepts no cues).
   */
  promptInstructions?(config: Record<string, unknown>, voice?: EngineVoice): string | undefined | Promise<string | undefined>;
  /**
   * Declared ⇔ this engine honours a per-request voice (066 FR-006): the
   * parameters a voice of it may carry. `[]`: a voice carries none. An engine
   * without it is never handed a voice — a request naming one is refused
   * naming the engine, never spoken in its global voice.
   */
  voiceParams?: VoiceParamSpec[];
  /** The engine's voices (066 FR-002). Absent: it has no list, and a voice id
   *  is passed to it as given. */
  voices?(config: Record<string, unknown>): Promise<VoiceListing[]>;
  /** Make a voice from reference audio and what is said in it (066 FR-009).
   *  Core hands it the BYTES, read from the VFS — never a path. Throws the
   *  engine's own reason when its server refuses the reference. */
  createVoice?(
    ref: { audio: Uint8Array; mimeType: string; transcript: string; label: string },
    config: Record<string, unknown>,
  ): Promise<{ id: string; label: string }>;
  /** Delete a voice it made (066 FR-011, C-9). Declared only by an engine that
   *  can: an engine without it offers no Delete anywhere. */
  deleteVoice?(id: string, config: Record<string, unknown>): Promise<void>;
  /**
   * What the engine can do in its current configuration (070 FR-017, design
   * D-2) — asked on every use, never cached: an engine whose server API is one
   * of its settings may stream or delete in one and not the other. It may
   * switch off `stream` and `deleteVoice`; it never adds a member it lacks.
   */
  capabilities?(config: Record<string, unknown>): EngineCapabilities | Promise<EngineCapabilities>;
  /**
   * Speak a segment as it is synthesized (070 FR-001, design D-3). Resolves once
   * the format is known — for a server, when its response headers arrived — so
   * every refusal made before audio (an unknown voice: an error NAMED
   * `VoiceNotFoundError`) is a rejection here, as from `speak`. Core uses it
   * when the caller asked for a stream, no audio sink is active, and
   * `capabilities` does not switch it off; otherwise `speak`.
   */
  stream?(request: SpeechStreamRequest): Promise<SpeechStream>;
  /** `text` is clean. `cues` is passed only to an engine declaring `cues`, and
   *  holds only cues from its own vocabulary. `voice` is passed only to an
   *  engine declaring `voiceParams`, with only the parameters it declared; it
   *  must speak in it or throw naming it (066 FR-006). */
  speak(
    text: string,
    config: Record<string, unknown>,
    sessionId: string,
    cues?: SegmentCues,
    voice?: EngineVoice,
  ): Promise<{ durationMs: number; audioUrl?: string }>;
  interrupt(sessionId: string): Promise<void>;
  /**
   * Is the engine ready — its server reachable, its model loaded? Shown by
   * Settings → Voice. Throwing means "could not tell", reported with the cause.
   */
  status?(config: Record<string, unknown>): Promise<{ ok: boolean; detail: string }>;
  /**
   * Audio sinks render audio that another engine generated (e.g. a lip-synced
   * avatar). While a sink reports itself active, the voice pipeline routes every
   * utterance to it instead of playing in the browser — so the avatar speaks the
   * conversation whatever TTS engine is selected.
   */
  isSinkActive?(): boolean | Promise<boolean>;
  playAudio?(audio: { dataUrl: string; durationMs: number }, sessionId: string): Promise<void>;
}
