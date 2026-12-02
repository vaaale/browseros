// The sample Settings → Voice speaks for "Preview voice". Framework-free.
//
// An expressive engine is previewed expressively: one pleasant emotion, a
// sound after the greeting and a pause before the question — each only if
// the active engine understands it, so an engine with no vocabulary is
// previewed exactly as before (plain text, no cues).

import type { CueSpec, SpeechCue } from "@/lib/cues/cues";

export const PREVIEW_TEXT = "Hello! I am your BOS voice assistant. How can I help you today?";

// First match wins — friendly first, so the sample never opens in anger.
const DELIVERY = ["amusement", "contentment", "enthusiasm"];
const SOUND = ["laughter"];
const PAUSE = ["long_pause", "pause"];

/** The sample as a message — clean text and its cues where they stand (a
 *  delivery cue at 0) — so the one desktop speaker segments it as it does any
 *  reply (070 FR-015). */
export function previewSample(vocabulary: readonly CueSpec[]): { text: string; cues: SpeechCue[] } {
  const known = new Map(vocabulary.map((c) => [c.name, c]));
  const pick = (names: string[], kind: CueSpec["kind"]) => names.find((n) => known.get(n)?.kind === kind);
  const delivery = pick(DELIVERY, "delivery");
  const sound = pick(SOUND, "positional");
  const pause = pick(PAUSE, "positional");
  return {
    text: PREVIEW_TEXT,
    cues: [
      ...(delivery ? [{ at: 0, name: delivery }] : []),
      ...(sound ? [{ at: PREVIEW_TEXT.indexOf("I am"), name: sound }] : []),
      ...(pause ? [{ at: PREVIEW_TEXT.indexOf("How can"), name: pause }] : []),
    ],
  };
}
