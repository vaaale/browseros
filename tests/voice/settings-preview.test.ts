// Settings → Voice's Preview is spoken by the ONE desktop speaker (spec 070
// FR-015, US3 AS-2, Q-4; design D-13).
//
//   npm run test:unit -- tests/voice/settings-preview.test.ts
//
// It had a player of its own (`VoiceTab.tsx`, before 070):
//
//   const audio = new Audio(result.audioUrl);
//   previewAudioRef.current = audio;
//
// which bypassed the desktop's one speaker (061 FR-001): a preview pressed
// during a reply played OVER it. Now it is a speak request like an app's
// preview: no claim, its own preview run id, the global voice — and it waits
// its turn (Q-4, answered: it waits behind speech already playing).

import { test, expect } from "@playwright/test";
import { previewPhase, speakSettingsPreview } from "../../src/lib/voice/client/settings-preview";
import { PREVIEW_TEXT } from "../../src/lib/voice/preview";
import type { RunSnapshot, SpeakRequest } from "../../src/lib/voice/client/speech-controller";

test("the preview is a speak request on the desktop speaker: no claim, a preview run, the global voice, Settings' sample with its cues", () => {
  const spoken: SpeakRequest[] = [];
  const runId = speakSettingsPreview({ speak: (r) => void spoken.push(r as SpeakRequest) }, [{ name: "amusement", kind: "delivery" }]);
  expect(runId).toMatch(/^preview:/);
  expect(spoken).toHaveLength(1);
  expect(spoken[0]).toMatchObject({ runId, claimId: null, caller: "bos", voice: null });
  let snapshot: RunSnapshot | null = null;
  spoken[0]!.source.subscribe((s) => void (snapshot = s));
  expect(snapshot).toEqual({ messages: [{ id: `${runId}:sample`, text: PREVIEW_TEXT, cues: [{ at: 0, name: "amusement" }], final: true }], ended: true });
});

test("the button follows the speaker: waiting behind other speech, playing when it is ours, done after, failed with the engine's words", () => {
  const run = "preview:1";
  let p = previewPhase(run, { speaking: true, runId: "r-reply", messageId: "m" }, { phase: "waiting" });
  expect(p).toEqual({ phase: "waiting" });
  p = previewPhase(run, { speaking: true, runId: run, messageId: `${run}:sample` }, p);
  expect(p).toEqual({ phase: "playing" });
  p = previewPhase(run, { speaking: false }, p);
  expect(p).toEqual({ phase: "done" });
  expect(previewPhase(run, { speaking: false, error: "Higgs is down", failedRunId: run }, { phase: "waiting" })).toEqual({ phase: "failed", error: "Higgs is down" });
  // Another run's failure is not the preview's.
  expect(previewPhase(run, { speaking: false, error: "x", failedRunId: "r-reply" }, { phase: "waiting" })).toEqual({ phase: "waiting" });
});
