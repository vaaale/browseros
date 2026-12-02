// An app may PREVIEW a voice (066 FR-015, amendment 2026-10-22): role-play's
// card editor lets the user hear a character's voice before choosing it.
//
//   npm run test:unit -- tests/apps/voice-broker-preview.test.ts
//
// A preview is not a run. It goes through the ONE desktop speaker as a speak
// request with no claim (nothing waits on it on the server), so it waits its
// turn behind a reply already speaking, is spoken by the voice's own engine,
// and stops with everything else. It is the app's speech: `voice.stop()` and
// the app's `onState` cover it. Its text is a sample, not a reply.
//
// It does NOT depend on the voice output switch (066 FR-015, amended
// 2026-10-24 by the user): that switch decides whether CONVERSATIONS are
// spoken. A preview is the user asking to hear a voice, like Settings →
// Voice's own Preview. It used to be refused while the switch was off, so
// role-play's studio could not play a voice without turning every chat's
// speech on first.

import { test, expect } from "@playwright/test";
import { getVoiceBroker } from "../../src/components/apps/voice-broker";
import { _setDesktopSpeechForTests } from "../../src/lib/voice/client/desktop-speech";
import type { RunSnapshot, SpeakRequest } from "../../src/lib/voice/client/speech-controller";

const spoken: SpeakRequest[] = [];

test.beforeEach(() => {
  spoken.length = 0;
  _setDesktopSpeechForTests({
    speak: (r) => void spoken.push(r as SpeakRequest),
    stopAll: () => undefined,
    stopCaller: () => undefined,
    onState: (_c, cb) => {
      cb({ speaking: false });
      return () => undefined;
    },
  });
});
test.afterEach(() => _setDesktopSpeechForTests(undefined));

function voiceOutput(mode: string) {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    if (String(input) === "/api/voice") return new Response(JSON.stringify({ config: { voiceOutput: mode }, engines: [] }), { status: 200 });
    throw new Error(`unstubbed fetch: ${String(input)}`);
  }) as unknown as typeof fetch;
  return () => void (globalThis.fetch = original);
}

const target = { windowId: "w1", push: () => undefined };
const MIRA = { engine: "higgs-tts", id: "mira", params: { speed: 1.1 } };

async function snapshotOf(r: SpeakRequest): Promise<RunSnapshot> {
  return new Promise((resolve) => {
    const off = r.source.subscribe((s) => {
      resolve(s);
      queueMicrotask(off);
    });
  });
}

test("a preview is spoken by the desktop speaker, in the voice, as this app's speech, with no claim", async () => {
  const restore = voiceOutput("audio");
  try {
    const answer = await getVoiceBroker("roleplay-preview").handle("voice:preview", { voice: MIRA, text: "You came back." }, target);
    expect(answer).toEqual({ ok: true });
    expect(spoken).toHaveLength(1);
    const r = spoken[0];
    expect(r.claimId, "nothing on the server waits on a preview").toBeNull();
    expect(r.caller).toEqual({ item: "roleplay-preview" });
    expect(r.voice).toMatchObject(MIRA);
    expect(r.runId).toMatch(/^preview:/);
    const snap = await snapshotOf(r);
    expect(snap.ended).toBe(true);
    expect(snap.messages).toHaveLength(1);
    expect(snap.messages[0]).toMatchObject({ text: "You came back.", final: true, cues: [] });
  } finally {
    restore();
  }
});

test("two previews are two requests — the speaker queues them, never mixes them", async () => {
  const restore = voiceOutput("audio");
  try {
    const broker = getVoiceBroker("roleplay-preview-2");
    await broker.handle("voice:preview", { voice: MIRA, text: "One." }, target);
    await broker.handle("voice:preview", { voice: MIRA, text: "Two." }, target);
    expect(spoken.map((r) => r.runId)).toHaveLength(2);
    expect(new Set(spoken.map((r) => r.runId)).size).toBe(2);
  } finally {
    restore();
  }
});

test("with voice output off, a preview is still spoken — the switch is about conversations, not a voice the user asked to hear", async () => {
  const restore = voiceOutput("off");
  try {
    const answer = await getVoiceBroker("roleplay-preview-off").handle("voice:preview", { voice: MIRA, text: "Hello." }, target);
    expect(answer).toEqual({ ok: true });
    expect(spoken).toHaveLength(1);
    expect(spoken[0]).toMatchObject({ claimId: null, caller: { item: "roleplay-preview-off" }, voice: MIRA });
  } finally {
    restore();
  }
});

test("a malformed voice, an empty text, or a text longer than a sample is refused by name, and nothing is spoken", async () => {
  const restore = voiceOutput("audio");
  try {
    const broker = getVoiceBroker("roleplay-preview-bad");
    await expect(broker.handle("voice:preview", { voice: { engine: "higgs-tts" }, text: "Hi." }, target)).rejects.toThrow(/id/);
    await expect(broker.handle("voice:preview", { voice: MIRA, text: "  " }, target)).rejects.toThrow(/text/);
    await expect(broker.handle("voice:preview", { voice: MIRA, text: "x".repeat(301) }, target)).rejects.toThrow(/300/);
    expect(spoken).toHaveLength(0);
  } finally {
    restore();
  }
});

// 070 design D-13: an app's preview and Settings' are the same shape, from ONE
// module (`preview-source.ts`): a source that has said one finished message.
test("070: an app's preview source says its sample as one finished message, as Settings' does", async () => {
  const { sampleSource } = await import("../../src/lib/voice/client/preview-source");
  let snapshot: RunSnapshot | null = null;
  sampleSource("preview:x", { text: "Hear me.", cues: [] }).subscribe((s) => void (snapshot = s));
  expect(snapshot).toEqual({ messages: [{ id: "preview:x:sample", text: "Hear me.", cues: [], final: true }], ended: true });
});
