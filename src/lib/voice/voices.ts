import "server-only";
import path from "path";
import { promises as fs } from "fs";
import type { ConversationOwner } from "@/os/chats-dir";
import * as vfs from "@/os/vfs";
import { listConversationIds } from "@/lib/agent/conversations-server";
import { itemConversationsDir } from "@/lib/assistant/conversation-location";
import { listInstalledItems } from "@/system/items/installed";
import type { VoiceEnginePlugin } from "@/lib/bos-plugins/types";
import { engineCapabilities, getVoiceEngine, listVoiceEngines } from "./engine-registry";
import { loadVoiceConfig } from "./config";
import { getConversationVoice } from "./conversation-voice";
import { readCloneRecord, updateCloneRecord, type CloneEntry } from "./clone-record";
import type { CloneAudio, EngineVoices, SettingsVoice, VoiceListing } from "./types";
import { spokenCueNames } from "./cue-instructions";
import "./tts"; // side-effect: the built-in engines are registered before they are listed

// The voice library (066 FR-002, FR-009 – FR-011, FR-013; design ADR-8):
// listing every engine's voices, cloning one from reference audio, deleting a
// clone — for Settings → Voice and for apps. Routes: /api/voice/voices and
// /api/voice/voices/[engine]/[id].
// What core alone knows of a clone is its record (clone-record.ts).

export type { EngineVoices, LibraryVoice, SettingsVoice } from "./types";

export interface CloneRequest {
  engine: string;
  label: string;
  transcript: string;
  audio: CloneAudio;
}

/** A library request refused, with the status a route answers. */
export class VoiceLibraryError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 413 | 422 | 502) {
    super(message);
    this.name = "VoiceLibraryError";
  }
}

/** The largest reference recording core takes (design ADR-8). */
export const MAX_REFERENCE_BYTES = 10 * 1024 * 1024;
const LIST_TIMEOUT_MS = 5_000;

/** A reference recording's type, from its extension — the only types taken. */
export const REFERENCE_TYPES: Readonly<Record<string, string>> = {
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".webm": "audio/webm",
};

const voiceKey = (engine: string, id: string) => `${engine}/${id}`;

/** Whether `caller` made this clone — the one rule for which clones an app
 *  may delete (C-9) and whose source it is shown. */
const clonedBy = (clone: CloneEntry, caller: ConversationOwner) =>
  caller === "bos" ? clone.createdBy === "bos" : clone.createdBy !== "bos" && clone.createdBy.item === caller.item;

const engineConfig = async () => (await loadVoiceConfig()) as unknown as Record<string, unknown>;

/** An engine's list, bounded: one slow engine must not hold the others. */
async function voicesOf(engine: VoiceEnginePlugin, config: Record<string, unknown>): Promise<VoiceListing[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${engine.displayName} did not list its voices within ${LIST_TIMEOUT_MS / 1000} s`)), LIST_TIMEOUT_MS);
  });
  try {
    return await Promise.race([engine.voices!(config), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Every engine that takes a voice (it declares `voiceParams`), or the one
 *  asked for, with its voices. `usage` — how many conversations use each — is
 *  for Settings only: an app must not learn of other owners' conversations
 *  (059 FR-011). A clone's `reference` — the path in the user's files it was
 *  made from — is for Settings and the app that cloned it only.
 *
 *  An engine whose list fails carries its own `error` and no voices —
 *  deliberate containment: one engine down must not empty the picker for the
 *  others. */
export async function listVoices(opts: { engine?: string; usage?: boolean; caller: ConversationOwner }): Promise<EngineVoices[]> {
  if (opts.usage && opts.caller !== "bos") throw new VoiceLibraryError("how many conversations use a voice is for Settings only", 403);
  const engines = listVoiceEngines().filter((e) => e.voiceParams && (!opts.engine || e.id === opts.engine));
  const [record, usage, config] = await Promise.all([readCloneRecord(), opts.usage ? countVoiceUsage() : undefined, engineConfig()]);
  return Promise.all(
    engines.map(async (engine): Promise<EngineVoices> => {
      const out: EngineVoices = {
        engine: engine.id,
        displayName: engine.displayName,
        params: engine.voiceParams ?? [],
        canList: !!engine.voices,
        canClone: !!engine.createVoice,
        canDelete: false,
      };
      const errors: string[] = [];
      // What it can do NOW, in its configuration (070 FR-017). An answer that
      // throws is the engine's error — and no Delete offered on a guess.
      try {
        out.canDelete = (await engineCapabilities(engine, config)).deleteVoice;
      } catch (err) {
        errors.push(`${engine.displayName} could not say what it can do: ${(err as Error).message}`);
      }
      let listed: VoiceListing[] | undefined;
      if (engine.voices) {
        try {
          listed = await voicesOf(engine, config);
        } catch (err) {
          errors.push((err as Error).message);
        }
      }
      if (listed) {
        out.voices = listed.map((v) => {
          const clone = record.find((c) => c.engine === engine.id && c.id === v.id);
          return {
            ...v,
            // The name the user gave it: an engine may list a clone by its id.
            ...(clone ? { label: clone.label } : {}),
            ...(clone || v.cloned ? { cloned: true as const } : {}),
            // Its source is a path in the user's files: for Settings and the
            // app that cloned it only. Another app picks the voice — the
            // library is one picker — without learning where it came from
            // (`voice` alone never makes the VFS readable, 066 C-8).
            ...(clone && (opts.caller === "bos" || clonedBy(clone, opts.caller)) ? { reference: clone.reference } : {}),
            ...(usage ? { usage: usage.get(voiceKey(engine.id, v.id)) ?? 0 } : {}),
          };
        });
      }
      // The cues a voice OF THIS ENGINE is taught (067 ADR-7) — asked for one
      // of its voices, as a conversation in it would be: its default, else
      // its first, else a voice it does not list. A throw is the engine's
      // error, never `cues: []` — "no cues" would be a plausible wrong answer.
      const probe = listed?.find((v) => v.default) ?? listed?.[0];
      try {
        out.cues = await spokenCueNames(engine, config, { id: probe?.id ?? "" });
      } catch (err) {
        errors.push(`${engine.displayName}'s cue instructions failed: ${(err as Error).message}`);
      }
      if (errors.length) out.error = errors.join("; ");
      return out;
    }),
  );
}

/** What Settings → Voice speaks with (067 FR-006, ADR-7): the global engine,
 *  its listed `default` voice, and the cues the global voice is taught. The
 *  same answer for Settings, the popover and apps. */
export async function settingsVoice(): Promise<SettingsVoice> {
  const cfg = await loadVoiceConfig();
  const id = cfg.ttsProvider;
  const engine = getVoiceEngine(id);
  if (!engine) return { engine: id, engineLabel: id, voice: null, cues: [], error: `the voice engine "${id}" that Settings → Voice uses is not installed` };
  const config = cfg as unknown as Record<string, unknown>;
  const out: SettingsVoice = { engine: id, engineLabel: engine.displayName, voice: null, cues: [] };
  const errors: string[] = [];
  if (engine.voices) {
    try {
      // `default` is the voice an engine speaks when no conversation voice is
      // given (types.ts VoiceListing) — what Settings → Voice speaks with.
      const listed = (await voicesOf(engine, config)).find((v) => v.default);
      if (listed) {
        const clone = (await readCloneRecord()).find((c) => c.engine === engine.id && c.id === listed.id);
        out.voice = { id: listed.id, label: clone?.label ?? listed.label };
      }
    } catch (err) {
      errors.push((err as Error).message);
    }
  }
  try {
    // As the global run is taught: with no voice.
    out.cues = await spokenCueNames(engine, config);
  } catch (err) {
    errors.push(`${engine.displayName}'s cue instructions failed: ${(err as Error).message}`);
  }
  if (errors.length) out.error = errors.join("; ");
  return out;
}

function engineFor(id: unknown): VoiceEnginePlugin {
  if (typeof id !== "string" || !id) throw new VoiceLibraryError("engine must be a voice engine's id", 400);
  const engine = getVoiceEngine(id);
  if (!engine || !engine.voiceParams) throw new VoiceLibraryError(`the voice engine "${id}" is not installed, or takes no voice`, 404);
  return engine;
}

/** Make a voice from reference audio and what is said in it (FR-009, FR-010).
 *
 *  Bytes are saved to the VFS path FIRST (C-5: the reference travels with
 *  the character), then the path is read and the BYTES — never a path — are
 *  handed to the engine. The engine's refusal is answered word for word. */
export async function cloneVoice(req: CloneRequest, caller: ConversationOwner): Promise<{ engine: string; id: string; label: string }> {
  const engine = engineFor(req?.engine);
  if (!engine.createVoice) throw new VoiceLibraryError(`${engine.displayName} cannot clone a voice`, 422);
  const label = typeof req.label === "string" ? req.label.trim() : "";
  if (!label) throw new VoiceLibraryError("label must name the voice", 400);
  const transcript = typeof req.transcript === "string" ? req.transcript.trim() : "";
  if (!transcript) throw new VoiceLibraryError("transcript must be what is said in the recording", 400);
  const audio = req.audio as { path?: unknown; bytes?: unknown; mimeType?: unknown } | undefined;
  if (!audio || typeof audio.path !== "string" || !audio.path.startsWith("/")) {
    throw new VoiceLibraryError("audio.path must be an absolute path in Files (the VFS)", 400);
  }
  const refPath = audio.path;
  const ext = path.posix.extname(refPath).toLowerCase();
  const mimeType = REFERENCE_TYPES[ext];
  if (!mimeType) {
    throw new VoiceLibraryError(`"${ext || refPath}" is not a reference recording's type — it must be ${Object.keys(REFERENCE_TYPES).join(", ")}`, 400);
  }

  if (audio.bytes !== undefined) {
    if (typeof audio.bytes !== "string") throw new VoiceLibraryError("audio.bytes must be base64", 400);
    if (audio.mimeType !== undefined && audio.mimeType !== mimeType) {
      throw new VoiceLibraryError(`audio.mimeType ${JSON.stringify(audio.mimeType)} contradicts ${refPath}, which is ${mimeType}`, 400);
    }
    if ((audio.bytes.length * 3) / 4 > MAX_REFERENCE_BYTES + 3) throw new VoiceLibraryError("a reference recording may be at most 10 MB", 413);
    const bytes = Buffer.from(audio.bytes, "base64");
    if (bytes.length > MAX_REFERENCE_BYTES) throw new VoiceLibraryError("a reference recording may be at most 10 MB", 413);
    if (!bytes.length) throw new VoiceLibraryError("audio.bytes is empty", 400);
    await vfs.writeBuffer(refPath, bytes);
  }

  let buffer: Buffer;
  try {
    buffer = await vfs.readBuffer(refPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new VoiceLibraryError(`there is no file ${refPath}`, 404);
    throw err;
  }
  if (buffer.length > MAX_REFERENCE_BYTES) throw new VoiceLibraryError("a reference recording may be at most 10 MB", 413);

  let made: { id: string; label: string };
  try {
    made = await engine.createVoice({ audio: new Uint8Array(buffer), mimeType, transcript, label }, await engineConfig());
  } catch (err) {
    // The engine's own words (US4 AS-4): its server knows why.
    throw new VoiceLibraryError((err as Error).message, 422);
  }
  if (!made || typeof made.id !== "string" || !made.id) throw new VoiceLibraryError(`${engine.displayName} made no voice id`, 502);
  const entry: CloneEntry = { engine: engine.id, id: made.id, label: made.label || label, reference: refPath, createdBy: caller, createdAt: Date.now() };
  await updateCloneRecord((entries) => [...entries.filter((e) => !(e.engine === entry.engine && e.id === entry.id)), entry]);
  return { engine: entry.engine, id: entry.id, label: entry.label };
}

/** Delete a cloned voice (FR-011, C-9) — only through an engine that
 *  declares `deleteVoice`. Settings may delete any cloned voice; an app only
 *  one it cloned. Conversations using it are not edited: they are refused,
 *  named, until given another (C-3). Either step's failure reaches the
 *  caller. */
export async function deleteVoice(engineId: string, id: string, caller: ConversationOwner): Promise<void> {
  const engine = engineFor(engineId);
  if (!engine.deleteVoice) throw new VoiceLibraryError(`${engine.displayName} cannot delete a voice`, 422);
  const config = await engineConfig();
  let can: boolean;
  try {
    can = (await engineCapabilities(engine, config)).deleteVoice;
  } catch (err) {
    throw new VoiceLibraryError(`${engine.displayName} could not say whether it can delete a voice: ${(err as Error).message}`, 502);
  }
  if (!can) throw new VoiceLibraryError(`${engine.displayName} cannot delete a voice in its current configuration`, 422);
  const clone = (await readCloneRecord()).find((c) => c.engine === engine.id && c.id === id);
  if (caller !== "bos") {
    // Refused without naming who did clone it: another owner's clone is
    // none of this app's business.
    if (!clone || !clonedBy(clone, caller)) throw new VoiceLibraryError(`the voice "${id}" was not cloned by this app; an app may delete only a voice it cloned`, 403);
  } else if (!clone) {
    // Not in core's record: only a voice the engine itself calls cloned.
    let listed: VoiceListing[] = [];
    if (engine.voices) {
      try {
        listed = await voicesOf(engine, config);
      } catch (err) {
        throw new VoiceLibraryError(`cannot check the voice "${id}" with ${engine.displayName}: ${(err as Error).message}`, 502);
      }
    }
    if (!listed.some((v) => v.id === id && v.cloned)) throw new VoiceLibraryError(`the voice "${id}" is not a cloned voice — only a clone can be deleted`, 400);
  }
  try {
    await engine.deleteVoice(id, config);
  } catch (err) {
    throw new VoiceLibraryError((err as Error).message, 502);
  }
  if (clone) await updateCloneRecord((entries) => entries.filter((e) => !(e.engine === engine.id && e.id === id)));
}

/** Conversations per voice, keyed `<engine>/<id>` — one scan of BOS's chats
 *  and every installed item's conversations, on demand. A conversation that
 *  cannot be read fails the count: "0 conversations" before a delete would be
 *  a lie (AGENTS.md §1.2). */
export async function countVoiceUsage(): Promise<Map<string, number>> {
  const ids = [...(await listConversationIds())];
  for (const item of await listInstalledItems()) {
    if (item.broken) continue;
    let names: string[];
    try {
      names = await fs.readdir(itemConversationsDir(item.id));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    for (const name of names) if (name.endsWith(".json")) ids.push(`app.${item.id}.${name.slice(0, -".json".length)}`);
  }
  const counts = new Map<string, number>();
  for (const id of ids) {
    const voice = await getConversationVoice(id);
    if (voice) counts.set(voiceKey(voice.engine, voice.id), (counts.get(voiceKey(voice.engine, voice.id)) ?? 0) + 1);
  }
  return counts;
}
