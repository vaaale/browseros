import type { AnyMessage } from "./conversation-chunking";
import { parseNested, type NestedEvent } from "./nested-events";
import { parseJsonOrUndefined } from "@/lib/safe-parse";

// A conversation as a TREE OF TOOL-CALL EVENTS, for indexing rather than
// reading (the `conversation_query`/`conversation_event` pair in
// src/lib/assistant/tools/server/conversation-review.ts).
//
// The existing reader, `paginateConversation`, renders the transcript back as
// prose and is bounded only by a per-page char budget it cannot honour: it
// never splits a single TURN, and in an agentic conversation one turn holds an
// entire delegation. Production page 11 of c-mv0mjvnehmgx came to 1,108,956
// chars — ~277k tokens, against a 307k hard limit — because 86% of its bytes
// were two `agent_delegate` results. The reviewer fetched it fourteen times and
// never saw it: compaction force-cleared it on arrival each time.
//
// The structure needed to avoid that was already there. A delegation result
// carries `BOS-NESTED{events:[…]}` (nested-events.ts), and `NestedEvent.nested`
// recurses by design. This module walks it, so a caller can ask "which
// web_search calls did the Architect Reviewer make" and get a few hundred bytes
// of addresses instead of a megabyte of transcript.
//
// Framework-free on purpose (no fs/server-only), like conversation-chunking.ts.

export interface ConversationEventRow {
  /** Stable address: `m<msg>.t<call>` for a root tool call, then `.e<n>` per
   *  level of delegation beneath it. Indices are append-stable — a transcript
   *  only ever grows at the end — so a path handed out by `conversation_query`
   *  still resolves when `conversation_event` fetches it. */
  path: string;
  /** `(root)` for a call the main loop made, else the delegated agent's label
   *  as the delegation result announces it (`[Architect Reviewer · local] …`). */
  agent: string;
  tool: string;
  input?: unknown;
  result?: string;
  status?: string;
}

const ROOT_AGENT = "(root)";

interface NormalizedCall {
  id?: string;
  name: string;
  input: unknown;
}

/** Tool calls reach us in two shapes: the provider's
 *  `{id, function:{name, arguments}}` as persisted in the conversation file,
 *  and the internal `{name|toolName, input}`. Normalizing here keeps every
 *  caller from re-deciding which it has — the same reason collectDelegatedAgents
 *  does it inline today. */
function normalizeCall(raw: unknown): NormalizedCall | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const c = raw as Record<string, unknown>;
  const fn = (c.function ?? {}) as Record<string, unknown>;
  const name = String(fn.name ?? c.name ?? c.toolName ?? "").trim();
  if (!name) return undefined;
  const rawInput = fn.arguments ?? c.input ?? c.arguments;
  let input: unknown = rawInput;
  if (typeof rawInput === "string") {
    // Not JSON — a tool whose arguments are a bare string is still worth
    // indexing, so keep the text rather than dropping the event.
    input = parseJsonOrUndefined(rawInput) ?? rawInput;
  }
  const id = c.id ?? c.toolCallId;
  return { ...(typeof id === "string" ? { id } : {}), name, input };
}

/** `[Architect Reviewer · local] 187 step(s)` → `Architect Reviewer`. */
function agentLabelFrom(result: string): string {
  const m = /^\s*\[([^\]·]+?)(?:\s*·[^\]]*)?\]/.exec(result);
  return m ? m[1].trim() : "delegated";
}

function walkNested(events: NestedEvent[], prefix: string, agent: string, out: ConversationEventRow[]): void {
  events.forEach((e, i) => {
    const path = `${prefix}.e${i}`;
    out.push({
      path,
      agent,
      tool: String(e.tool ?? ""),
      ...(e.input !== undefined ? { input: e.input } : {}),
      ...(typeof e.result === "string" ? { result: e.result } : {}),
      ...(e.status ? { status: e.status } : {}),
    });
    if (Array.isArray(e.nested) && e.nested.length > 0) walkNested(e.nested, path, agent, out);
  });
}

/** Every tool-call event in the conversation, depth-first, root calls in
 *  transcript order with each delegation's own events inlined beneath it. */
export function walkConversationEvents(messages: AnyMessage[]): ConversationEventRow[] {
  const list = Array.isArray(messages) ? messages : [];

  // A root call's RESULT is a separate `role: "tool"` message keyed by
  // toolCallId, so index those first. Walking without this reports every root
  // call as having produced nothing.
  const resultsByCallId = new Map<string, string>();
  for (const m of list) {
    if (m?.role !== "tool") continue;
    const id = typeof m.toolCallId === "string" ? m.toolCallId : "";
    if (!id) continue;
    resultsByCallId.set(id, typeof m.content === "string" ? m.content : "");
  }

  const out: ConversationEventRow[] = [];
  list.forEach((m, mi) => {
    const calls = Array.isArray(m?.toolCalls) ? m.toolCalls : [];
    calls.forEach((raw, ti) => {
      const call = normalizeCall(raw);
      if (!call) return;
      const path = `m${mi}.t${ti}`;
      const result = call.id ? resultsByCallId.get(call.id) : undefined;
      out.push({
        path,
        agent: ROOT_AGENT,
        tool: call.name,
        ...(call.input !== undefined ? { input: call.input } : {}),
        ...(result !== undefined ? { result } : {}),
      });
      if (typeof result !== "string") return;
      const nested = parseNested(result);
      if (nested) walkNested(nested.events, path, agentLabelFrom(result), out);
    });
  });
  return out;
}

/** One row by exact path, or undefined. */
export function findConversationEvent(messages: AnyMessage[], path: string): ConversationEventRow | undefined {
  return walkConversationEvents(messages).find((r) => r.path === path);
}
