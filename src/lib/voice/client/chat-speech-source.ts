import { getChatState, subscribeChat } from "@/lib/assistant/client/chat-store";
import type { RunSnapshot, RunSpeechSource, SpokenMessage } from "./speech-controller";

/** The assistant message ids in a conversation's store now — taken BEFORE a
 *  run is started, so a reply that lands before the source exists is still
 *  known to be the run's, not history. */
export function chatMessageIds(conversationId: string): Set<string> {
  return new Set(getChatState(conversationId).messages.map((m) => m.id));
}

/** A BOS chat run's speech, read from the page's chat store (061 design §3.2).
 *
 *  The store and `attachToRun` are page-level, not window-level, so closing
 *  the Assistant's window does not end the feed (FR-003). The run's messages
 *  are the assistant messages absent from `before`, plus the one streaming. */
export function chatStoreSource(conversationId: string, runId: string, before: Set<string> = chatMessageIds(conversationId)): RunSpeechSource {
  return {
    subscribe(cb) {
      let seen = false;
      // Once the run has ENDED its messages are fixed: nothing the store
      // takes in afterwards is the run's. A switch between a reply's versions
      // (064) lands only after the run — it is refused while one is active —
      // and brings in messages that were never in the store, which the "absent
      // from `before`" rule would otherwise count as this run's, and speak.
      let final: RunSnapshot | undefined;
      const snapshot = (): RunSnapshot => {
        if (final) return final;
        const s = getChatState(conversationId);
        if (s.runId === runId) seen = true;
        const messages: SpokenMessage[] = s.messages
          .filter((m) => m.role === "assistant" && !before.has(m.id))
          .map((m) => ({ id: m.id, text: m.content ?? "", cues: m.cues ?? [], final: true }));
        const streaming = s.runId === runId && s.streamMessageId && !messages.some((m) => m.id === s.streamMessageId);
        if (streaming) messages.push({ id: s.streamMessageId!, text: s.streamText, cues: s.streamCues, final: false });
        // Ended only once THIS run has been seen: a request made before the
        // store has heard of the run is not a run that is over.
        const ended = seen && (s.runId !== runId || !s.running);
        const snap = { messages, ended };
        if (ended) final = snap;
        return snap;
      };
      cb(snapshot());
      return subscribeChat(conversationId, () => cb(snapshot()));
    },
  };
}
