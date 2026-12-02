"use client";

// An app's voice API, served in the parent frame (spec 061 FR-004, FR-017,
// C-4; design §4). The `voice` capability gate has already run (IframeApp →
// capability-gate.ts).
//
//   voice:stop          stop THIS app's speech — the parent's app id, never
//                       one the frame names
//   voice:subscribe     push `{__bos_voice_state, state}` to the window as this
//                       app's speech starts, stops or fails — and as the voice
//                       output switch changes, from anywhere (`state.output`):
//                       an app's speaker button must show the switch as it is
//   voice:unsubscribe
//   voice:get-output    the ONE voiceOutput setting (036)…
//   voice:set-output    …changed through the voice config store's one patch
//                       path, so the Assistant's speaker button follows it
//
// 066 — the voice library and a conversation's voice, each a same-origin call
// AS THIS APP (`x-bos-app`: the parent's app id, never one the frame names),
// through the one client (voice-library.ts), whose URLs go through confineUrl:
//
//   voice:list-voices               the engines' voices (never `usage`: that
//                                   is other owners' business, 059 FR-011)
//   voice:get-conversation-voice    the app's own conversation's voice…
//   voice:set-conversation-voice    …set or cleared (the server checks it)
//   voice:create-voice              clone from a VFS path, or from bytes (an
//                                   ArrayBuffer across postMessage, sent as
//                                   base64) saved to that path first (C-5);
//                                   the gate asked fs:read / fs:write (C-8)
//   voice:delete-voice              a clone this app made (C-9)
//   voice:get-settings-voice        what Settings → Voice speaks with (067):
//                                   the global engine, its default voice, its
//                                   cues
//   voice:record                    a voice reference recorded BY BOS for this
//                                   app (067 C-3): WAV bytes back, the topbar
//                                   pill naming the app while it records
//   voice:stop-recording            end this app's recording now
//   voice:preview                   speak a short sample in a voice (FR-015):
//                                   a speak request with no claim through the
//                                   ONE desktop speaker — queued, the voice's
//                                   own engine, this app's speech; spoken
//                                   whatever the voice output switch says
//                                   (that switch is about conversations)
//   voice:speak                     a reply of the app's OWN conversation
//                                   spoken again (061 FR-018): read as this
//                                   app through the conversation's route (its
//                                   owner check, 059), in the conversation's
//                                   voice — the stored text and cues, through
//                                   the ONE desktop speaker; no claim, and,
//                                   like a preview, whatever the switch says
//   voice:transcribe                a recording's text (FR-018): its bytes (an
//                                   ArrayBuffer across postMessage) or a path
//                                   in Files (the gate asked fs:read), through
//                                   BOS's one STT route — `{ text }`; "not
//                                   configured" rejects by name

import { desktopSpeech } from "@/lib/voice/client/desktop-speech";
import { appRecording } from "@/lib/voice/client/app-recording";
import { getVoiceConfig, getVoiceConfigError, loadVoiceConfig, patchVoiceConfig, subscribeVoiceConfig } from "@/lib/voice/client/config-store";
import type { SpeechState } from "@/lib/voice/client/speech-controller";
import { messageSource, sampleSource } from "@/lib/voice/client/preview-source";
import { checkVoiceShape } from "@/lib/voice/voice-check";
import type { CloneAudio, Voice, VoiceOutputMode } from "@/lib/voice/types";
import {
  bytesToBase64,
  cloneVoiceRequest,
  deleteVoiceRequest,
  fetchSettingsVoice,
  fetchVoiceLibrary,
  getConversationVoiceRequest,
  setConversationVoiceRequest,
  storedReplyRequest,
} from "@/lib/voice/client/voice-library";
import { transcribeRequest, type ClipRequest } from "@/lib/voice/client/transcribe";

const OUTPUT_MODES: readonly VoiceOutputMode[] = ["off", "audio", "avatar"];

/** How the broker reaches one window of the app. */
interface VoiceTarget {
  windowId: string;
  push: (message: unknown) => void;
  /** The installed app's name, as the PARENT knows it — what the recording
   *  pill shows (067 ADR-9). Never a name the frame supplies. */
  appName?: string;
}

export function isVoiceBrokerMethod(method: string): boolean {
  return method.startsWith("voice:");
}

export class VoiceBroker {
  /** One state subscription per window. */
  private readonly watching = new Map<string, () => void>();

  constructor(readonly appId: string) {}

  async handle(method: string, params: Record<string, unknown>, target: VoiceTarget): Promise<unknown> {
    switch (method) {
      case "voice:stop":
        desktopSpeech().stopCaller({ item: this.appId });
        return { ok: true };
      case "voice:subscribe": {
        this.unwatch(target.windowId);
        // One state, two sources: this app's speech (the desktop's speaker)
        // and the ONE voice output switch (the shared config store, which the
        // Assistant's speaker button patches too). Pushed whenever either
        // changes; `output` is absent only until the config has been read.
        let speech: SpeechState = { speaking: false, pending: false };
        let last = "";
        const push = () => {
          const output = getVoiceConfig()?.voiceOutput;
          const state = { ...speech, ...(output ? { output } : {}) };
          const key = JSON.stringify(state);
          if (key === last) return;
          last = key;
          target.push({ __bos_voice_state: true, state });
        };
        const offSpeech = desktopSpeech().onState({ item: this.appId }, (s) => {
          speech = s;
          push();
        });
        const offConfig = subscribeVoiceConfig(push);
        this.watching.set(target.windowId, () => {
          offSpeech();
          offConfig();
        });
        // Read the switch if this page has not yet; its answer is pushed by the
        // subscription above, and a failed read is the store's `error`.
        if (!getVoiceConfig()) void loadVoiceConfig();
        return { ok: true };
      }
      case "voice:unsubscribe":
        this.unwatch(target.windowId);
        return { ok: true };
      case "voice:get-output":
        return { voiceOutput: await this.output() };
      case "voice:set-output": {
        const mode = params.voiceOutput as VoiceOutputMode;
        if (!OUTPUT_MODES.includes(mode)) {
          throw new Error(`voiceOutput must be one of ${OUTPUT_MODES.join(", ")}, not ${JSON.stringify(params.voiceOutput)}`);
        }
        const saved = await patchVoiceConfig({ voiceOutput: mode });
        return { voiceOutput: saved?.voiceOutput ?? mode };
      }
      case "voice:list-voices":
        return { engines: (await fetchVoiceLibrary(typeof params.engine === "string" && params.engine ? { engine: params.engine } : {}, this.callerHeaders)).engines };
      case "voice:get-conversation-voice":
        return { voice: await getConversationVoiceRequest(text(params.conversationId, "conversationId"), this.callerHeaders) };
      case "voice:set-conversation-voice":
        return { voice: await setConversationVoiceRequest(text(params.conversationId, "conversationId"), (params.voice ?? null) as Voice | null, this.callerHeaders) };
      case "voice:create-voice":
        return {
          voice: await cloneVoiceRequest(
            {
              engine: text(params.engine, "engine"),
              label: String(params.label ?? ""),
              transcript: String(params.transcript ?? ""),
              audio: relayedAudio(params.audio),
            },
            this.callerHeaders,
          ),
        };
      case "voice:preview": {
        const why = checkVoiceShape(params.voice);
        if (why) throw new Error(why);
        const sample = typeof params.text === "string" ? params.text.trim() : "";
        if (!sample) throw new Error("a preview needs a text to say");
        if (sample.length > PREVIEW_MAX_CHARS) {
          throw new Error(`a preview says a sample of at most ${PREVIEW_MAX_CHARS} characters, not ${sample.length}`);
        }
        // Not gated on the voice output switch (066 FR-015, amended
        // 2026-10-24): that switch decides whether conversations are spoken;
        // a preview is the user asking to hear a voice, as in Settings → Voice.
        const runId = `preview:${crypto.randomUUID()}`;
        desktopSpeech().speak({ runId, claimId: null, caller: { item: this.appId }, source: sampleSource(runId, { text: sample, cues: [] }), voice: params.voice as Voice, speak: "all" });
        return { ok: true };
      }
      case "voice:speak": {
        const conversationId = text(params.conversationId, "conversationId");
        const reply = await storedReplyRequest(conversationId, text(params.messageId, "messageId"), this.callerHeaders);
        const voice = await getConversationVoiceRequest(conversationId, this.callerHeaders);
        // A job of its own, so a reply its run already spoke is spoken again;
        // no `speak` override — the user's Speak setting reads it, as it read
        // the reply's run (FR-014). Queued (C-2): an app interrupting its own
        // speech stops it first (FR-019).
        const runId = `replay:${crypto.randomUUID()}`;
        desktopSpeech().speak({ runId, claimId: null, caller: { item: this.appId }, source: messageSource(reply), voice });
        return { ok: true };
      }
      case "voice:get-settings-voice":
        return { settings: await fetchSettingsVoice(this.callerHeaders) };
      case "voice:record": {
        // BOS records in its own page, through the one recorder, for THIS app
        // (the parent's id and name — never the frame's), behind the pill.
        const { wav, durationMs } = await appRecording().start({
          appId: this.appId,
          appName: target.appName ?? this.appId,
          windowId: target.windowId,
          maxSeconds: params.maxSeconds,
        });
        // An ArrayBuffer of exactly the recording (a view's buffer may be larger).
        const audio = wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength) as ArrayBuffer;
        return { audio, mimeType: "audio/wav", durationMs };
      }
      case "voice:transcribe":
        return { text: (await transcribeRequest(relayedClip(params.audio), this.callerHeaders)).transcript };
      case "voice:stop-recording":
        appRecording().stop(this.appId);
        return { ok: true };
      case "voice:delete-voice":
        await deleteVoiceRequest(text(params.engine, "engine"), text(params.id, "id"), this.callerHeaders);
        return { ok: true };
      default:
        throw new Error(`unknown voice method ${method}`);
    }
  }

  /** Who this broker speaks for — the registry key, the parent frame's own
   *  knowledge of which app it serves (059 FR-007). */
  private get callerHeaders(): Record<string, string> {
    return { "x-bos-app": this.appId };
  }

  /** The window closed: its speech-state subscription ends, and a recording
   *  it asked for is discarded — nobody is left to answer (067 ADR-9). */
  detachWindow(windowId: string): void {
    this.unwatch(windowId);
    appRecording().cancelFor(windowId);
  }

  private unwatch(windowId: string): void {
    this.watching.get(windowId)?.();
    this.watching.delete(windowId);
  }

  /** Read fresh: the app is asking what is true now, not what this page last saw. */
  private async output(): Promise<VoiceOutputMode> {
    await loadVoiceConfig();
    // A failed load keeps the page's previous copy for its own consumers; an
    // app asking now gets the failure, not that copy.
    const error = getVoiceConfigError();
    const cfg = getVoiceConfig();
    if (error || !cfg) throw new Error(`the voice settings could not be read: ${error ?? "no answer"}`);
    return cfg.voiceOutput;
  }
}

/** A required string parameter, refused by name. */
function text(v: unknown, name: string): string {
  if (typeof v !== "string" || !v) throw new Error(`${name} is required`);
  return v;
}

/** The reference as the server takes it: a path, or a path and its bytes —
 *  an ArrayBuffer (or a typed array) from the frame, sent as base64. */
function relayedAudio(v: unknown): CloneAudio {
  const audio = v as { path?: unknown; bytes?: unknown; mimeType?: unknown } | undefined;
  const path = text(audio?.path, "audio.path");
  if (audio?.bytes === undefined) return { path };
  // By tag, not `instanceof`: the buffer was made in the app's frame.
  const bytes = Object.prototype.toString.call(audio.bytes) === "[object ArrayBuffer]"
    ? new Uint8Array(audio.bytes as ArrayBuffer)
    : ArrayBuffer.isView(audio.bytes) ? new Uint8Array(audio.bytes.buffer, audio.bytes.byteOffset, audio.bytes.byteLength) : null;
  if (!bytes) throw new Error("audio.bytes must be an ArrayBuffer of the recording");
  return { path, bytes: bytesToBase64(bytes), ...(typeof audio.mimeType === "string" ? { mimeType: audio.mimeType } : {}) };
}

/** A recording to transcribe as the route takes it (FR-018): a path in
 *  Files, or the bytes from the frame — an ArrayBuffer (or a typed array) —
 *  as a Blob of their type. */
function relayedClip(v: unknown): ClipRequest {
  const audio = v as { path?: unknown; bytes?: unknown; mimeType?: unknown } | undefined;
  if (typeof audio?.path === "string" && audio.bytes === undefined) return { path: text(audio.path, "audio.path") };
  if (audio?.bytes === undefined) throw new Error("audio must be { bytes, mimeType? } (a recording) or { path } (a recording in Files)");
  // By tag, not `instanceof`: the buffer was made in the app's frame.
  const bytes = Object.prototype.toString.call(audio.bytes) === "[object ArrayBuffer]"
    ? new Uint8Array(audio.bytes as ArrayBuffer)
    : ArrayBuffer.isView(audio.bytes) ? new Uint8Array(audio.bytes.buffer, audio.bytes.byteOffset, audio.bytes.byteLength) : null;
  if (!bytes) throw new Error("audio.bytes must be an ArrayBuffer of the recording");
  return { bytes: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: typeof audio.mimeType === "string" ? audio.mimeType : "" }) };
}

/** A preview is a sample, not a reply (FR-015). */
const PREVIEW_MAX_CHARS = 300;

const brokers = new Map<string, VoiceBroker>();

export function getVoiceBroker(appId: string): VoiceBroker {
  let broker = brokers.get(appId);
  if (!broker) {
    broker = new VoiceBroker(appId);
    brokers.set(appId, broker);
  }
  return broker;
}
