// The checks on a voice (spec 066 FR-001, FR-002a; design ADR-1).
//
//   npm run test:unit -- tests/voice/voice-check.test.ts
//
// One framework-free policy, read by the setter, the TTS route, registration
// and the popover's sliders. Every refusal NAMES what it refuses: "invalid
// voice" would send the user hunting for which field, and a parameter the
// engine never declared must not be accepted and dropped — that is G-3, the
// `_overrides` the TTS route took and never read.

import { test, expect } from "@playwright/test";
import { checkVoiceParams, checkVoiceParamSpec, checkVoiceShape, currentParams, voiceUnavailableMessage } from "../../src/lib/voice/voice-check";
import type { VoiceParamSpec } from "../../src/lib/voice/types";

const SPECS: VoiceParamSpec[] = [
  { name: "speed", type: "number", min: 0.25, max: 4 },
  { name: "seed", type: "integer", min: 0, max: 100 },
  { name: "whisper", type: "boolean" },
  { name: "style", type: "choice", values: ["calm", "bright"] },
];

test("a voice needs an engine and an id, each named when missing", () => {
  expect(checkVoiceShape({ engine: "a", id: "v1" })).toBeNull();
  expect(checkVoiceShape({ engine: "a", id: "v1", params: { speed: 1 } })).toBeNull();
  expect(checkVoiceShape(null)).toMatch(/voice must be an object/);
  expect(checkVoiceShape({ id: "v1" })).toMatch(/voice\.engine/);
  expect(checkVoiceShape({ engine: "", id: "v1" })).toMatch(/voice\.engine/);
  expect(checkVoiceShape({ engine: "a" })).toMatch(/voice\.id/);
  expect(checkVoiceShape({ engine: "a", id: 7 })).toMatch(/voice\.id/);
  expect(checkVoiceShape({ engine: "a", id: "v", params: [1] })).toMatch(/voice\.params/);
  expect(checkVoiceShape({ engine: "a", id: "v", params: { speed: { x: 1 } } })).toMatch(/voice\.params\.speed/);
  expect(checkVoiceShape({ engine: "a", id: "v", extra: 1 })).toMatch(/voice\.extra/);
});

test("a parameter the engine did not declare is refused by name", () => {
  expect(checkVoiceParams({ engine: "a", params: { pitch: 2 } }, SPECS)).toMatch(/"pitch".*\ba\b.*speed, seed, whisper, style/);
  expect(checkVoiceParams({ engine: "b", params: { speed: 1 } }, [])).toMatch(/"speed".*declares no voice parameters/);
});

test("a number outside its range, a non-integer integer, a wrong type and a value outside a choice are each refused by name", () => {
  expect(checkVoiceParams({ engine: "a", params: { speed: 1.1, seed: 3, whisper: true, style: "calm" } }, SPECS)).toBeNull();
  expect(checkVoiceParams({ engine: "a" }, SPECS)).toBeNull();
  expect(checkVoiceParams({ engine: "a", params: { speed: 5 } }, SPECS)).toMatch(/speed.*0\.25.*4/);
  expect(checkVoiceParams({ engine: "a", params: { speed: "fast" } }, SPECS)).toMatch(/speed.*number/);
  expect(checkVoiceParams({ engine: "a", params: { seed: 1.5 } }, SPECS)).toMatch(/seed.*integer/);
  expect(checkVoiceParams({ engine: "a", params: { seed: 101 } }, SPECS)).toMatch(/seed.*0.*100/);
  expect(checkVoiceParams({ engine: "a", params: { whisper: "yes" } }, SPECS)).toMatch(/whisper.*true or false/);
  expect(checkVoiceParams({ engine: "a", params: { style: "loud" } }, SPECS)).toMatch(/style.*calm, bright/);
});

test("a malformed parameter declaration is refused by name", () => {
  expect(checkVoiceParamSpec({ name: "speed", type: "number", min: 0, max: 2 })).toBeNull();
  expect(checkVoiceParamSpec({ type: "number", min: 0, max: 2 })).toMatch(/name/);
  expect(checkVoiceParamSpec({ name: "speed", type: "slider" })).toMatch(/speed.*type/);
  expect(checkVoiceParamSpec({ name: "speed", type: "number", min: 2, max: 1 })).toMatch(/speed.*min.*max/);
  expect(checkVoiceParamSpec({ name: "speed", type: "integer", min: 0.5, max: 3 })).toMatch(/speed.*integer/);
  expect(checkVoiceParamSpec({ name: "style", type: "choice", values: [] })).toMatch(/style.*values/);
});

test("the unavailable message uses the label snapshots, else the ids", () => {
  expect(voiceUnavailableMessage({ engine: "higgs-tts", id: "mira", label: "Mira (cloned)", engineLabel: "Higgs Audio v3" }, "is not installed"))
    .toBe("this conversation's voice “Mira (cloned)” is a Higgs Audio v3 voice, and Higgs Audio v3 is not installed");
  expect(voiceUnavailableMessage({ engine: "higgs-tts", id: "mira" }, "is not installed"))
    .toBe("this conversation's voice “mira” is a higgs-tts voice, and higgs-tts is not installed");
});

// 070 FR-018 (design D-10): a parameter may declare an EARLIER form — data,
// so the server, core's picker and an app's picker read one declaration.
// higgs-tts's `speed` was a number (0.25 – 4) and is now five steps; every
// conversation file and Role Play card stores `speed: 1.15`. Without the
// earlier form, `valueRefusal` answers 'must be one of very slow, … not 1.15'
// and every such chat stops speaking (070 G-7).
const STEPS: VoiceParamSpec = {
  name: "speed",
  type: "choice",
  values: ["very slow", "slow", "normal", "fast", "very fast"],
  earlier: {
    type: "number",
    min: 0.25,
    max: 4,
    map: [{ below: 0.75, value: "very slow" }, { below: 0.95, value: "slow" }, { upTo: 1.1, value: "normal" }, { upTo: 1.3, value: "fast" }, { value: "very fast" }],
  },
};

test("070: a value in a parameter's earlier form is accepted; one in neither form is refused naming both", () => {
  expect(checkVoiceParams({ engine: "h", params: { speed: 1.15 } }, [STEPS])).toBeNull();
  expect(checkVoiceParams({ engine: "h", params: { speed: "fast" } }, [STEPS])).toBeNull();
  expect(checkVoiceParams({ engine: "h", params: { speed: 7 } }, [STEPS])).toMatch(/speed.*very slow, slow, normal, fast, very fast.*0\.25.*4.*7/);
  expect(checkVoiceParams({ engine: "h", params: { speed: "brisk" } }, [STEPS])).toMatch(/speed.*very slow.*"brisk"/);
  // No earlier form declared: a number is refused as before.
  expect(checkVoiceParams({ engine: "a", params: { style: 1 } }, SPECS)).toMatch(/style.*calm, bright/);
});

test("070: currentParams maps each earlier-form value by the declared bounds — the user's table exactly (higgs SC-003)", () => {
  const step = (speed: number) => currentParams({ speed }, [STEPS]).speed;
  expect([0.7, 0.75, 0.9, 0.95, 1.1, 1.2, 1.3, 1.35].map(step)).toEqual(["very slow", "slow", "slow", "normal", "normal", "fast", "fast", "very fast"]);
  expect(currentParams({ speed: "slow", other: 3 }, [STEPS])).toEqual({ speed: "slow", other: 3 });
  // A value in neither form is left for the check to refuse, not guessed.
  expect(currentParams({ speed: 9 }, [STEPS])).toEqual({ speed: 9 });
});

test("070: a malformed earlier form is refused by name", () => {
  expect(checkVoiceParamSpec(STEPS)).toBeNull();
  const bad = (earlier: unknown) => checkVoiceParamSpec({ ...STEPS, earlier });
  expect(bad({ type: "string" })).toMatch(/speed.*earlier.*number/);
  expect(bad({ ...STEPS.earlier, min: 4, max: 1 })).toMatch(/speed.*earlier.*min.*max/);
  expect(bad({ ...STEPS.earlier, map: [] })).toMatch(/speed.*earlier.*map/);
  expect(bad({ ...STEPS.earlier, map: [{ below: 1, value: "slow" }] })).toMatch(/speed.*earlier.*last.*no bound/);
  expect(bad({ ...STEPS.earlier, map: [{ below: 1, value: "warp" }, { value: "slow" }] })).toMatch(/speed.*earlier.*"warp".*not one of/);
  expect(bad({ ...STEPS.earlier, map: [{ below: 1, value: "slow" }, { below: 0.5, value: "fast" }, { value: "normal" }] })).toMatch(/speed.*earlier.*rise/);
  expect(bad({ ...STEPS.earlier, map: [{ below: 1, upTo: 2, value: "slow" }, { value: "normal" }] })).toMatch(/speed.*earlier.*one bound/);
  expect(checkVoiceParamSpec({ name: "n", type: "number", min: 0, max: 1, earlier: STEPS.earlier })).toMatch(/"n".*earlier.*choice/);
});
