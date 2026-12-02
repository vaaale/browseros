import "server-only";
import { isSentToModel, type ChatMessage } from "@/lib/assistant/messages";
import type { ToolDeclaration } from "@/lib/assistant/tools";
import { DEFAULT_MAX_TOKENS } from "@/lib/agent/provider";
import { stringifyOrString } from "@/lib/safe-parse";
import { imageTokens } from "./image-cost";

// Pure token estimator, native to BOS's ChatMessage transcript shape (no more
// AI-SDK v3 prompt intermediate — see v2.ts). Isolated behind these functions
// so a real tokenizer can be dropped in later without changing any caller
// signature. The tools-array term (estimateToolsTokens) shares the same
// chars/token model as the message term, so the two cannot disagree about the
// request cost (023-tools-budget-reservation / EHS-0030).

// Anthropic + OpenAI docs both put English tokens near ~4 characters each; the
// same rule of thumb holds for JSON-serialized tool payloads (which dominate a
// tool-heavy transcript).
const CHARS_PER_TOKEN = 4;

// Reserved output headroom applied when the provider does not expose an
// explicit maxOutputTokens: DEFAULT_MAX_TOKENS (provider.ts), the budget the
// model call sends to Anthropic when no cap is configured — the one value, not
// a copy of it.

function textLength(v: unknown): number {
  if (v == null) return 0;
  if (typeof v === "string") return v.length;
  return stringifyOrString(v).length;
}

/** Char-count of a single ChatMessage: role, content, tool-call name+args,
 *  and the attachments a provider is sent.
 *
 *  An attachment no adapter sends (isSentToModel — audio, video, an archive,
 *  a PDF in a tool result) costs its reference only: priced at its base64
 *  length, one 30 MB video "cost" ~10M tokens, and compaction threw the
 *  history away to make room for a file the model never receives.
 *
 *  An image is billed by its pixels (image-cost.ts), so it is counted as the
 *  characters that many tokens would take — never by its base64, which priced
 *  one 1.5 MB PNG at ~520K tokens. An attachment whose size cannot be read
 *  (a document, or an image format with no parsable header) keeps the
 *  pessimistic base64 count.
 *
 *  An attachment read from a transcript has NO `data` — the bytes live in the
 *  VFS and the loader puts them back only for the agent loop. It costs what it
 *  weighs here: the reference, not the picture. */
function messageChars(m: ChatMessage): number {
  let total = m.role.length + textLength(m.content);
  for (const tc of m.toolCalls ?? []) total += tc.function.name.length + textLength(tc.function.arguments);
  for (const a of m.attachments ?? []) {
    total += a.mimeType.length;
    if (!isSentToModel(a, m.role)) continue;
    const tokens = imageTokens(a);
    total += tokens !== undefined ? tokens * CHARS_PER_TOKEN : (a.data?.length ?? 0);
  }
  return total;
}

/** Estimate the number of tokens in a system prompt + message array. Returns a
 *  non-negative integer. Pure — no I/O, no side effects. */
export function estimateChatTokens(system: string, messages: ChatMessage[]): number {
  let chars = system.length;
  for (const m of messages) chars += messageChars(m);
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/** Estimate the tokens of plain text — a prompt a background call builds from
 *  a transcript (the memory fast loop's review) — with the same model as
 *  estimateChatTokens. Pure. */
export function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/** The characters of plain text that `tokens` estimates to — the inverse of
 *  estimateTextTokens, for a caller that budgets a text by its length. Pure. */
export function charsForTokens(tokens: number): number {
  return Math.max(0, Math.floor(tokens)) * CHARS_PER_TOKEN;
}

/** Estimate the serialized tools-array cost that every provider bills on every
 *  turn, measured with the same chars/token model as estimateChatTokens so the
 *  two terms cannot disagree (023-tools-budget-reservation / EHS-0030).
 *  Pure — no I/O, no side effects. */
export function estimateToolsTokens(tools: ToolDeclaration[]): number {
  let chars = 0;
  for (const t of tools) chars += t.name.length + textLength(t.description) + textLength(t.parameters);
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

export interface BudgetInput {
  /** Provider-declared context window (max input tokens). Optional. */
  maxInputTokens?: number;
  /** Max output tokens the caller is prepared to spend on this response. */
  maxTokens?: number;
  /** Fallback context window when the provider doesn't declare one. */
  assumedContextTokens: number;
}

/** Effective budget = (maxInputTokens ?? assumedContextTokens) − output headroom.
 *  Never returns a negative value. */
export function estimateBudget(input: BudgetInput): number {
  const window = input.maxInputTokens ?? input.assumedContextTokens;
  const headroom = input.maxTokens ?? DEFAULT_MAX_TOKENS;
  const budget = window - headroom;
  return budget > 0 ? budget : 0;
}

// ── The second measurement: BYTES on the wire ────────────────────────────────
//
// A provider enforces two independent limits, and the token estimate above can
// only see one of them. An image is billed by its PIXELS (image-cost.ts) — one
// 1.5 MB PNG costs ~1K tokens — but the HTTP body carrying it is ~2 MB of
// base64, and a body-limited provider (or the proxy in front of it) answers
// HTTP 413 before counting a single token. The token budget and the body limit
// therefore disagree about fit, and only one of them was measurable
// (065-model-call-request-too-large, US3).
//
// `estimateRequestBytes` is the other one. It is the PROACTIVE view: the unit a
// pre-send byte cap compares against. The REACTIVE path — an actual 413 — is
// measured exactly, at the transport seam where the serialized body is in hand
// (model-call/transport.ts), and needs no estimate.
//
// It deliberately does NOT change estimateChatTokens/estimateToolsTokens or
// image-cost.ts: a byte count needs the base64 length, not the pixels, so the
// pixel-billing fix stays exactly as it is (FR-006).

/** UTF-8 byte length — what the provider counts, not JS character count. */
function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** What a payload-less attachment is charged.
 *
 *  An attachment read from a transcript has no `data`: the bytes live in the
 *  VFS and the loader puts them back for the agent loop (messages.ts) — so the
 *  request this estimate is about DOES carry the payload even though this
 *  object doesn't. Counting it as free is how an over-large body slips past a
 *  byte guard and comes back 413, so it is charged a conservative proxy: the
 *  base64 size of a 1 MiB file, the order of magnitude of the screenshots BOS
 *  attaches (the 1.5 MB PNG in compaction-image-cost.test.ts). An estimate
 *  that is too high only compacts a little early; one that is too low is the
 *  failure this feature exists to prevent. */
const ABSENT_PAYLOAD_BASE64_BYTES = Math.ceil((1024 * 1024) / 3) * 4;

/** Approximate serialized request size in BYTES — system + messages + the
 *  tools array, mirroring the structure the adapters serialize
 *  (chat-completions.ts / responses.ts), with each attachment's base64 payload
 *  counted at its exact on-the-wire length (base64 is ASCII, so one character
 *  is one byte, and it inflates the raw bytes by ~33%). An attachment no
 *  adapter sends (isSentToModel) is not in the body at all.
 *
 *  Approximate in one direction only: the request-level envelope
 *  (`{"model":…,"stream":true}` and the per-message key names an adapter adds
 *  around what is counted here) is a few dozen bytes and is not modelled, so
 *  the figure runs ~1% under on a text-only transcript and is dominated by the
 *  attachment term on any transcript where the distinction matters.
 *
 *  Pure — no I/O, no side effects. */
export function estimateRequestBytes(system: string, messages: ChatMessage[], tools: ToolDeclaration[]): number {
  let bytes = jsonBytes(system);
  for (const m of messages) {
    bytes += jsonBytes({ role: m.role, content: m.content ?? "" });
    for (const tc of m.toolCalls ?? []) {
      bytes += jsonBytes({ id: tc.id, type: tc.type, function: { name: tc.function.name, arguments: tc.function.arguments } });
    }
    for (const a of m.attachments ?? []) {
      if (!isSentToModel(a, m.role)) continue;
      // The adapters embed the payload verbatim as a `data:` URL part.
      bytes += jsonBytes({ type: "image_url", image_url: { url: `data:${a.mimeType};base64,` } });
      bytes += a.data !== undefined ? a.data.length : ABSENT_PAYLOAD_BASE64_BYTES;
    }
  }
  for (const t of tools) {
    bytes += jsonBytes({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } });
  }
  return bytes;
}
