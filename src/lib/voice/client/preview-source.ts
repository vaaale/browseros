// What a preview "run" says (066 FR-015, 070 FR-015, design D-13) and what a
// reply spoken again says (061 FR-018): one finished message, already over —
// a snapshot source, as the desktop speaker reads any run's (it never learns
// this is no run). The one shape of a run that is already over, for an app's
// previews and replays (the voice broker) and Settings → Voice's previews.
// Framework-free.

import type { SpeechCue } from "@/lib/cues/cues";
import type { RunSpeechSource } from "./speech-controller";

/** One finished message under its OWN id — so the speaker's state names it
 *  (`messageId`, `failedMessageId`) as the message it is. */
export function messageSource(message: { id: string; text: string; cues: SpeechCue[] }): RunSpeechSource {
  return {
    subscribe(cb) {
      cb({ messages: [{ id: message.id, text: message.text, cues: message.cues, final: true }], ended: true });
      return () => undefined;
    },
  };
}

export function sampleSource(runId: string, sample: { text: string; cues: SpeechCue[] }): RunSpeechSource {
  return messageSource({ id: `${runId}:sample`, ...sample });
}
