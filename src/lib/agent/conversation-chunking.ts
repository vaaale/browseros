import { stringifyOrString } from "@/lib/safe-parse";
import { withoutNested } from "./nested-events";
// Framework-free (no Node/fs/server-only) turn-safe chunking for a chat
// transcript. Extracted from src/lib/agent/memory/fast-loop.ts so the memory
// loops and any other reviewer (e.g. conversation-review tools) share ONE
// implementation of "never split a tool_call from its tool_result" rather
// than drifting into two independently-maintained copies of the same scan.

export interface AnyMessage {
  id?: string;
  role?: string;
  content?: unknown;
  toolCalls?: unknown[];
  toolCallId?: string;
  createdAt?: number | string;
  timestamp?: number | string;
  feedback?: { rating?: string; at?: number };
}

function safeStringify(v: unknown): string {
  return stringifyOrString(v, 2);
}

/** Render a message slice as plain text for an LLM prompt — full tool-call
 *  args and results, no truncation (callers budget via paginateConversation).
 *  A delegation's result renders as its report: the nested card tree after it
 *  is display data, megabytes of nested tool output (`withoutNested`). */
export function renderMessages(messages: AnyMessage[]): string {
  const lines: string[] = [];
  for (const m of messages) {
    const role = String(m?.role ?? "unknown");
    let content: string;
    if (typeof m?.content === "string") content = role === "tool" ? withoutNested(m.content) : m.content;
    else if (m?.content == null) content = "";
    else content = safeStringify(m.content);
    lines.push(`### ${role}\n${content.trim()}`);
    if (Array.isArray(m?.toolCalls) && m.toolCalls.length > 0) {
      lines.push(`_tool calls_: ${safeStringify(m.toolCalls)}`);
    }
  }
  return lines.join("\n\n");
}

/** Group a message slice into turns: each turn starts at a user message and
 *  runs through the assistant/tool messages that follow, up to (not
 *  including) the next user message. A slice that doesn't start with a user
 *  message (e.g. resuming mid-turn after a previous chunk) still gets its
 *  leading messages as their own turn. */
export function segmentIntoTurns(messages: AnyMessage[]): AnyMessage[][] {
  const turns: AnyMessage[][] = [];
  let current: AnyMessage[] = [];
  for (const m of messages) {
    if (m?.role === "user" && current.length > 0) {
      turns.push(current);
      current = [];
    }
    current.push(m);
  }
  if (current.length > 0) turns.push(current);
  return turns;
}

/** renderMessages joins its messages with this. */
const SEPARATOR = "\n\n".length;

/** Pack turns into chunks that each render within charBudget, covering every
 *  message once and in order.
 *
 *  A turn is the unit while it fits. A turn that does not — one agentic run of
 *  a hundred tool calls — is split between its tool-call groups (an assistant
 *  message and the results answering it), never inside one: a result without
 *  its call means nothing to a reviewer. A group that still does not fit has
 *  its oversized messages cut in the middle (cutMessage), in this rendering
 *  only. Keeping an oversized chunk whole sent a memory review that could
 *  never fit, every two minutes, for good (c-mwhy5h08i7ag, 2026-11-15). */
export function chunkTurns(turns: AnyMessage[][], charBudget: number): AnyMessage[][] {
  const units = turns.flatMap((turn) => (renderMessages(turn).length <= charBudget ? [turn] : toolGroups(turn).map((g) => fitGroup(g, charBudget))));
  const chunks: AnyMessage[][] = [];
  let current: AnyMessage[] = [];
  let currentChars = 0;
  for (const unit of units) {
    const unitChars = renderMessages(unit).length;
    if (current.length > 0 && currentChars + SEPARATOR + unitChars > charBudget) {
      chunks.push(current);
      current = [];
      currentChars = 0;
    }
    currentChars += (current.length > 0 ? SEPARATOR : 0) + unitChars;
    current.push(...unit);
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** A turn's messages grouped so that a tool result stays with the assistant
 *  message that called it; every other message is a group of its own. */
function toolGroups(turn: AnyMessage[]): AnyMessage[][] {
  const groups: AnyMessage[][] = [];
  for (const m of turn) {
    const last = groups[groups.length - 1];
    if (m?.role === "tool" && last && (last[0]?.toolCalls?.length ?? 0) > 0) last.push(m);
    else groups.push([m]);
  }
  return groups;
}

/** The group, with each message larger than an equal share of the budget cut
 *  to that share — so the group renders within the budget. */
function fitGroup(group: AnyMessage[], charBudget: number): AnyMessage[] {
  if (renderMessages(group).length <= charBudget) return group;
  const share = Math.floor((charBudget - SEPARATOR * (group.length - 1)) / group.length);
  return group.map((m) => (renderMessages([m]).length > share ? cutMessage(m, share) : m));
}

function elisionNote(n: number): string {
  return `\n[… ${n} characters elided: too large to review in one piece …]\n`;
}

/** `text` cut to at most `keep` characters: its head and its tail, with a note
 *  in the middle saying how much is not shown. */
function cutMiddle(text: string, keep: number): string {
  if (text.length <= keep) return text;
  const room = Math.max(0, keep - elisionNote(text.length).length);
  const head = Math.ceil(room / 2);
  const tail = room - head;
  return `${text.slice(0, head)}${elisionNote(text.length - room)}${tail > 0 ? text.slice(-tail) : ""}`;
}

/** A copy of `m` that renders (renderMessages) within `maxChars`: its largest
 *  texts — the content, a tool call's arguments — cut in the middle, largest
 *  first. Ids, role and tool-call names are kept, so a watermark taken from it
 *  is the real message's and the skill a call loaded is still read off it.
 *  For a prompt built from a transcript (a memory review, a block summary):
 *  the transcript itself is never cut. */
export function cutMessage<M extends AnyMessage>(m: M, maxChars: number): M {
  let out: AnyMessage = { ...m, content: typeof m.content === "string" || m.content == null ? m.content : safeStringify(m.content) };
  for (let excess = renderMessages([out]).length - maxChars; excess > 0; excess = renderMessages([out]).length - maxChars) {
    const fields = textFields(out).filter((f) => f.text.length > elisionNote(f.text.length).length);
    if (fields.length === 0) return out as M;
    const largest = fields.reduce((a, b) => (b.text.length > a.text.length ? b : a));
    out = largest.with(cutMiddle(largest.text, Math.max(0, largest.text.length - excess)));
  }
  return out as M;
}

interface TextField {
  text: string;
  with(text: string): AnyMessage;
}

function textFields(m: AnyMessage): TextField[] {
  const fields: TextField[] = [];
  if (typeof m.content === "string") fields.push({ text: m.content, with: (text) => ({ ...m, content: text }) });
  (m.toolCalls ?? []).forEach((tc, i) => {
    const args = (tc as { function?: { arguments?: unknown } })?.function?.arguments;
    if (typeof args !== "string") return;
    fields.push({
      text: args,
      with: (text) => {
        const call = tc as { function: Record<string, unknown> };
        const toolCalls = [...(m.toolCalls ?? [])];
        toolCalls[i] = { ...call, function: { ...call.function, arguments: text } };
        return { ...m, toolCalls };
      },
    });
  });
  return fields;
}

export interface PaginateOptions {
  /** Max turns per page before starting a new one (default 15). */
  maxTurnsPerPage?: number;
  /** Max rendered chars per page before starting a new one (default 12000). */
  maxCharsPerPage?: number;
}

/** Group a whole conversation into FIXED, numbered pages — each page is an
 *  array of turns (never a partial turn), bounded by whichever of
 *  maxTurnsPerPage/maxCharsPerPage is hit first. Page-based (rather than
 *  free-form turn ranges) so a caller verifying "did the reviewer cover every
 *  page" only has to check a contiguous integer range, not reconstruct
 *  arbitrary boundaries — see src/lib/assistant/tools/server/conversation-review.ts. */
export function paginateConversation(messages: AnyMessage[], opts: PaginateOptions = {}): AnyMessage[][][] {
  const maxTurns = opts.maxTurnsPerPage ?? 15;
  const maxChars = opts.maxCharsPerPage ?? 12_000;
  const turns = segmentIntoTurns(messages);
  const pages: AnyMessage[][][] = [];
  let current: AnyMessage[][] = [];
  let currentChars = 0;
  for (const turn of turns) {
    const turnChars = renderMessages(turn).length;
    const wouldOverflow = current.length > 0 && (current.length >= maxTurns || currentChars + turnChars > maxChars);
    if (wouldOverflow) {
      pages.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(turn);
    currentChars += turnChars;
  }
  if (current.length > 0) pages.push(current);
  return pages;
}
