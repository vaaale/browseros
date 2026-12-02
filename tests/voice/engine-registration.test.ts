// A voice engine's voice capabilities are checked where it arrives
// (spec 066 FR-002a, FR-006; design ADR-2).
//
//   npm run test:unit -- tests/voice/engine-registration.test.ts
//
// `registerVoiceEngine` used to take anything (`engine-registry.ts`):
//
//   export function registerVoiceEngine(engine: VoiceEnginePlugin): void {
//     getRegistry().set(engine.id, engine);
//   }
//
// An engine declaring `voices()` but no `voiceParams` would list voices it
// does not honour: core passes a voice only to an engine that declares
// `voiceParams`, so every request for one of those voices would be refused.
// `deleteVoice` without `createVoice` is a delete of voices nobody can make,
// and a malformed parameter declaration would make every voice check wrong.
// Each is refused by name, once, at registration — the 057 pattern.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { engineCapabilities, getVoiceEngine, registerVoiceEngine, unregisterVoiceEngine } from "../../src/lib/voice/engine-registry";
import type { VoiceEnginePlugin } from "../../src/lib/bos-plugins/types";

const ID = `reg-engine-${process.pid}`;
const base = (): VoiceEnginePlugin => ({ id: ID, displayName: "Reg", speak: async () => ({ durationMs: 0 }), interrupt: async () => {} });

test.afterEach(() => unregisterVoiceEngine(ID));

test("an engine with no voice support registers as before", () => {
  registerVoiceEngine(base());
  expect(getVoiceEngine(ID)).toBeDefined();
});

test("an engine declaring voiceParams, voices, createVoice and deleteVoice registers", () => {
  registerVoiceEngine({
    ...base(),
    voiceParams: [{ name: "speed", type: "number", min: 0.5, max: 2 }],
    voices: async () => [],
    createVoice: async () => ({ id: "x", label: "X" }),
    deleteVoice: async () => {},
  });
  expect(getVoiceEngine(ID)?.voiceParams).toHaveLength(1);
});

for (const member of ["voices", "createVoice", "deleteVoice"] as const) {
  test(`${member} without voiceParams is refused, naming the engine and the member`, () => {
    const engine = { ...base(), [member]: async () => undefined } as unknown as VoiceEnginePlugin;
    expect(() => registerVoiceEngine(engine)).toThrow(new RegExp(`${ID}.*${member}.*voiceParams`));
    expect(getVoiceEngine(ID)).toBeUndefined();
  });
}

test("deleteVoice without createVoice is refused by name", () => {
  expect(() => registerVoiceEngine({ ...base(), voiceParams: [], deleteVoice: async () => {} })).toThrow(new RegExp(`${ID}.*deleteVoice.*createVoice`));
  expect(getVoiceEngine(ID)).toBeUndefined();
});

test("a malformed parameter declaration is refused, naming it", () => {
  const engine = { ...base(), voiceParams: [{ name: "speed", type: "number", min: 3, max: 1 }] } as unknown as VoiceEnginePlugin;
  expect(() => registerVoiceEngine(engine)).toThrow(new RegExp(`${ID}.*speed`));
  expect(() => registerVoiceEngine({ ...base(), voiceParams: "speed" } as unknown as VoiceEnginePlugin)).toThrow(new RegExp(`${ID}.*voiceParams.*list`));
  expect(() =>
    registerVoiceEngine({ ...base(), voiceParams: [{ name: "a", type: "boolean" }, { name: "a", type: "boolean" }] }),
  ).toThrow(new RegExp(`${ID}.*"a".*twice`));
  expect(getVoiceEngine(ID)).toBeUndefined();
});

// 070 (design D-2, D-3): `stream` and `capabilities` are members core CALLS —
// one that is not a function would throw "is not a function" in the middle of
// a reply, far from the engine that declared it.
test("070: a stream or capabilities member that is not a function is refused by name", () => {
  expect(() => registerVoiceEngine({ ...base(), stream: true } as unknown as VoiceEnginePlugin)).toThrow(new RegExp(`${ID}.*stream.*function`));
  expect(() => registerVoiceEngine({ ...base(), capabilities: { stream: false } } as unknown as VoiceEnginePlugin)).toThrow(new RegExp(`${ID}.*capabilities.*function`));
  expect(getVoiceEngine(ID)).toBeUndefined();
  registerVoiceEngine({ ...base(), stream: async () => ({ format: { sampleRate: 24000, channels: 1, encoding: "pcm16" }, audio: (async function* () {})() }), capabilities: () => ({}) });
  expect(getVoiceEngine(ID)).toBeDefined();
});

test("070: an earlier form that cannot work is refused at registration, naming the parameter", () => {
  const engine = {
    ...base(),
    voiceParams: [{ name: "speed", type: "choice", values: ["slow", "fast"], earlier: { type: "number", min: 0, max: 4, map: [{ below: 1, value: "slow" }] } }],
  } as unknown as VoiceEnginePlugin;
  expect(() => registerVoiceEngine(engine)).toThrow(new RegExp(`${ID}.*speed.*earlier`));
});

// 070 FR-017 (design D-2): what an engine can do is asked, per use, of its
// current configuration — a switch of the item's settings must show without
// re-registering (G-6: `canDelete: !!engine.deleteVoice` was fixed at
// registration).
test("070: engineCapabilities follows the engine's answer for its configuration, and never adds a member it lacks", async () => {
  let api = "old";
  const engine: VoiceEnginePlugin = {
    ...base(),
    voiceParams: [],
    createVoice: async () => ({ id: "x", label: "X" }),
    deleteVoice: async () => {},
    stream: async () => ({ format: { sampleRate: 24000, channels: 1, encoding: "pcm16" }, audio: (async function* () {})() }),
    capabilities: async () => (api === "new" ? {} : { stream: false, deleteVoice: false }),
  };
  expect(await engineCapabilities(engine, {})).toEqual({ stream: false, deleteVoice: false });
  api = "new";
  expect(await engineCapabilities(engine, {})).toEqual({ stream: true, deleteVoice: true });
  // Without the members, a capabilities "true" changes nothing.
  expect(await engineCapabilities({ ...base(), capabilities: () => ({ stream: true, deleteVoice: true }) }, {})).toEqual({ stream: false, deleteVoice: false });
  // Without capabilities, what is declared works.
  expect(await engineCapabilities({ ...engine, capabilities: undefined }, {})).toEqual({ stream: true, deleteVoice: true });
});
