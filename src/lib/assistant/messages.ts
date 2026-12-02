import type { SpeechCue } from "@/lib/cues/cues";
// The persisted chat message contract (framework-free — client, server, tests).
// This is the SAME shape historical conversations already use on disk
// (/Documents/Chats/<id>.json), so v2 renders old history unchanged and the
// thumbs/fast-loop integrations keep working.

export interface ToolCallRef {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

// A multimodal attachment on a user message OR a tool-result message (a server
// tool that read/generated an image can attach it to its own result so the
// model actually sees it, not just a text description — see ToolExecuteResult
// in tools.ts). `data` is raw base64 (no data: URI prefix). `image` renders
// inline and is sent to the model as an image block; `file` (e.g.
// application/pdf) is sent as a document block where the provider supports it.
// Non-model-supported types (audio/video) are still uploaded to the VFS and
// kept for reference but are not sent to the model.
export interface Attachment {
  type: "image" | "file";
  mimeType: string;
  /** Raw base64 (no `data:<mime>;base64,` prefix).
   *
   *  ABSENT on an attachment read from a transcript: once the bytes are in the
   *  VFS the persisted message keeps only `vfsPath`, and the loader puts `data`
   *  back for the model (see ./attachments). It is also absent for good when
   *  the user deletes the file. So: present in the agent loop, absent on disk,
   *  and absent in the browser — which renders from `vfsPath`.
   *
   *  This field was typed as required while already being stripped at runtime,
   *  behind a cast. It cost a production crash in compaction's estimator, which
   *  read `a.data.length`. Anything that needs the bytes must check first. */
  data?: string;
  name?: string;
  /** VFS path where the file was persisted (best-effort), for reference. */
  vfsPath?: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "tool";
  content?: string;
  /** When this message was written (059 FR-018). OPTIONAL and never
   *  backfilled: absent means unknown, because a message written before 059
   *  genuinely has no recorded time and inventing one would be a lie. BOS
   *  shares one canonical data dir across versions, so an older build must
   *  keep reading these files (AGENTS.md §1.3). */
  createdAt?: number;
  toolCalls?: ToolCallRef[];
  /** role:"tool" only — the assistant toolCall this message answers. */
  toolCallId?: string;
  /** role:"user" — multimodal attachments sent with the message. Also valid on
   *  role:"tool" — a server tool's own result can attach an image it read or
   *  generated (see ToolExecuteResult). */
  attachments?: Attachment[];
  /** Tool result presentation supplied separately by the MCP gateway. */
  mcpUi?: import("@/lib/mcp/ui").McpUiPayload;
  /** Thumbs feedback stamped by the UI; consumed by the memory fast loop. */
  feedback?: { rating: "up" | "down"; at: number };
  /** role:"assistant" only — reasoning/thinking text emitted by the model via
   *  separate reasoning_delta events (e.g. Claude extended thinking, DeepSeek R1).
   *  Stored separately from content so it never gets injected back into the model
   *  context. The UI renders it as a collapsible "Reasoning" card. */
  reasoning?: string;
  /** role:"assistant" only — speech cues (054) the model wrote, separated from
   *  `content` where the text entered BOS (agent-loop.ts). `content` is always
   *  clean; only the voice and the model's own context use these. Absent when
   *  there are none. */
  cues?: SpeechCue[];
  /** role:"assistant" only — set when the model turn failed; `content` holds the
   *  provider error. The UI renders it as an error card (retry / dismiss) rather
   *  than as a normal reply. */
  error?: boolean;
  /** role:"user" only — 049-chat-steering FR-009: this message was INJECTED
   *  into a run that was already in flight (steering), rather than starting a
   *  turn of its own. It is an ordinary user message in every other respect
   *  (no wrapper, no synthetic text — ADR-2); the flag exists so the transcript
   *  renders the "Steering" tag on a RELOAD too, not only for the viewer that
   *  happened to be attached when the `injected_message` event went out. */
  injected?: boolean;
}

/**
 * An image attachment the model can actually be shown — one that still has its
 * bytes. A pathed attachment whose file the user deleted reaches the provider
 * converters like any other and must be skipped there, not rendered as an image
 * block with `data: undefined` (which the provider rejects for the whole
 * request, losing the turn rather than one picture).
 */
export function isModelImage(a: Attachment): a is Attachment & { data: string } {
  return a.type === "image" && a.mimeType.startsWith("image/") && !!a.data;
}

/** A PDF the model can be shown as a document block (Anthropic only, and only
 *  where the user attached it) — one that still has its bytes. */
export function isModelDocument(a: Attachment): a is Attachment & { data: string } {
  return a.mimeType === "application/pdf" && !!a.data;
}

/**
 * Whether any provider adapter sends this kind of attachment, on a message of
 * this role: an image anywhere; a PDF only where the user attached it (no
 * tool-result form accepts a document). Everything else — audio, video, an
 * archive — is kept in the transcript for reference and never sent, so it
 * costs a request nothing. Whether the bytes are present is a separate
 * question (isModelImage / isModelDocument); this one is about the kind.
 */
export function isSentToModel(a: Attachment, role: ChatMessage["role"]): boolean {
  if (a.type === "image" && a.mimeType.startsWith("image/")) return true;
  return role === "user" && a.mimeType === "application/pdf";
}

/**
 * The `src` an `<img>`/`<a>` should use for an attachment.
 *
 * Prefers the VFS path: same-origin (so it works regardless of how BOS is
 * reached — LAN, HTTPS, tunnel), cacheable by the browser, and it keeps a
 * multi-megabyte base64 string out of the DOM on every re-render. Falls back to
 * an inline data URI for attachments with no path — transcripts written before
 * attachments were persisted, and the live `message` stream event, which the
 * client sees before the transcript is saved.
 */
export function attachmentSrc(a: Attachment): string {
  if (a.vfsPath) return `/api/fs/raw?path=${encodeURIComponent(a.vfsPath)}`;
  return `data:${a.mimeType};base64,${a.data}`;
}

/** A transcript message, stamped with the time it was written (059 FR-018).
 *
 *  A helper rather than a `Date.now()` at each of the loop's six creation
 *  sites, so "when does a message get its time" has one answer. Messages built
 *  only to feed a single model call — `llm.ts`, `web-search.ts`, the A2UI
 *  service — deliberately do NOT use this: they never reach a conversation, so
 *  they have no time worth recording. */
export function stamped<T extends ChatMessage>(message: T): T {
  return { ...message, createdAt: Date.now() };
}

export function newMessageId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `m-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Index of the last user message, or -1. */
export function lastUserIndex(messages: ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") return i;
  }
  return -1;
}

/** Compact one-line summary of a tool call for the retry prompt: the tool NAME
 *  plus its arguments truncated hard. Tool *outputs* are deliberately omitted —
 *  an oversized output (e.g. a whole file read into context) is the usual cause
 *  of the failure we're retrying, so re-including it would just reproduce it. */
function retryToolLine(name: string, args: string): string {
  const trimmed = (args ?? "").trim();
  if (!trimmed || trimmed === "{}") return `- Tool call: ${name}`;
  const arg = trimmed.length > 120 ? `${trimmed.slice(0, 120)}…` : trimmed;
  return `- Tool call: ${name}(${arg})`;
}

/** Build the edit-resubmit content for a "retry after error": the original user
 *  question followed by a summary of what the failed turn attempted (tool-call
 *  names + short args, and any reasoning/replies) and the provider error, so the
 *  model can understand the failed approach and try a different one. The failed
 *  turn's bloated tool outputs are dropped by the edit-resubmit truncation, so
 *  this compact summary stands in for them. */
export function buildRetryPrompt(messages: ChatMessage[], errorText: string): string {
  const userIdx = lastUserIndex(messages);
  const question = (userIdx >= 0 ? messages[userIdx].content : "") ?? "";
  const lines: string[] = [];
  for (let i = userIdx + 1; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== "assistant" || m.error) continue;
    for (const tc of m.toolCalls ?? []) lines.push(retryToolLine(tc.function.name, tc.function.arguments));
    const text = (m.content ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
    if (text) lines.push(`- You replied: ${text}`);
  }
  const did = lines.length ? lines.join("\n") : "- (no actions were recorded)";
  return [
    question,
    "",
    "---",
    "",
    "**WOOPS**",
    `You tried answering the question above but your attempt failed with the following error: ${errorText}`,
    "This is what you did:",
    did,
    "**Error occurred**",
    "",
    "Understand why the error happened and try a different approach.",
  ].join("\n");
}

/**
 * Tool ids a single find_tools tool-result reveals.
 *
 * TWO SHAPES, PERMANENTLY (041 ADR-4). Pre-041 results were a bare JSON array
 * of `{id}`; from 041 they are an envelope `{results, totalMatches, ...}`. This
 * is not a migration window — transcripts are replayed from disk forever and
 * are never rewritten, so both must keep working indefinitely.
 *
 * `results` is the ONLY reveal source. The envelope's `alreadyVisible` and
 * `groups` also carry ids and must never be read here: `alreadyVisible` is
 * harmless today (those tools are visible by definition) but would become a
 * gate bypass the moment it carried something the agent isn't granted, and
 * `groups` is an index, not a grant.
 */
export function idsFromFindToolsPayload(payload: unknown): string[] {
  const rows = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { results?: unknown })?.results)
      ? ((payload as { results: unknown[] }).results)
      : [];
  const out: string[] = [];
  for (const r of rows) {
    const id = (r as { id?: unknown })?.id;
    if (typeof id === "string" && id) out.push(id);
  }
  return out;
}

/** Tool ids revealed by prior find_tools results in THIS conversation (025).
 *  Derived statelessly from the transcript, over the persisted message shape.
 *
 *  Reads the CANONICAL transcript, never the compacted model view (041 R9):
 *  agent-loop.ts calls this with `messages`, not `contextMessages`. Compaction
 *  clears older tool results from what the model SEES while the reveal must
 *  survive — switching this to the view would silently un-reveal tools
 *  mid-conversation. */
export function deriveRevealedIds(messages: ChatMessage[]): Set<string> {
  const callNames = new Map<string, string>();
  for (const m of messages) {
    if (m.role !== "assistant" || !Array.isArray(m.toolCalls)) continue;
    for (const tc of m.toolCalls) {
      if (tc?.id && tc.function?.name) callNames.set(tc.id, tc.function.name);
    }
  }
  const revealed = new Set<string>();
  for (const m of messages) {
    if (m.role !== "tool" || !m.toolCallId) continue;
    if (callNames.get(m.toolCallId) !== "find_tools") continue;
    // A find_tools result that is not JSON reveals nothing. Caught narrowly,
    // inline: this module is deliberately import-free (client-safe).
    let payload: unknown;
    try {
      payload = JSON.parse(m.content ?? "");
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      continue;
    }
    for (const id of idsFromFindToolsPayload(payload)) revealed.add(id);
  }
  return revealed;
}
