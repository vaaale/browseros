// An app's picker reads a stored voice in TODAY's form with core's own
// function (spec 070 FR-018, Q-5; design D-10).
//
//   npm run test:unit -- tests/apps/sdk-voice-current-params.test.ts
//
// Role Play keeps a character's voice in its card (`extensions["bos/voice"]`),
// written before higgs-tts 0.3.0 as `speed: 1.15`. Its picker drew a `choice`
// select from that and found no matching value ("the engine's default"), and
// its summary said "speed 1.15". The earlier form is DATA on the parameter
// (`listVoices` answers it), and the mapping is ONE policy (`voice-check.ts`):
// the app calls it through the SDK rather than keeping a copy. Pure — no
// broker call, so no capability.

import { test, expect } from "@playwright/test";
import { appFrame, sdkSource } from "./_sdk-frame";

type Bos = { voice: { currentParams: (params: Record<string, unknown>, specs: unknown[]) => Record<string, unknown> } };

const SPEED = {
  name: "speed", type: "choice", values: ["very slow", "slow", "normal", "fast", "very fast"],
  earlier: { type: "number", min: 0.25, max: 4, map: [{ below: 0.75, value: "very slow" }, { below: 0.95, value: "slow" }, { upTo: 1.1, value: "normal" }, { upTo: 1.3, value: "fast" }, { value: "very fast" }] },
};

test("__bos.voice.currentParams maps an earlier-form value to today's, and leaves the rest — without a broker call", async () => {
  const { bos, posted } = appFrame<Bos>(await sdkSource());
  expect(bos.voice.currentParams({ speed: 1.15, seed: 3 }, [SPEED])).toEqual({ speed: "fast", seed: 3 });
  expect(bos.voice.currentParams({ speed: "slow" }, [SPEED])).toEqual({ speed: "slow" });
  expect(bos.voice.currentParams({ speed: 9 }, [SPEED]), "a value in neither form is left for core to refuse").toEqual({ speed: 9 });
  expect(posted).toEqual([]);
});
