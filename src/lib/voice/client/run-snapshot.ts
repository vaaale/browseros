// A run's events, reduced to what it has said so far (spec 061 design §3.2) —
// the speech source for a run the desktop follows through an app's broker.
// Framework-free.

import type { RunEvent } from "@/lib/assistant/run-events";
import type { RunSnapshot, SpokenMessage } from "./speech-controller";

export function runSnapshotReducer(): { apply(event: RunEvent): RunSnapshot; snapshot(): RunSnapshot } {
  const messages = new Map<string, SpokenMessage>();
  let ended = false;
  const message = (id: string): SpokenMessage => {
    let m = messages.get(id);
    if (!m) {
      m = { id, text: "", cues: [], final: false };
      messages.set(id, m);
    }
    return m;
  };
  const snapshot = (): RunSnapshot => ({ messages: [...messages.values()].map((m) => ({ ...m, cues: [...m.cues] })), ended });
  return {
    snapshot,
    apply(e) {
      if (e.type === "text_delta") {
        const m = message(e.messageId);
        if (!m.final) m.text += e.delta;
      } else if (e.type === "cue") {
        const m = message(e.messageId);
        if (!m.final) m.cues.push({ at: e.at, name: e.name, ...(e.value !== undefined ? { value: e.value } : {}) });
      } else if (e.type === "message" && e.message.role === "assistant") {
        // The finalized message is the truth: it replaces what the deltas built.
        Object.assign(message(e.message.id), { text: e.message.content ?? "", cues: e.message.cues ?? [], final: true });
      } else if (e.type === "run_finished") {
        ended = true;
      }
      return snapshot();
    },
  };
}
