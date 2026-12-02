// window.__bos.voice — an app's own speech, and the one voice output setting
// (spec 061 FR-004, FR-017, C-1, C-4; design §4).
//
//   npm run test:unit -- tests/apps/iframe-sdk-voice.test.ts
//
// The SDK an app receives, run in a fake opaque-origin frame: what it posts to
// the parent, and what it does with what the parent pushes back. A run is
// asked to be spoken with `assistant.startRun({ speak: true })` — there is no
// `speakRun`: a separate call would race a run that finished first (C-1).

import { test, expect } from "@playwright/test";
import { appFrame as frame, sdkSource } from "./_sdk-frame";

type VoiceState = { speaking: boolean; runId?: string; messageId?: string; error?: string };
type Bos = {
  assistant: { startRun: (o: Record<string, unknown>) => Promise<unknown> };
  voice: {
    stop: () => Promise<unknown>;
    onState: (cb: (s: VoiceState) => void) => () => void;
    getOutput: () => Promise<string>;
    setOutput: (mode: string) => Promise<string>;
  };
};

let source: string;
test.beforeAll(async () => {
  source = await sdkSource();
});
const appFrame = () => frame<Bos>(source);
const calls = (app: ReturnType<typeof appFrame>, method: string) => app.posted.filter((m) => m.method === method);

test("startRun carries speak — the request to speak is part of starting the run", async () => {
  const app = appFrame();
  void app.bos.assistant.startRun({ conversationId: "c", agentId: "a", message: "hi", speak: true });
  expect(calls(app, "assistant:start-run")[0].params.speak).toBe(true);
});

test("stop, getOutput and setOutput are calls to the parent", async () => {
  const app = appFrame();
  const stopped = app.bos.voice.stop();
  app.reply("voice:stop", { result: { ok: true } });
  await stopped;

  const read = app.bos.voice.getOutput();
  app.reply("voice:get-output", { result: { voiceOutput: "audio" } });
  expect(await read).toBe("audio");

  const set = app.bos.voice.setOutput("off");
  expect(calls(app, "voice:set-output")[0].params).toEqual({ voiceOutput: "off" });
  app.reply("voice:set-output", { result: { voiceOutput: "off" } });
  expect(await set).toBe("off");
});

test("onState hears the parent's pushes; one subscription is shared; the last unsubscribe ends it", async () => {
  const app = appFrame();
  const a: VoiceState[] = [];
  const b: VoiceState[] = [];
  const offA = app.bos.voice.onState((s) => a.push(s));
  const offB = app.bos.voice.onState((s) => b.push(s));
  expect(calls(app, "voice:subscribe")).toHaveLength(1);
  app.reply("voice:subscribe", { result: { ok: true } });
  app.deliver({ __bos_voice_state: true, state: { speaking: true, runId: "r", messageId: "m" } });
  app.deliver({ __bos_voice_state: true, state: { speaking: false, error: "the browser could not play the audio" } });
  expect(a).toEqual([{ speaking: true, runId: "r", messageId: "m" }, { speaking: false, error: "the browser could not play the audio" }]);
  expect(b).toEqual(a);

  offA();
  expect(calls(app, "voice:unsubscribe")).toHaveLength(0);
  offB();
  expect(calls(app, "voice:unsubscribe")).toHaveLength(1);
  app.deliver({ __bos_voice_state: true, state: { speaking: true } });
  expect(a).toHaveLength(2);
});

test("a refused subscription is told to the listeners, with the cause — never silence", async () => {
  const app = appFrame();
  const got: VoiceState[] = [];
  app.bos.voice.onState((s) => got.push(s));
  app.reply("voice:subscribe", { error: 'Capability "voice" not granted' });
  await new Promise((r) => setImmediate(r));
  expect(got).toEqual([{ speaking: false, error: 'Capability "voice" not granted' }]);
});

// ── 066: voices ─────────────────────────────────────────────────────────────
//
// Before 066 an app could not ask which voices an engine has, give its
// conversation one, or clone one — `__bos.voice` was stop/onState/getOutput/
// setOutput. The reference recording crosses postMessage as an ArrayBuffer.

type Bos066 = {
  voice: {
    listVoices: (engine?: string) => Promise<unknown>;
    getConversationVoice: (id: string) => Promise<unknown>;
    setConversationVoice: (id: string, voice: unknown) => Promise<unknown>;
    createVoice: (opts: Record<string, unknown>) => Promise<unknown>;
    deleteVoice: (engine: string, id: string) => Promise<unknown>;
    preview: (voice: unknown, text: string) => Promise<unknown>;
  };
};
const frame066 = () => frame<Bos066>(source);
const settle = () => new Promise((r) => setImmediate(r));

test("066: listVoices, get/setConversationVoice and deleteVoice are calls to the parent, answering the result", async () => {
  const app = frame066();
  const listed = app.bos.voice.listVoices("higgs-tts");
  expect(calls(app as never, "voice:list-voices")[0].params).toEqual({ engine: "higgs-tts" });
  app.reply("voice:list-voices", { result: { engines: [{ engine: "higgs-tts", voices: [] }] } });
  expect(await listed).toEqual([{ engine: "higgs-tts", voices: [] }]);

  const set = app.bos.voice.setConversationVoice("app.x.1", { engine: "higgs-tts", id: "mira" });
  expect(calls(app as never, "voice:set-conversation-voice")[0].params).toEqual({ conversationId: "app.x.1", voice: { engine: "higgs-tts", id: "mira" } });
  app.reply("voice:set-conversation-voice", { result: { voice: { engine: "higgs-tts", id: "mira", label: "Mira" } } });
  expect(await set).toEqual({ engine: "higgs-tts", id: "mira", label: "Mira" });

  const got = app.bos.voice.getConversationVoice("app.x.1");
  app.reply("voice:get-conversation-voice", { result: { voice: null } });
  expect(await got).toBeNull();

  const del = app.bos.voice.deleteVoice("higgs-tts", "mira");
  expect(calls(app as never, "voice:delete-voice")[0].params).toEqual({ engine: "higgs-tts", id: "mira" });
  app.reply("voice:delete-voice", { result: { ok: true } });
  await del;
});

test("066 FR-015: preview(voice, text) is a call to the parent, and its refusal is the app's error", async () => {
  const app = frame066();
  const voice = { engine: "higgs-tts", id: "mira", params: { speed: 1.1 } };
  const ok = app.bos.voice.preview(voice, "You came back.");
  expect(calls(app as never, "voice:preview")[0].params).toEqual({ voice, text: "You came back." });
  app.reply("voice:preview", { result: { ok: true } });
  await ok;

  const refused = app.bos.voice.preview(voice, "Hello.");
  app.reply("voice:preview", { error: "voice output is off — turn it on to preview a voice" });
  // The SDK runs in the frame's realm: its Error is not this realm's, which
  // `rejects.toThrow` cannot take — so the message is read.
  const err = (await refused.then(() => null, (e: unknown) => e)) as { message?: string } | null;
  expect(err?.message).toMatch(/voice output is off/);
});

test("066: createVoice posts a path, or the recording's bytes as an ArrayBuffer", async () => {
  const app = frame066();
  const fromPath = app.bos.voice.createVoice({ engine: "e", label: "Mira", transcript: "Hi.", audio: { path: "/r.wav" } });
  await settle();
  expect(calls(app as never, "voice:create-voice")[0].params).toEqual({ engine: "e", label: "Mira", transcript: "Hi.", audio: { path: "/r.wav" } });
  app.reply("voice:create-voice", { result: { voice: { engine: "e", id: "mira", label: "Mira" } } });
  expect(await fromPath).toEqual({ engine: "e", id: "mira", label: "Mira" });

  const bytes = new Uint8Array([1, 2, 3, 4]);
  void app.bos.voice.createVoice({ engine: "e", label: "Mira", transcript: "Hi.", audio: { path: "/r.wav", bytes: bytes.subarray(1, 3), mimeType: "audio/wav" } });
  await settle();
  const sent = calls(app as never, "voice:create-voice")[1].params.audio as { bytes: ArrayBuffer; path: string; mimeType: string };
  expect(Object.prototype.toString.call(sent.bytes)).toBe("[object ArrayBuffer]");
  expect([...new Uint8Array(sent.bytes)]).toEqual([2, 3]);
  expect(sent).toMatchObject({ path: "/r.wav", mimeType: "audio/wav" });
});

test("067: getSettingsVoice() asks the parent and answers its settings", async () => {
  const app = frame<{ voice: { getSettingsVoice: () => Promise<unknown> } }>(source);
  const got = app.bos.voice.getSettingsVoice();
  expect(calls(app as never, "voice:get-settings-voice")).toHaveLength(1);
  const settings = { engine: "higgs-tts", engineLabel: "Higgs TTS", voice: null, cues: [] };
  app.reply("voice:get-settings-voice", { result: { settings } });
  expect(await got).toEqual(settings);
});

// 066 FR-018 (2026-10-24): a recording's text, from BOS's one speech
// recognition. The bytes cross postMessage as an ArrayBuffer; the answer is
// `{ text }`; "not configured" keeps its name, so an app can show nothing.
test("066 FR-018: transcribe posts the bytes as an ArrayBuffer or the path, answers { text }, and keeps a refusal's name", async () => {
  const app = frame<{ voice: { transcribe: (audio: Record<string, unknown>) => Promise<unknown> } }>(source);
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const heard = app.bos.voice.transcribe({ bytes: bytes.subarray(1, 3), mimeType: "audio/wav" });
  await settle();
  const sent = calls(app as never, "voice:transcribe")[0].params.audio as { bytes: ArrayBuffer; mimeType: string };
  expect(Object.prototype.toString.call(sent.bytes)).toBe("[object ArrayBuffer]");
  expect([...new Uint8Array(sent.bytes)]).toEqual([2, 3]);
  expect(sent.mimeType).toBe("audio/wav");
  app.reply("voice:transcribe", { result: { text: "Hello there." } });
  expect(await heard).toEqual({ text: "Hello there." });

  const fromPath = app.bos.voice.transcribe({ path: "/Voices/take.wav" });
  await settle();
  expect(calls(app as never, "voice:transcribe")[1].params).toEqual({ audio: { path: "/Voices/take.wav" } });
  app.reply("voice:transcribe", { error: "speech recognition is not configured — set the STT URL in Settings → Voice", errorName: "SttNotConfiguredError" });
  const err = (await fromPath.then(() => null, (e: unknown) => e)) as { name?: string } | null;
  expect(err?.name).toBe("SttNotConfiguredError");
});

// 061 FR-018 (amended 2026-10-26): a reply of the app's own conversation
// spoken again — named by its ids, never by text the app supplies.
test("061 FR-018: speak({ conversationId, messageId }) is a call to the parent, and its refusal is the app's error", async () => {
  const app = frame<{ voice: { speak: (opts: { conversationId: string; messageId: string }) => Promise<unknown> } }>(source);
  const ok = app.bos.voice.speak({ conversationId: "app.x.1", messageId: "a1" });
  expect(calls(app as never, "voice:speak")[0].params).toEqual({ conversationId: "app.x.1", messageId: "a1" });
  app.reply("voice:speak", { result: { ok: true } });
  await ok;

  const refused = app.bos.voice.speak({ conversationId: "app.x.1", messageId: "u1" });
  app.reply("voice:speak", { error: "message u1 is not a reply" });
  const err = (await refused.then(() => null, (e: unknown) => e)) as { message?: string } | null;
  expect(err?.message).toBe("message u1 is not a reply");
});
