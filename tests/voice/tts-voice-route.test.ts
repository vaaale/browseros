// POST /api/voice/tts honours a voice or refuses — never speaks another
// (spec 066 US3 AS-4, FR-006, FR-007, SC-002; design ADR-6).
//
//   npm run test:unit -- tests/voice/tts-voice-route.test.ts
//
// The route accepted `voice` and `language` and handed them to a parameter
// nobody read (`src/lib/voice/tts/index.ts`, before 066):
//
//   export async function streamSpeech(text, cfg, _overrides = {}, cues) {
//     const engine = getVoiceEngine(cfg.ttsProvider);
//
// so a caller asking for a voice was answered in the global one, with no word
// said (G-3). Now the VOICE picks the engine (C-2); an engine that takes no
// voice, or is not there, is refused by class — 422, 503 — with the message
// naming the voice, and `voiceFailure: true` so the desktop can frame it.
//
// Two in-process stub engines: A takes a voice (declares `voiceParams`), B
// does not and is the global engine.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { POST as tts } from "../../src/app/api/voice/tts/route";
import { registerVoiceEngine, unregisterVoiceEngine } from "../../src/lib/voice/engine-registry";
import type { VoiceEnginePlugin } from "../../src/lib/bos-plugins/types";

const A = `tts-voice-a-${process.pid}`;
const B = `tts-voice-b-${process.pid}`;

type Call = { engine: string; text: string; voice?: unknown; played?: boolean };
let calls: Call[];
let env: ReturnType<typeof useTestDataDir>;

function engine(id: string, opts: { voiceParams?: boolean; sink?: boolean } = {}): VoiceEnginePlugin {
  return {
    id,
    displayName: `Engine ${id.split("-")[2]!.toUpperCase()}`,
    ...(opts.voiceParams ? { voiceParams: [{ name: "speed", type: "number" as const, min: 0.5, max: 2 }] } : {}),
    async speak(text, _config, _session, _cues, ...rest: unknown[]) {
      calls.push({ engine: id, text, ...(rest[0] !== undefined ? { voice: rest[0] } : {}) });
      return { durationMs: 10, audioUrl: "data:audio/wav;base64,AAAA" };
    },
    async interrupt() {},
    ...(opts.sink
      ? {
          isSinkActive: () => true,
          playAudio: async () => void calls.push({ engine: id, text: "(sink)", played: true }),
        }
      : {}),
  };
}

test.beforeEach(() => {
  env = useTestDataDir("tts-voice-route");
  calls = [];
  writeFileSync(join(env.dir, "voice-config.json"), JSON.stringify({ ttsProvider: B, voiceOutput: "audio" }));
  registerVoiceEngine(engine(A, { voiceParams: true }));
  registerVoiceEngine(engine(B));
});
test.afterEach(async () => {
  unregisterVoiceEngine(A);
  unregisterVoiceEngine(B);
  await env.cleanup();
});

async function post(body: Record<string, unknown>) {
  const res = await tts(new NextRequest("http://localhost/api/voice/tts", { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test("a voice for A is spoken by A, with its id and params — whatever the global engine is (C-2)", async () => {
  const res = await post({ text: "Hello.", voice: { engine: A, id: "v1", params: { speed: 1.2 } } });
  expect(res.status).toBe(200);
  expect(calls).toEqual([{ engine: A, text: "Hello.", voice: { id: "v1", params: { speed: 1.2 } } }]);
});

test("no voice: the global engine, handed no voice — exactly as before", async () => {
  const res = await post({ text: "Hello." });
  expect(res.status).toBe(200);
  expect(calls).toEqual([{ engine: B, text: "Hello." }]);
});

test("a voice for an engine that takes none is refused 422 — never spoken in its global voice", async () => {
  const res = await post({ text: "Hello.", voice: { engine: B, id: "v1" } });
  expect(res.status).toBe(422);
  expect(res.body.voiceFailure).toBe(true);
  expect(String(res.body.error)).toContain(`“v1” is a Engine B voice, and Engine B takes no per-conversation voice`);
  expect(calls).toEqual([]);
});

test("a voice whose engine is not installed is refused 503, naming the voice and the engine (C-3)", async () => {
  unregisterVoiceEngine(A);
  const res = await post({ text: "Hello.", voice: { engine: A, id: "mira", label: "Mira (cloned)", engineLabel: "Higgs Audio v3" } });
  expect(res.status).toBe(503);
  expect(res.body).toEqual({
    error: "this conversation's voice “Mira (cloned)” is a Higgs Audio v3 voice, and Higgs Audio v3 is not installed",
    voiceFailure: true,
  });
  expect(calls).toEqual([]);
});

test("a parameter out of range, or undeclared, is refused 400 naming it", async () => {
  const far = await post({ text: "Hello.", voice: { engine: A, id: "v1", params: { speed: 9 } } });
  expect(far.status).toBe(400);
  expect(String(far.body.error)).toMatch(/speed.*0\.5.*2/);
  const unknown = await post({ text: "Hello.", voice: { engine: A, id: "v1", params: { pitch: 1 } } });
  expect(unknown.status).toBe(400);
  expect(String(unknown.body.error)).toMatch(/"pitch"/);
  const malformed = await post({ text: "Hello.", voice: "v1" });
  expect(malformed.status).toBe(400);
  expect(String(malformed.body.error)).toMatch(/voice must be an object/);
  expect(calls).toEqual([]);
});

test("`language` is refused rather than accepted and dropped (G-3)", async () => {
  const res = await post({ text: "Hello.", language: "fr" });
  expect(res.status).toBe(400);
  expect(String(res.body.error)).toMatch(/language/);
  expect(calls).toEqual([]);
});

test("a voice with _bypassEngine naming another engine is refused 400", async () => {
  const res = await post({ text: "Hello.", voice: { engine: A, id: "v1" }, _bypassEngine: B });
  expect(res.status).toBe(400);
  expect(String(res.body.error)).toMatch(/_bypassEngine/);
  expect(calls).toEqual([]);
});

test("the audio sink check excludes the SPEAKING engine, not the global one", async () => {
  unregisterVoiceEngine(A);
  registerVoiceEngine(engine(A, { voiceParams: true, sink: true }));
  const res = await post({ text: "Hello.", voice: { engine: A, id: "v1" } });
  expect(res.status).toBe(200);
  // A delivers its own audio: it is not handed it again as a sink.
  expect(calls.filter((c) => c.played)).toEqual([]);
  expect(res.body.audioUrl).toBe("data:audio/wav;base64,AAAA");
});

// ── 067: a voice the engine no longer has is a VOICE failure (FR-008, C-4, US6) ──
// A cloned voice deleted on its engine's server came back as a plain 500
// ("TTS error"), because only core's own two classes set `voiceFailure` — so
// role-play's voice banner, whose very example is that case, never appeared.
// A plugin engine cannot import core's class (CommonJS): the contract is the
// error's NAME, "VoiceNotFoundError" — thrown here as a plain Error, exactly
// as a plugin throws it.

const X = `tts-voice-x-${process.pid}`;
let throwNext: unknown;

test.describe("067 VoiceNotFoundError", () => {
  test.beforeEach(() => {
    throwNext = undefined;
    registerVoiceEngine({
      id: X,
      displayName: "Engine X",
      voiceParams: [],
      async speak() {
        if (throwNext) throw throwNext;
        return { durationMs: 10, audioUrl: "data:audio/wav;base64,AAAA" };
      },
      async interrupt() {},
    });
  });
  test.afterEach(() => unregisterVoiceEngine(X));

  const notFound = () => Object.assign(new Error("Voice 'mira' not found. Available: adult-man-1"), { name: "VoiceNotFoundError", voiceId: "mira" });

  test("a conversation's voice its engine no longer has: 422, voiceFailure, naming the voice, the engine and the engine's own words", async () => {
    throwNext = notFound();
    const res = await post({ text: "Hello.", voice: { engine: X, id: "mira", label: "Mira" } });
    expect(res.status).toBe(422);
    expect(res.body.voiceFailure).toBe(true);
    expect(String(res.body.error)).toContain("“Mira”");
    expect(String(res.body.error)).toContain("Engine X no longer has it");
    expect(String(res.body.error)).toContain("Voice 'mira' not found");
  });

  test("Settings → Voice's own voice gone: 422 without voiceFailure — the fix is in Settings, not the conversation's voice", async () => {
    writeFileSync(join(env.dir, "voice-config.json"), JSON.stringify({ ttsProvider: X, voiceOutput: "audio" }));
    throwNext = notFound();
    const res = await post({ text: "Hello." });
    expect(res.status).toBe(422);
    expect(res.body.voiceFailure).toBeUndefined();
    expect(String(res.body.error)).toContain("Settings → Voice's voice is not on Engine X's server");
    expect(String(res.body.error)).toContain("Voice 'mira' not found");
  });

  test("any other error stays the plain 500 it was — a named one, and the server being down", async () => {
    throwNext = Object.assign(new Error("Higgs synthesis failed (HTTP 500)"), { name: "HiggsError" });
    let res = await post({ text: "Hello.", voice: { engine: X, id: "mira", label: "Mira" } });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "Higgs synthesis failed (HTTP 500)" });

    throwNext = new TypeError("fetch failed");
    res = await post({ text: "Hello.", voice: { engine: X, id: "mira", label: "Mira" } });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "fetch failed" });
  });
});

// 070 FR-018 (design D-10): a stored voice in a parameter's earlier form is
// spoken as the engine's mapping says, and the engine is handed TODAY's form —
// `streamSpeech` refused it before the engine saw it (G-7: "TTS error: the
// voice parameter "speed" must be one of …, not 1.15").
test("070: a voice whose speed is in its earlier form reaches the engine as today's step", async () => {
  const S = `tts-voice-s-${process.pid}`;
  registerVoiceEngine({
    ...engine(S),
    voiceParams: [{
      name: "speed", type: "choice", values: ["very slow", "slow", "normal", "fast", "very fast"],
      earlier: { type: "number", min: 0.25, max: 4, map: [{ below: 0.75, value: "very slow" }, { below: 0.95, value: "slow" }, { upTo: 1.1, value: "normal" }, { upTo: 1.3, value: "fast" }, { value: "very fast" }] },
    }],
  });
  try {
    const res = await post({ text: "Hello.", voice: { engine: S, id: "mira", params: { speed: 1.15 } } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(calls).toEqual([{ engine: S, text: "Hello.", voice: { id: "mira", params: { speed: "fast" } } }]);
  } finally {
    unregisterVoiceEngine(S);
  }
});
