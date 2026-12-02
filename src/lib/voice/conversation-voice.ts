import "server-only";
import type { ConversationOwner } from "@/os/chats-dir";
import { assertCallerOwns } from "@/lib/assistant/conversation-access";
import { readConversationFile, writeConversationVoice } from "@/lib/assistant/conversation-store";
import { getVoiceEngine } from "./engine-registry";
import { loadVoiceConfig } from "./config";
import { readCloneRecord } from "./clone-record";
import { checkVoiceParams, checkVoiceShape, currentParams, voiceUnavailableMessage } from "./voice-check";
import type { ConversationVoice, Voice } from "./types";
import "./tts"; // side-effect: the built-in engines are registered before one is looked up

// A conversation's voice (066 FR-003; design ADR-3): the `voice` key of its
// file — reserved in the conversation store, so a metadata write cannot set
// it — written by ONE function, behind the one route, the item SDK and the
// app's voice broker alike.

/** Why a voice cannot be set, with the status a route answers: the caller's
 *  mistake (400), or an engine that could not say whether it has the voice
 *  (502). */
export class ConversationVoiceRefusedError extends Error {
  constructor(message: string, readonly status: 400 | 502 = 400) {
    super(message);
    this.name = "ConversationVoiceRefusedError";
  }
}

/** The conversation's voice, or null when it has none. A stored value that
 *  is not a voice THROWS, naming the conversation: read as "none", the reply
 *  would be spoken in a voice nobody chose (C-3). */
export async function getConversationVoice(conversationId: string): Promise<ConversationVoice | null> {
  const file = await readConversationFile(conversationId);
  if (file?.voice === undefined) return null;
  const why = checkVoiceShape(file.voice);
  if (why) throw new Error(`conversation ${conversationId} has a damaged voice: ${why}`);
  const voice = file.voice as ConversationVoice;
  // A parameter stored in its earlier form is answered in today's (070
  // FR-018) — read-time only: the file keeps what it holds. An engine that is
  // not installed cannot say, so its voice is answered as stored.
  const specs = getVoiceEngine(voice.engine)?.voiceParams;
  return voice.params && specs ? { ...voice, params: currentParams(voice.params, specs) } : voice;
}

/** Set (or, with null, clear) the conversation's voice, as its owner.
 *
 *  The voice is checked against its engine — installed, takes a voice,
 *  declares its parameters, lists its id when it has a list — and stored with
 *  core's own label snapshots (never the caller's). Answers what was stored. */
export async function setConversationVoice(
  conversationId: string,
  voice: Voice | null,
  caller: ConversationOwner,
): Promise<ConversationVoice | null> {
  assertCallerOwns(conversationId, caller);
  if (voice === null) {
    await writeConversationVoice(conversationId, undefined);
    return null;
  }
  const shape = checkVoiceShape(voice);
  if (shape) throw new ConversationVoiceRefusedError(shape);
  const engine = getVoiceEngine(voice.engine);
  if (!engine) throw new ConversationVoiceRefusedError(`the voice engine "${voice.engine}" is not installed`);
  if (!engine.voiceParams) {
    throw new ConversationVoiceRefusedError(voiceUnavailableMessage({ ...voice, engineLabel: engine.displayName }, "takes no per-conversation voice"));
  }
  const params = checkVoiceParams(voice, engine.voiceParams);
  if (params) throw new ConversationVoiceRefusedError(params);

  let label = voice.id;
  if (engine.voices) {
    let listed;
    try {
      listed = await engine.voices((await loadVoiceConfig()) as unknown as Record<string, unknown>);
    } catch (err) {
      throw new ConversationVoiceRefusedError(`cannot check the voice "${voice.id}" with ${engine.displayName}: ${(err as Error).message}`, 502);
    }
    const found = listed.find((v) => v.id === voice.id);
    if (!found) {
      throw new ConversationVoiceRefusedError(`the voice "${voice.id}" is not one ${engine.displayName} has (${listed.map((v) => v.id).join(", ") || "it lists none"})`);
    }
    // A clone is named as the user named it: an engine may list it by id.
    label = (await readCloneRecord()).find((c) => c.engine === voice.engine && c.id === voice.id)?.label ?? found.label;
  }
  const stored: ConversationVoice = {
    engine: voice.engine,
    id: voice.id,
    // Today's form (070 FR-019): the one writer writes the current shape.
    ...(voice.params && Object.keys(voice.params).length ? { params: currentParams({ ...voice.params }, engine.voiceParams) } : {}),
    label,
    engineLabel: engine.displayName,
  };
  await writeConversationVoice(conversationId, { ...stored });
  return stored;
}
