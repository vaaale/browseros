// The browser's client for the voice library and a conversation's voice
// (066 ADR-8, ADR-10) — the ONE place their routes are spelled. Settings →
// Voice and the Assistant's popover call it as BOS (no header); the app voice
// broker calls it with the app's `x-bos-app`, so the server decides who is
// asking (059 `callerFromRequest`). Framework-free.

import { responseError } from "@/lib/http/response-error";
import { confineUrl } from "@/components/apps/confine-url";
import type { SpeechCue } from "@/lib/cues/cues";
import type { CloneAudio, ConversationVoice, SettingsVoice, Voice, VoiceLibrary } from "../types";

type Headers = Record<string, string>;

/** A same-origin path under `base`, built from ids an APP may have supplied —
 *  so through the broker's one confinement rule (057 M1): a `..` id must not
 *  walk the relay onto another route. `confineUrl` decides on a resolved URL;
 *  the origin here only lets it resolve, and is dropped. */
function confined(base: string, ...segments: string[]): string {
  const url = confineUrl(`http://bos.local${base}`, segments.map(encodeURIComponent).join("/"));
  return url.pathname + url.search;
}

/** Base64 without Node's Buffer — this runs in the browser. Chunked, so a
 *  10 MB recording does not overflow the argument list. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

async function call<T>(url: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(await responseError(res));
  return (await res.json()) as T;
}

/** The engines' voices and what Settings → Voice speaks with (067 ADR-7). */
export async function fetchVoiceLibrary(opts: { engine?: string; usage?: boolean } = {}, headers: Headers = {}): Promise<VoiceLibrary> {
  const q = new URLSearchParams();
  if (opts.engine) q.set("engine", opts.engine);
  if (opts.usage) q.set("usage", "1");
  const query = q.toString();
  return call<VoiceLibrary>(`/api/voice/voices${query ? `?${query}` : ""}`, { headers });
}

/** What Settings → Voice speaks with, alone (067 FR-006). */
export async function fetchSettingsVoice(headers: Headers = {}): Promise<SettingsVoice> {
  return (await call<{ settings: SettingsVoice }>("/api/voice/voices/settings", { headers })).settings;
}

export async function cloneVoiceRequest(
  body: { engine: string; label: string; transcript: string; audio: CloneAudio },
  headers: Headers = {},
): Promise<{ engine: string; id: string; label: string }> {
  return (await call<{ voice: { engine: string; id: string; label: string } }>("/api/voice/voices", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  })).voice;
}

export async function deleteVoiceRequest(engine: string, id: string, headers: Headers = {}): Promise<void> {
  await call(confined("/api/voice/voices/", engine, id), { method: "DELETE", headers });
}

export async function getConversationVoiceRequest(conversationId: string, headers: Headers = {}): Promise<ConversationVoice | null> {
  return (await call<{ voice: ConversationVoice | null }>(confined("/api/assistant/conversations/", conversationId, "voice"), { headers })).voice;
}

/** A reply of the conversation as it was stored, to be spoken again (061
 *  FR-018): its text and the cues its run separated from it. Read through the
 *  conversation's own route, so its owner check is the one gate (059); a
 *  message that is absent, not a reply, or says nothing is refused by name. */
export async function storedReplyRequest(conversationId: string, messageId: string, headers: Headers = {}): Promise<{ id: string; text: string; cues: SpeechCue[] }> {
  const { messages } = await call<{ messages: { id: string; role: string; content?: string | null; cues?: SpeechCue[] }[] }>(
    confined("/api/assistant/conversations/", conversationId, "messages"),
    { headers },
  );
  const m = messages.find((x) => x.id === messageId);
  if (!m) throw new Error(`no message ${messageId} in conversation ${conversationId}`);
  if (m.role !== "assistant") throw new Error(`message ${messageId} is not a reply`);
  const text = m.content ?? "";
  if (!text.trim()) throw new Error(`message ${messageId} has nothing to say`);
  return { id: m.id, text, cues: m.cues ?? [] };
}

export async function setConversationVoiceRequest(conversationId: string, voice: Voice | null, headers: Headers = {}): Promise<ConversationVoice | null> {
  return (await call<{ voice: ConversationVoice | null }>(confined("/api/assistant/conversations/", conversationId, "voice"), {
    method: "PUT",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ voice }),
  })).voice;
}
