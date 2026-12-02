// A reply not spoken because of its conversation's VOICE says so, and says
// what to do (spec 066 C-3, FR-004b; mockup screen 2).
//
//   npm run test:unit -- tests/voice/speech-error.test.ts
//
// useVoice printed every speech failure as `TTS error: <message>`
// (useVoice.ts): an engine that is not installed would read as a glitch of
// the speech engine, not as "this chat's voice is gone — pick another".

import { test, expect } from "@playwright/test";
import { speechErrorText } from "../../src/lib/voice/client/speech-error";

test("a voice failure reads 'Not spoken: …' and points at Voice options", () => {
  expect(speechErrorText({ error: "this conversation's voice “Mira (cloned)” is a Higgs Audio v3 voice, and Higgs Audio v3 is not installed", voiceFailure: true }))
    .toBe("Not spoken: this conversation's voice “Mira (cloned)” is a Higgs Audio v3 voice, and Higgs Audio v3 is not installed. Pick another voice in Voice options.");
});

test("any other failure is still the engine's error", () => {
  expect(speechErrorText({ error: "Omnivoice TTS error 500: CUDA out of memory" })).toBe("TTS error: Omnivoice TTS error 500: CUDA out of memory");
});
