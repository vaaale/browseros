// The Assistant's run is handed to the desktop's speaker in its
// conversation's voice (spec 066 FR-005, US5; design ADR-4/ADR-5).
//
//   npm run test:unit -- tests/assistant/run-client-voice.test.ts
//
// The runs route answers the voice the run was started in beside its claim;
// `sendMessage` used to pass the speaker `{ runId, claimId, caller, source }`
// and nothing of a voice, so the Assistant's chat would be spoken in the
// global voice whatever its conversation had.

import { test, expect } from "@playwright/test";
import { _setDesktopSpeechForTests } from "../../src/lib/voice/client/desktop-speech";
import type { SpeakRequest } from "../../src/lib/voice/client/speech-controller";

const GLOBALS = ["window", "localStorage", "sessionStorage", "requestAnimationFrame", "addEventListener", "removeEventListener"] as const;
const savedFetch = globalThis.fetch;
const savedGlobals = Object.fromEntries(GLOBALS.map((k) => [k, (globalThis as Record<string, unknown>)[k]]));
const voice = { engine: "higgs-tts", id: "mira", label: "Mira", engineLabel: "Higgs Audio v3" };
let requests: SpeakRequest[] = [];

test.beforeAll(() => {
  const fakeStorage = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  };
  Object.assign(globalThis, {
    window: globalThis,
    localStorage: fakeStorage(),
    sessionStorage: fakeStorage(),
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), "http://bos.test");
    if (url.pathname === "/api/voice") return new Response(JSON.stringify({ config: { voiceOutput: "audio", ttsProvider: "omnivoice" }, engines: [] }));
    if (url.pathname === "/api/assistant/runs" && init?.method === "POST") {
      return new Response(JSON.stringify({ runId: "run-v", steered: false, claimId: "claim-v", voice }), { status: 201 });
    }
    // The run's event stream: nothing, then end.
    return new Response("", { status: 200 });
  }) as typeof fetch;
  _setDesktopSpeechForTests({ speak: (r) => void requests.push(r), stopAll: () => undefined, stopCaller: () => undefined, onState: () => () => undefined });
});
test.afterAll(() => {
  _setDesktopSpeechForTests(undefined);
  globalThis.fetch = savedFetch;
  for (const key of GLOBALS) {
    if (savedGlobals[key] === undefined) delete (globalThis as Record<string, unknown>)[key];
    else (globalThis as Record<string, unknown>)[key] = savedGlobals[key];
  }
});

test("a claimed run is spoken in the voice the server answered", async () => {
  requests = [];
  const { loadVoiceConfig } = await import("../../src/lib/voice/client/config-store");
  await loadVoiceConfig();
  const { sendMessage } = await import("../../src/lib/assistant/client/run-client");
  expect(await sendMessage("c-voice", "assistant", "hello")).toEqual({ ok: true, steered: false });
  expect(requests.map((r) => [r.runId, r.claimId, r.voice])).toEqual([["run-v", "claim-v", voice]]);
});
