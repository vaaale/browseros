// Settings → Voice previews an expressive engine expressively (PRD FR-003).
//
//   npm run test:unit -- tests/voice/preview-sample.test.ts
//
// "Preview voice" sent one fixed sentence with no cues, so an engine whose
// point is emotion, sound effects and pauses could only be previewed flat. The
// sample now carries what the ACTIVE engine understands — and nothing it
// does not: an engine with no vocabulary is previewed exactly as before.
//
// 070 FR-015 (design D-13): the sample is no longer posted to the TTS route as
// one segment and played by Settings' own `new Audio` — it is SAID to the one
// desktop speaker, as an app's preview is, and segmented like any reply. So it
// is a message: clean text plus cues at their positions (a delivery cue at 0).

import { test, expect } from "@playwright/test";
import { previewSample, PREVIEW_TEXT } from "../../src/lib/voice/preview";

test("an expressive engine's sample carries an emotion, a sound and a pause it knows", () => {
  const sample = previewSample([
    { name: "anger", kind: "delivery", group: "emotion" },
    { name: "amusement", kind: "delivery", group: "emotion" },
    { name: "laughter", kind: "positional" },
    { name: "long_pause", kind: "positional" },
  ]);
  expect(sample.text).toBe(PREVIEW_TEXT);
  expect(sample.cues).toEqual([
    { at: 0, name: "amusement" },
    { at: PREVIEW_TEXT.indexOf("I am"), name: "laughter" },
    { at: PREVIEW_TEXT.indexOf("How can"), name: "long_pause" },
  ]);
});

test("only what the engine knows is used; no vocabulary means no cues", () => {
  expect(previewSample([{ name: "laughter", kind: "positional" }]).cues).toEqual([{ at: PREVIEW_TEXT.indexOf("I am"), name: "laughter" }]);
  expect(previewSample([])).toEqual({ text: PREVIEW_TEXT, cues: [] });
});
