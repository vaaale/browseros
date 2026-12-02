// A preview says its whole sample, whatever Settings → Voice's "speak" mode.
//
//   npm run test:unit -- tests/voice/preview-speak-mode.test.ts
//
// REPRODUCTION (production, 2026-10-24). With `speak: "quoted"` — only text in
// quotation marks is spoken, which suits role-play — Settings → Voice's
// "Preview voice" made NO request at all: the speaker's segmenter filtered the
// sample ("Hello! I am your BOS voice assistant…", no quotes) down to nothing,
// and the button went back to "Preview voice" with nothing said. The TTS
// server's request counter did not move. An app's preview (066 FR-015) went
// the same way. A preview is a sample the user asked to hear — like the voice
// output switch (066 FR-015 amended), the speak mode is about conversations.

import { test, expect } from "@playwright/test";
import { SpeechController, type RunSnapshot, type RunSpeechSource, type SpeakRequest } from "../../src/lib/voice/client/speech-controller";
import { createSpeechClient } from "../../src/lib/voice/client/speech-client";
import { AudioTimeline } from "../../src/lib/voice/client/audio-timeline";
import { speakSettingsPreview } from "../../src/lib/voice/client/settings-preview";
import { PREVIEW_TEXT } from "../../src/lib/voice/preview";
import { fakeContext, flush } from "./_fake-audio";

function quotedDesk() {
  const texts: string[] = [];
  const fetchStub = (async (_url: string, init: RequestInit) => {
    texts.push(String(JSON.parse(String(init.body)).text));
    return new Response(JSON.stringify({ ok: true, durationMs: 10, audioUrl: null }), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const client = createSpeechClient({ fetch: fetchStub, timeline: new AudioTimeline({ createContext: () => fakeContext().ctx }) });
  const controller = new SpeechController({
    ...client,
    renew: async () => ({ unknown: [] }),
    settle: async () => undefined,
    vocabulary: () => [],
    speakMode: () => "quoted",
    every: () => () => undefined,
    reportFailure: () => undefined,
    interrupt: () => undefined,
  });
  return { controller, texts };
}

const said = (text: string): RunSpeechSource => ({
  subscribe(cb: (s: RunSnapshot) => void) {
    cb({ messages: [{ id: "m1", text, cues: [], final: true }], ended: true });
    return () => undefined;
  },
});

const settle = async () => {
  for (let i = 0; i < 20; i++) await flush();
};

test("Settings → Voice's preview is spoken with the speak mode set to quoted", async () => {
  const d = quotedDesk();
  speakSettingsPreview(d.controller, []);
  await settle();
  expect(d.texts.join(" "), "the preview made no TTS request").toContain(PREVIEW_TEXT.split(/[.!?]/)[0]);
});

test("an app's preview is spoken with the speak mode set to quoted", async () => {
  const d = quotedDesk();
  const { getVoiceBroker } = await import("../../src/components/apps/voice-broker");
  const { _setDesktopSpeechForTests } = await import("../../src/lib/voice/client/desktop-speech");
  _setDesktopSpeechForTests(d.controller as unknown as Parameters<typeof _setDesktopSpeechForTests>[0]);
  try {
    await getVoiceBroker("roleplay-quoted").handle("voice:preview", { voice: { engine: "higgs-tts", id: "default" }, text: "You came back." }, { windowId: "w", push: () => undefined });
    await settle();
    expect(d.texts).toEqual(["You came back."]);
  } finally {
    _setDesktopSpeechForTests(undefined);
  }
});

test("a reply still follows the speak mode: with quoted, only its quoted words are spoken", async () => {
  const d = quotedDesk();
  const reply: SpeakRequest = { runId: "r1", claimId: null, caller: "bos", source: said('She smiles. "You came back." She turns away.'), voice: null };
  d.controller.speak(reply);
  await settle();
  expect(d.texts).toEqual(["You came back."]);
});
