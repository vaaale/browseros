// What the mic button's bubble says when speech failed (061's speech-failure
// path; 066 mockup screen 2). Framework-free, so it is tested without a
// browser.

import type { SpeechState } from "./speech-controller";

/** The bubble text for a failed speech state. A failure of the conversation's
 *  VOICE — its engine is gone, or takes no voice (C-3) — is not a glitch of
 *  the engine, so it says what happened and where to fix it. */
export function speechErrorText(state: Pick<SpeechState, "error" | "voiceFailure">): string {
  if (state.voiceFailure) return `Not spoken: ${state.error}. Pick another voice in Voice options.`;
  return `TTS error: ${state.error}`;
}
