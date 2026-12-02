// Context injections — text a hook set puts into the MODEL's view of a turn,
// at a chosen depth, without it ever entering the transcript (060 FR-010,
// FR-011; design §3.5).
//
// Framework-free and pure, so the placement rules below are testable without a
// run. The two halves live at different steps of the turn (pipeline.ts):
// injections are COMPUTED at step 3, before compaction, so their size can be
// reserved out of its budget; they are INSERTED at step 5, after compaction,
// so compaction cannot drop them. One step for both would make either the
// budget wrong or the injection compactable (ADR-4).

import type { ChatMessage } from "../messages";

/** One piece of context, as a hook returns it. */
export interface ContextInjection {
  content: string;
  /** How far from the END of the transcript, counting backwards: 0 is after
   *  the last message, 1 is before it. Default 0. Out of range clamps to the
   *  start — compaction legitimately shortens what the depth was measured
   *  against, and refusing would make an injection fail for a reason the hook
   *  cannot see (Clarify). */
  depth?: number;
  /** Default `"user"`. `"system"` has no `ChatMessage` role of its own and is
   *  rendered as a delimited block inside a user turn — see `renderInjection`. */
  role?: "user" | "assistant" | "system";
  /** For the turn record and the logs, and for the delimiter of a `"system"`
   *  block. Never otherwise shown to the model. */
  label?: string;
}

/** An injection as a message. A `"system"` injection becomes a delimited block
 *  in a USER turn: BOS's `ChatMessage` has no system role (`messages.ts`), and
 *  inventing one would change a type every reader of the transcript shares —
 *  the UI, the compactor, the three provider converters — for text that is
 *  never stored (design §3.5). */
export function renderInjection(injection: ContextInjection, index: number): ChatMessage {
  const role = injection.role ?? "user";
  const id = `injection-${index}`;
  if (role !== "system") return { id, role, content: injection.content };
  const open = injection.label ? `[system: ${injection.label}]` : "[system]";
  return { id, role: "user", content: `${open}\n${injection.content}\n[/system]` };
}

/** Where an assistant message's tool results end, given the index of the
 *  assistant message that made the calls. */
function endOfToolRun(messages: ChatMessage[], assistantAt: number): number {
  let i = assistantAt + 1;
  while (i < messages.length && messages[i].role === "tool") i++;
  return i;
}

/** The nearest index to `at` that does not fall between a tool call and its
 *  results (FR-011).
 *
 *  A model shown a call without its answer gets a malformed request — the same
 *  invariant `sanitizeLoadedMessages` protects on the read path. On a tie the
 *  LATER boundary wins: a depth asks to be near the end, so when both are
 *  equally close, staying closer to the end is the honest reading. */
export function nearestBoundary(messages: ChatMessage[], at: number): number {
  for (let a = 0; a < messages.length; a++) {
    if (!messages[a].toolCalls?.length) continue;
    const end = endOfToolRun(messages, a);
    // `at` inside the run means strictly between the call and its last result.
    if (at > a && at < end) return at - a < end - at ? a : end;
  }
  return at;
}

/** Insert `injections` into a COPY of `messages`, each at its own depth.
 *
 *  Depths are resolved against the array as given, so several injections at
 *  the same depth keep their order and no injection's placement depends on
 *  another's. */
export function insertInjections(messages: ChatMessage[], injections: ContextInjection[]): ChatMessage[] {
  if (injections.length === 0) return messages;
  // Resolve every placement against the ORIGINAL array first, then splice from
  // the back. Placing one at a time would make each injection's index depend
  // on the ones already inserted, so two hooks asking for the same depth would
  // land in different places for no reason either could see.
  const placed = injections.map((injection, index) => ({
    at: nearestBoundary(messages, clampDepth(messages.length, injection.depth ?? 0)),
    message: renderInjection(injection, index),
    index,
  }));
  const out = [...messages];
  // Descending by position, and by ORIGINAL ORDER within a position, so a
  // later splice cannot disturb an earlier one's index and same-depth
  // injections keep the order their sets gave them.
  for (const p of [...placed].sort((a, b) => b.at - a.at || b.index - a.index)) out.splice(p.at, 0, p.message);
  return out;
}

/** A depth as an index into `messages`. Depth 0 is after the last message;
 *  anything past the start clamps there rather than failing (Clarify). */
function clampDepth(length: number, depth: number): number {
  return Math.max(0, Math.min(length, length - depth));
}

/** The injections as messages, in order, with nothing placed.
 *
 *  What compaction measures to RESERVE their size (FR-015). Deliberately not a
 *  token count of its own: the reservation is estimated with
 *  `estimateChatTokens`, the same function that spends the budget, because an
 *  estimate that disagreed with the one spending it would be worse than none. */
export function renderInjections(injections: ContextInjection[]): ChatMessage[] {
  return injections.map(renderInjection);
}
