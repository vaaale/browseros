"use client";

// Per-conversation client chat state, fed by run events + loaded history.
// This replaces CopilotKit's agent.messages as the UI's source of truth: the
// SERVER owns the transcript; this store is a projection of (persisted
// messages) + (live run events), rebuilt losslessly on reconnect/replay.

import { useRef, useSyncExternalStore } from "react";
import type { ChatMessage } from "../messages";
import type { SpeechCue } from "@/lib/cues/cues";
import type { RunEvent, RunFinishReason } from "../run-events";
import { EMPTY_INDEX, type AlternativesIndex } from "../alternatives";

export interface ToolCallView {
  callId: string;
  name: string;
  args: string;
  execution: "server" | "frontend";
  status: "running" | "done" | "cancelled";
  result?: string;
  progress: unknown[];
}

export interface ChatState {
  conversationId: string;
  historyLoaded: boolean;
  messages: ChatMessage[];
  /** The kept versions of the conversation's replies, as the server last
   *  answered them (064). Drawn with `viewOf(messages, alternatives)`. */
  alternatives: AlternativesIndex;
  /** Live stream buffers for the in-flight assistant turn. */
  streamMessageId?: string;
  streamText: string;
  streamReasoning: string;
  /** Speech cues (054) reported so far for the streaming message — offsets
   *  into `streamText`. Only the voice reads them; the chat never shows one. */
  streamCues: SpeechCue[];
  /** Live tool-call status for the current run, keyed by callId. */
  toolCalls: Record<string, ToolCallView>;
  runId?: string;
  running: boolean;
  finishReason?: RunFinishReason;
  runError?: string;
  /** The last thing this page failed to do for the conversation — load its
   *  history, follow or stop its run, deliver a tool result, save a rating.
   *  Shown by the chat until dismissed; without it each of those failures
   *  looked like success, or like an empty conversation. */
  clientError?: string;
  lastSeq: number;
  /** A hook set is preparing this run (067 FR-002) — set by `turn_preparing`,
   *  with its latest progress text; cleared when the model turn begins (its
   *  first step, delta) or the run ends. */
  preparing?: { set: string; text?: string };
  /** Edit-resubmit UI state: the last user message being edited, if any. */
  editingMessageId?: string;
}

function emptyState(conversationId: string): ChatState {
  return {
    conversationId,
    historyLoaded: false,
    messages: [],
    alternatives: EMPTY_INDEX,
    streamText: "",
    streamReasoning: "",
    streamCues: [],
    toolCalls: {},
    running: false,
    lastSeq: 0,
  };
}

const states = new Map<string, ChatState>();
const listeners = new Map<string, Set<() => void>>();

function notify(conversationId: string) {
  for (const l of listeners.get(conversationId) ?? []) l();
}

export function getChatState(conversationId: string): ChatState {
  let s = states.get(conversationId);
  if (!s) {
    s = emptyState(conversationId);
    states.set(conversationId, s);
  }
  return s;
}

function update(conversationId: string, patch: Partial<ChatState>) {
  states.set(conversationId, { ...getChatState(conversationId), ...patch });
  notify(conversationId);
}

export function subscribeChat(conversationId: string, cb: () => void): () => void {
  let set = listeners.get(conversationId);
  if (!set) {
    set = new Set();
    listeners.set(conversationId, set);
  }
  set.add(cb);
  return () => set!.delete(cb);
}

export function useChatState(conversationId: string): ChatState {
  return useSyncExternalStore(
    (cb) => subscribeChat(conversationId, cb),
    () => getChatState(conversationId),
    () => getChatState(conversationId),
  );
}

/**
 * Selector-based subscription: re-renders only when the SELECTED slice
 * actually changes, not on every store update. Plain `useChatState` hands
 * back the single mutable `ChatState` object, which gets a new identity on
 * every run event — including one `text_delta` per streamed token — so a
 * component that only reads e.g. `running` would otherwise re-render dozens
 * of times per second during a streaming reply. Caches the last selected
 * value per conversation (in a ref, so it survives across renders but not
 * across unmounts) and only recomputes/returns a new reference when the
 * underlying `ChatState` object has actually changed AND the selected value
 * differs from the cached one under `isEqual` (default `Object.is`).
 */
export function useChatSelector<T>(
  conversationId: string,
  selector: (s: ChatState) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const cacheRef = useRef<{ input: ChatState; value: T } | null>(null);

  const getSnapshot = () => {
    const s = getChatState(conversationId);
    const cached = cacheRef.current;
    if (cached && cached.input === s) return cached.value;
    const value = selector(s);
    const next = cached && isEqual(cached.value, value) ? cached.value : value;
    cacheRef.current = { input: s, value: next };
    return next;
  };

  return useSyncExternalStore(
    (cb) => subscribeChat(conversationId, cb),
    getSnapshot,
    getSnapshot,
  );
}

/** The transcript and its reply versions, as one server answer gave them —
 *  a history load, a Delete last turn, a switch (064). An answer with no index
 *  has no versions. */
export function setHistory(conversationId: string, messages: ChatMessage[], alternatives: AlternativesIndex = EMPTY_INDEX) {
  update(conversationId, { historyLoaded: true, messages, alternatives });
}

export function setEditing(conversationId: string, messageId: string | undefined) {
  update(conversationId, { editingMessageId: messageId });
}

/** Stamp thumbs feedback locally (the server PATCH persists it). */
export function stampFeedbackLocal(conversationId: string, messageId: string, rating: "up" | "down") {
  const s = getChatState(conversationId);
  update(conversationId, {
    messages: s.messages.map((m) => (m.id === messageId ? { ...m, feedback: { rating, at: Date.now() } } : m)),
  });
}

/** Put a message's feedback back to what it was (a rating that was not saved). */
export function restoreFeedbackLocal(conversationId: string, messageId: string, previous: ChatMessage["feedback"]) {
  const s = getChatState(conversationId);
  update(conversationId, {
    messages: s.messages.map((m) => {
      if (m.id !== messageId) return m;
      const restored = { ...m };
      if (previous) restored.feedback = previous;
      else delete restored.feedback;
      return restored;
    }),
  });
}

/** Record something this page failed to do for the conversation (see
 *  ChatState.clientError), with its cause in the console. */
export function reportChatError(conversationId: string, what: string, err: unknown): void {
  const cause = err instanceof Error ? err.message : String(err);
  console.error(`[chat] ${what}:`, err);
  update(conversationId, { clientError: `${what}: ${cause}` });
}

export function clearChatError(conversationId: string): void {
  update(conversationId, { clientError: undefined });
}

export function markRunStarting(conversationId: string, runId: string) {
  // Another attach to this same run (the active-run probe, a second window)
  // may already have applied its first events before the POST that started
  // it answered. Resetting then would throw those away — and attachToRun,
  // idempotent per run, would never replay them. The projection is already
  // this run's: leave it.
  const current = getChatState(conversationId);
  if (current.runId === runId && current.lastSeq > 0) {
    update(conversationId, { editingMessageId: undefined });
    return;
  }
  // Reset live projection for a fresh run; replayed events rebuild it.
  update(conversationId, {
    runId,
    running: true,
    finishReason: undefined,
    runError: undefined,
    streamMessageId: undefined,
    streamText: "",
    streamReasoning: "",
    streamCues: [],
    toolCalls: {},
    lastSeq: 0,
    preparing: undefined,
    editingMessageId: undefined,
  });
}

/** Apply one run event to the projection. Replay-safe: events at or below
 *  lastSeq are ignored, so attach(since=0) after a partial live tail is
 *  harmless. */
export function applyRunEvent(conversationId: string, e: RunEvent) {
  const s = getChatState(conversationId);
  if (e.seq <= s.lastSeq && e.runId === s.runId) return;
  const next: ChatState = { ...s, lastSeq: e.seq, runId: e.runId };

  switch (e.type) {
    case "run_started": {
      next.running = true;
      next.finishReason = undefined;
      next.runError = undefined;
      if (e.truncatedFromMessageId) {
        const idx = next.messages.findIndex((m) => m.id === e.truncatedFromMessageId);
        if (idx >= 0) next.messages = next.messages.slice(0, idx);
      }
      // 064: a run that rewound the transcript brings the versions as they
      // are after its cut — a regenerate's kept reply among them.
      if (e.alternatives) next.alternatives = e.alternatives;
      break;
    }
    case "turn_preparing": {
      // 067: a hook set prepares the run; the latest text wins.
      next.preparing = { set: e.set, ...(e.text !== undefined ? { text: e.text } : {}) };
      break;
    }
    case "text_delta": {
      next.preparing = undefined;
      if (next.streamMessageId !== e.messageId) {
        next.streamMessageId = e.messageId;
        next.streamText = "";
        next.streamReasoning = "";
        next.streamCues = [];
      }
      next.streamText = next.streamText + e.delta;
      break;
    }
    case "cue": {
      // Cues precede the text they stand in (agent-loop.ts), so a cue can be
      // the first event of a message.
      if (next.streamMessageId !== e.messageId) {
        next.streamMessageId = e.messageId;
        next.streamText = "";
        next.streamReasoning = "";
        next.streamCues = [];
      }
      next.streamCues = [...next.streamCues, { at: e.at, name: e.name, ...(e.value !== undefined ? { value: e.value } : {}) }];
      break;
    }
    case "reasoning_delta": {
      next.preparing = undefined;
      if (next.streamMessageId !== e.messageId) {
        next.streamMessageId = e.messageId;
        next.streamText = "";
        next.streamReasoning = "";
        next.streamCues = [];
      }
      next.streamReasoning = next.streamReasoning + e.delta;
      break;
    }
    case "tool_call": {
      next.toolCalls = {
        ...next.toolCalls,
        [e.callId]: { callId: e.callId, name: e.name, args: e.args, execution: e.execution, status: "running", progress: [] },
      };
      break;
    }
    case "tool_progress": {
      const tc = next.toolCalls[e.callId];
      if (tc) next.toolCalls = { ...next.toolCalls, [e.callId]: { ...tc, progress: [...tc.progress, e.event] } };
      break;
    }
    case "tool_result": {
      const tc = next.toolCalls[e.callId];
      if (tc) next.toolCalls = { ...next.toolCalls, [e.callId]: { ...tc, status: "done", result: e.result } };
      break;
    }
    case "tool_cancelled": {
      const tc = next.toolCalls[e.callId];
      if (tc) next.toolCalls = { ...next.toolCalls, [e.callId]: { ...tc, status: "cancelled" } };
      break;
    }
    case "injected_message": {
      // 049-chat-steering FR-008/FR-009. The server emits this the moment it
      // ACCEPTS a steering message — before the run's next step folds it into
      // the transcript — so every attached viewer (including a second window,
      // FR-014) renders it immediately. The `injected` marker rides on the
      // message itself, so the "Steering" tag comes from one place whether the
      // message arrived live here or was read back off disk on reload.
      //
      // Appended by the same id-guard the `message` case uses: the loop later
      // persists this exact message, and a replay from ?since=0 re-delivers
      // this event, so both must be idempotent.
      if (!next.messages.some((m) => m.id === e.message.id)) {
        next.messages = [...next.messages, e.message];
      }
      break;
    }
    case "message": {
      // Finalized + persisted server-side; append unless replay already did.
      if (!next.messages.some((m) => m.id === e.message.id)) {
        next.messages = [...next.messages, e.message];
      }
      if (e.message.id === next.streamMessageId) {
        next.streamMessageId = undefined;
        next.streamText = "";
        next.streamReasoning = "";
        next.streamCues = [];
      }
      break;
    }
    case "run_finished": {
      next.preparing = undefined;
      next.running = false;
      next.finishReason = e.reason;
      next.runError = e.error;
      // A cancelled mid-turn stream was discarded server-side — drop it here too.
      next.streamMessageId = undefined;
      next.streamText = "";
      next.streamReasoning = "";
      next.streamCues = [];
      for (const [id, tc] of Object.entries(next.toolCalls)) {
        if (tc.status === "running") next.toolCalls = { ...next.toolCalls, [id]: { ...tc, status: "cancelled" } };
      }
      break;
    }
    case "step_started":
      // The model turn begins: whatever was prepared, is.
      next.preparing = undefined;
      break;
    case "state_patch":
      break;
  }

  states.set(conversationId, next);
  notify(conversationId);
}
