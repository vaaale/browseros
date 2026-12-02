import "server-only";
import type Anthropic from "@anthropic-ai/sdk";
import { DEFAULT_MAX_TOKENS, type ProviderConfig } from "@/lib/agent/provider";
import type { ChatMessage } from "@/lib/assistant/messages";
import type { ToolDeclaration } from "@/lib/assistant/tools";
import { isModelDocument, isModelImage } from "@/lib/assistant/messages";
import type { TurnToolCall } from "@/lib/assistant/agent-loop";
import { parseJsonOrUndefined } from "@/lib/safe-parse";
import { anthropicClient } from "./transport";
import { mergeTurnUsage, toTokenUsage, type TokenUsage } from "./usage";
import type { Attempt, AttemptBody, AttemptEnd, DeltaSink, TransportProbe } from "./types";
import { recordSent } from "./record";
import { applySampling, SAMPLING_CAPABILITY } from "@/lib/agent/sampling";
import { applyReasoning, REASONING_CAPABILITY } from "@/lib/agent/reasoning";
import { turnStep } from "./turn-step";

// Anthropic Messages, streamed (spec 056). Streaming is also what avoids the
// SDK's refusal of a NON-streamed request whose max_tokens could take longer
// than ten minutes (anything above 21,333 — F-1).

/** A persisted tool call's arguments as an Anthropic `tool_use.input`, which
 *  must be an object. Arguments the model sent malformed were already reported
 *  to it by the tool's own result; replaying them as `{}` keeps the history
 *  well-formed without changing what happened. */
function parseArgs(raw: string): Record<string, unknown> {
  const v = parseJsonOrUndefined(raw || "{}");
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

// Convert user attachments to Anthropic content blocks. Images → image blocks;
// PDFs → document blocks; other types are skipped (kept in the transcript for
// reference but not sent to the model).
function anthropicAttachmentBlocks(msg: ChatMessage): Anthropic.ContentBlockParam[] {
  const blocks: Anthropic.ContentBlockParam[] = [];
  for (const a of msg.attachments ?? []) {
    if (isModelImage(a)) {
      blocks.push({
        type: "image",
        source: { type: "base64", media_type: a.mimeType as "image/png", data: a.data },
      });
    } else if (isModelDocument(a)) {
      blocks.push({
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: a.data },
      } as Anthropic.ContentBlockParam);
    }
  }
  return blocks;
}

// tool_result's content-block-array form only accepts text/image blocks (no
// document/PDF) — narrower than the general attachment converter above.
function anthropicImageBlocks(msg: ChatMessage): (Anthropic.TextBlockParam | Anthropic.ImageBlockParam)[] {
  return (msg.attachments ?? [])
    .filter(isModelImage)
    .map((a) => ({
      type: "image" as const,
      source: { type: "base64" as const, media_type: a.mimeType as "image/png", data: a.data },
    }));
}

export function toAnthropicMessages(messages: ChatMessage[]): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = [];
  const pushUser = (blocks: Anthropic.ContentBlockParam[]) => {
    const last = out[out.length - 1];
    if (last?.role === "user" && Array.isArray(last.content)) {
      (last.content as Anthropic.ContentBlockParam[]).push(...blocks);
    } else {
      out.push({ role: "user", content: blocks });
    }
  };
  for (const m of messages) {
    if (m.role === "user") {
      pushUser([{ type: "text", text: m.content ?? "" }, ...anthropicAttachmentBlocks(m)]);
    } else if (m.role === "assistant") {
      const content: Anthropic.ContentBlockParam[] = [];
      if (m.content?.trim()) content.push({ type: "text", text: m.content });
      for (const tc of m.toolCalls ?? []) {
        content.push({ type: "tool_use", id: tc.id, name: tc.function.name, input: parseArgs(tc.function.arguments) });
      }
      if (content.length) out.push({ role: "assistant", content });
    } else if (m.role === "tool" && m.toolCallId) {
      const images = anthropicImageBlocks(m);
      pushUser([
        {
          type: "tool_result",
          tool_use_id: m.toolCallId,
          // Plain string when there's nothing else to attach (the overwhelmingly
          // common case) — only switch to the content-block-array form when a
          // tool actually attached an image, so most tool results keep the exact
          // shape they've always had.
          content: images.length ? [{ type: "text", text: m.content ?? "" }, ...images] : m.content ?? "",
        },
      ]);
    }
  }
  return out;
}

/** The content blocks a continuation sends back as the assistant prefill:
 *  everything but thinking (a replayed thinking block is bound to the request
 *  that produced it, and a proxy's unsigned one would be refused), with the
 *  last text block's trailing
 *  whitespace trimmed — Anthropic rejects a prefill that ends in whitespace —
 *  and dropped if that leaves it empty. */
export function prefillBlocks(blocks: Record<string, unknown>[]): Record<string, unknown>[] {
  const kept = blocks.filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking").map((b) => ({ ...b }));
  const last = kept[kept.length - 1];
  if (last?.type === "text") {
    const text = String(last.text ?? "").trimEnd();
    if (text) last.text = text;
    else kept.pop();
  }
  return kept;
}

/** Fold one attempt's content blocks onto the reply so far. A continuation's
 *  first text block continues the previous reply's last text block. */
export function mergeAnthropicBlocks(soFar: Record<string, unknown>[], next: Record<string, unknown>[]): Record<string, unknown>[] {
  const merged = prefillBlocks(soFar);
  next.forEach((b, i) => {
    const last = merged[merged.length - 1];
    if (i === 0 && b.type === "text" && last?.type === "text") {
      merged[merged.length - 1] = { ...last, text: String(last.text ?? "") + String(b.text ?? "") };
    } else {
      merged.push(b);
    }
  });
  return merged;
}

type Block = Record<string, unknown> & { type: string };

/** BOS's function tools in the Messages API's shape — for the call and for
 *  counting it (count.ts), so the two cannot describe different tools. */
export function anthropicTools(tools: ToolDeclaration[]): Anthropic.Tool[] {
  return tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters as Anthropic.Tool.InputSchema }));
}

export async function streamAnthropic(c: ProviderConfig, body: AttemptBody, sink: DeltaSink, probe: TransportProbe): Promise<Attempt> {
  const client = anthropicClient(c, probe);
  const messages = toAnthropicMessages(body.messages);
  if (body.prefill) {
    const blocks = body.prefill.anthropicBlocks?.length
      ? prefillBlocks(body.prefill.anthropicBlocks)
      : body.prefill.text.trimEnd()
        ? [{ type: "text", text: body.prefill.text.trimEnd() }]
        : [];
    if (blocks.length) messages.push({ role: "assistant", content: blocks as unknown as Anthropic.ContentBlockParam[] });
  }
  const tools = [
    ...anthropicTools(body.tools),
    ...(body.nativeTools ?? []),
  ];
  // Step 6: the provider body. Marked here because this IS the conversion —
  // the one place BOS's shape becomes this provider's (060 FR-001).
  await turnStep(body, "provider-conversion");
  // Reasoning FIRST, because on Anthropic it decides what sampling may be
  // sent at all: extended thinking and temperature/top_p/top_k together are a
  // refused request, so the dials come off this body and are named in
  // `dropped` (065) — never removed in silence.
  const effort = applyReasoning(body.reasoningEffort, REASONING_CAPABILITY[c.provider]);
  const sampling = applySampling(body.sampling, SAMPLING_CAPABILITY[c.provider], effort.excluded);
  // Hoisted so the record is the object sent, not a description of it (060).
  const sent = {
      model: body.model,
      max_tokens: body.maxTokens ?? DEFAULT_MAX_TOKENS,
      ...(body.system
        ? { system: [{ type: "text" as const, text: body.system, ...(body.cacheSystem ? { cache_control: { type: "ephemeral" as const } } : {}) }] }
        : {}),
      messages,
      ...(tools.length ? { tools: tools as Anthropic.ToolUnion[] } : {}),
      ...(body.toolChoice ? { tool_choice: { type: "tool" as const, name: body.toolChoice.name } } : {}),
      stream: true as const,
      // Only what THIS provider accepts, under its own wire names; the
      // rest is dropped by name and reported (060 FR-016, FR-019).
      ...sampling.body,
      // `thinking` + `output_config.effort`, or nothing at all (065).
      ...effort.body,
  };
  await turnStep(body, "record-request", () => recordSent(c.provider, "anthropic-messages", { ...body, dropped: sampling.dropped }, sent));
  await turnStep(body, "stream");
  const stream = await client.messages.create(sent, {
    signal: body.signal,
    ...(body.correlationId ? { headers: { "X-Correlation-Id": body.correlationId } } : {}),
  });

  let text = "";
  let reasoning = "";
  let usage: TokenUsage | undefined;
  let stopReason: string | null | undefined;
  let signalled = false;
  let lastOutput: Attempt["lastOutput"] = "none";
  const calls: TurnToolCall[] = [];
  // Index-addressed open blocks: the provider's own content, assembled for
  // native-tool callers; tool_use accumulates its partial JSON arguments.
  const blocks: Block[] = [];
  const openCalls = new Map<number, TurnToolCall>();
  const openJson = new Map<number, string>();
  for await (const ev of stream) {
    if (ev.type === "message_start") {
      usage = mergeTurnUsage(usage, toTokenUsage(ev.message?.usage));
    } else if (ev.type === "message_delta") {
      // Where Anthropic reports the FINAL output_tokens and the stop reason.
      usage = mergeTurnUsage(usage, toTokenUsage(ev.usage));
      stopReason = ev.delta.stop_reason;
    } else if (ev.type === "message_stop") {
      signalled = true;
    } else if (ev.type === "content_block_start") {
      const block = { ...(ev.content_block as unknown as Block) };
      blocks[ev.index] = block;
      if (block.type === "tool_use") {
        const call: TurnToolCall = { id: String(block.id), name: String(block.name), arguments: "" };
        openCalls.set(ev.index, call);
        calls.push(call);
        lastOutput = "tool";
      } else if (block.type === "server_tool_use") {
        openJson.set(ev.index, "");
        lastOutput = "tool";
      }
    } else if (ev.type === "content_block_delta") {
      const block = blocks[ev.index];
      const delta = ev.delta as unknown as Record<string, unknown> & { type: string };
      if (delta.type === "text_delta") {
        const d = String(delta.text ?? "");
        text += d;
        if (block) block.text = String(block.text ?? "") + d;
        sink.text(d);
        lastOutput = "text";
      } else if (delta.type === "thinking_delta") {
        const d = String(delta.thinking ?? "");
        reasoning += d;
        sink.reasoning(d);
        lastOutput = "reasoning";
      } else if (delta.type === "input_json_delta") {
        const part = String(delta.partial_json ?? "");
        const call = openCalls.get(ev.index);
        if (call) call.arguments += part;
        if (openJson.has(ev.index)) openJson.set(ev.index, openJson.get(ev.index) + part);
        lastOutput = "tool";
      } else if (delta.type === "citations_delta" && block) {
        block.citations = [...((block.citations as unknown[] | undefined) ?? []), delta.citation];
      }
    } else if (ev.type === "content_block_stop") {
      const json = openJson.get(ev.index);
      const block = blocks[ev.index];
      if (json !== undefined && block) {
        // Kept as the raw string if it is not JSON, never replaced by a guess.
        block.input = json ? (parseJsonOrUndefined(json) ?? json) : (block.input ?? {});
        openJson.delete(ev.index);
      }
      const call = openCalls.get(ev.index);
      if (call) {
        if (!call.arguments) call.arguments = "{}";
        if (block) block.input = parseJsonOrUndefined(call.arguments) ?? call.arguments;
      }
    }
  }
  const end: AttemptEnd = !signalled
    ? "no-signal"
    : stopReason === "max_tokens"
      ? "length"
      : stopReason === "pause_turn"
        ? "paused"
        : "complete";
  return {
    text,
    reasoning,
    toolCalls: calls,
    ...(usage ? { usage } : {}),
    end,
    lastOutput,
    native: { api: "anthropic-messages", content: blocks.filter(Boolean) },
  };
}
