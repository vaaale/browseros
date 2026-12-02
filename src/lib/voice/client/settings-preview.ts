// Settings → Voice's "Preview voice" (070 FR-015, Q-4; design D-13): a speak
// request on the ONE desktop speaker, waiting its turn behind whatever is
// speaking — never a player of its own. Spoken whatever the voice output
// switch says, as an app's preview is (Q-10): it is the user asking to hear a
// voice. Framework-free.

import type { CueSpec } from "@/lib/cues/cues";
import { previewSample } from "../preview";
import type { DesktopSpeech } from "./desktop-speech";
import { sampleSource } from "./preview-source";
import type { SpeechState } from "./speech-controller";

export type PreviewPhase = { phase: "waiting" | "playing" | "done" } | { phase: "failed"; error: string };

/** Speak Settings → Voice's sample in the global voice; answers its run id. */
export function speakSettingsPreview(speech: Pick<DesktopSpeech, "speak">, vocabulary: readonly CueSpec[]): string {
  const runId = `preview:${crypto.randomUUID()}`;
  // Its whole sample, whatever the "speak" mode: a preview is not a conversation.
  speech.speak({ runId, claimId: null, caller: "bos", source: sampleSource(runId, previewSample(vocabulary)), voice: null, speak: "all" });
  return runId;
}

/** Where the preview `runId` is, given the speaker's `bos` state and the
 *  phase it was in: waiting behind other speech, playing, done, or failed
 *  with the engine's words. */
export function previewPhase(runId: string, state: SpeechState, before: PreviewPhase): PreviewPhase {
  if (state.failedRunId === runId && state.error) return { phase: "failed", error: state.error };
  if (state.speaking && state.runId === runId) return { phase: "playing" };
  if (before.phase === "playing") return { phase: "done" };
  return before;
}
