import "server-only";
import { randomUUID } from "crypto";
import type OpenAI from "openai";
import type { ProviderConfig } from "@/lib/agent/provider";
import type { ChatMessage } from "@/lib/assistant/messages";
import { isModelImage } from "@/lib/assistant/messages";
import type { TurnToolCall } from "@/lib/assistant/agent-loop";
import { openAIClient } from "./transport";
import { mergeTurnUsage, toTokenUsage, type TokenUsage } from "./usage";
import type { Attempt, AttemptBody, AttemptEnd, DeltaSink, TransportProbe } from "./types";
import { recordSent } from "./record";
import { applySampling, SAMPLING_CAPABILITY } from "@/lib/agent/sampling";
import { applyReasoning, REASONING_CAPABILITY } from "@/lib/agent/reasoning";
import { turnStep } from "./turn-step";

// OpenAI Chat Completions (openai / openai-compatible / codex / local servers),
// streamed (spec 056). Carries the quirks local servers need: non-standard
// `reasoning_content` deltas (DeepSeek/Qwen), `max_tokens` vs
// `max_completion_tokens` by provider, the jinja "no user message" guard.

/** OpenAI deprecated `max_tokens` in favour of `max_completion_tokens` (and
 *  rejects the old field on newer models). Local OpenAI-compatible servers
 *  (LM Studio, llama.cpp, vLLM, …) still use the legacy `max_tokens`. */
function tokenParam(c: ProviderConfig, maxTokens: number | undefined): Record<string, number> {
  if (!maxTokens || maxTokens <= 0) return {};
  return { [c.provider === "openai-compatible" ? "max_tokens" : "max_completion_tokens"]: maxTokens };
}

export function toOpenAiMessages(system: string | undefined, messages: ChatMessage[]): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  const out: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = system ? [{ role: "system", content: system }] : [];
  for (const m of messages) {
    if (m.role === "user") {
      const images = (m.attachments ?? []).filter(isModelImage);
      if (images.length) {
        // OpenAI chat multimodal: content is an array of text + image_url parts.
        out.push({
          role: "user",
          content: [
            { type: "text", text: m.content ?? "" },
            ...images.map((a) => ({ type: "image_url" as const, image_url: { url: `data:${a.mimeType};base64,${a.data}` } })),
          ],
        });
      } else {
        out.push({ role: "user", content: m.content ?? "" });
      }
    } else if (m.role === "assistant") {
      out.push({
        role: "assistant",
        content: m.content ?? "",
        ...(m.toolCalls?.length
          ? {
              tool_calls: m.toolCalls.map((tc) => ({
                id: tc.id,
                type: "function" as const,
                function: { name: tc.function.name, arguments: tc.function.arguments },
              })),
            }
          : {}),
      });
    } else if (m.role === "tool" && m.toolCallId) {
      out.push({ role: "tool", tool_call_id: m.toolCallId, content: m.content ?? "" });
      // Chat Completions' tool-message content is text-only — there's no way to
      // attach an image to the tool_call_id result itself. Fall back to a
      // synthetic follow-up user turn carrying just the image(s), so the model
      // still sees them immediately after the tool result they belong to.
      const images = (m.attachments ?? []).filter(isModelImage);
      if (images.length) {
        out.push({
          role: "user",
          content: images.map((a) => ({ type: "image_url" as const, image_url: { url: `data:${a.mimeType};base64,${a.data}` } })),
        });
      }
    }
  }
  // Jinja chat templates on some local servers require ≥1 user message.
  if (!out.some((m) => m.role === "user")) {
    const insertAt = out.findIndex((m) => m.role === "assistant");
    out.splice(insertAt >= 0 ? insertAt : out.length, 0, { role: "user", content: "." });
  }
  return out;
}

export async function streamChatCompletions(c: ProviderConfig, body: AttemptBody, sink: DeltaSink, probe: TransportProbe): Promise<Attempt> {
  const client = openAIClient(c, probe);
  const messages = toOpenAiMessages(body.system, body.messages);
  // The continuation prefill: a trailing assistant message with the reply so
  // far, which the server continues (verified on llama.cpp, 2026-10-18).
  if (body.prefill?.text.trimEnd()) messages.push({ role: "assistant", content: body.prefill.text.trimEnd() });
  // Step 6: the provider body. Marked here because this IS the conversion —
  // the one place BOS's shape becomes this provider's (060 FR-001).
  await turnStep(body, "provider-conversion");
  const effort = applyReasoning(body.reasoningEffort, REASONING_CAPABILITY[c.provider]);
  const sampling = applySampling(body.sampling, SAMPLING_CAPABILITY[c.provider], effort.excluded);
  // Hoisted out of the create() call so the RECORD is the very object sent
  // (060 FR-013) — a record built anywhere else would describe the request
  // rather than be it.
  const sent = {
      model: body.model,
      messages,
      ...(body.tools.length
        ? {
            tools: body.tools.map((t) => ({
              type: "function" as const,
              function: { name: t.name, description: t.description, parameters: t.parameters },
            })),
          }
        : {}),
      ...(body.toolChoice ? { tool_choice: { type: "function" as const, function: { name: body.toolChoice.name } } } : {}),
      stream: true as const,
      // Usage on a STREAMING chat completion is opt-in for OpenAI proper (it
      // arrives on a final, choice-less chunk). Only sent for `openai`: some
      // OpenAI-COMPATIBLE servers reject unknown request fields outright, and
      // the ones that report usage do so unprompted — so asking would cost
      // compatibility for nothing (031-self-healing ADR-5).
      ...(c.provider === "openai" ? { stream_options: { include_usage: true } } : {}),
      ...tokenParam(c, body.maxTokens),
      // Only what THIS provider accepts, under its own wire names; the
      // rest is dropped by name and reported (060 FR-016, FR-019).
      ...sampling.body,
      // `reasoning_effort`, or nothing at all (065).
      ...effort.body,
  };
  await turnStep(body, "record-request", () => recordSent(c.provider, "chat-completions", { ...body, dropped: sampling.dropped }, sent));
  await turnStep(body, "stream");
  const stream = await client.chat.completions.create(sent, {
    signal: body.signal,
    ...(body.correlationId ? { headers: { "X-Correlation-Id": body.correlationId } } : {}),
  });

  let text = "";
  let reasoning = "";
  let usage: TokenUsage | undefined;
  let finish: string | null | undefined;
  let lastOutput: Attempt["lastOutput"] = "none";
  const byIndex = new Map<number, TurnToolCall>();
  // A server that sends no tool-call id gets one unique to this attempt, so two
  // steps' calls can never collide in the transcript.
  const fallbackId = `call-${randomUUID().slice(0, 8)}`;
  // The usage chunk comes AFTER the finish_reason chunk, so the loop reads on.
  for await (const chunk of stream) {
    usage = mergeTurnUsage(usage, toTokenUsage((chunk as { usage?: unknown }).usage));
    const choice = chunk.choices?.[0];
    if (choice?.finish_reason) finish = choice.finish_reason;
    const delta = choice?.delta as
      | { content?: string | null; reasoning_content?: string; tool_calls?: Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }> }
      | undefined;
    if (!delta) continue;
    if (delta.content) {
      text += delta.content;
      sink.text(delta.content);
      lastOutput = "text";
    }
    if (delta.reasoning_content) {
      reasoning += delta.reasoning_content;
      sink.reasoning(delta.reasoning_content);
      lastOutput = "reasoning";
    }
    for (const tc of delta.tool_calls ?? []) {
      let call = byIndex.get(tc.index);
      if (!call) {
        call = { id: tc.id || `${fallbackId}-${tc.index}`, name: "", arguments: "" };
        byIndex.set(tc.index, call);
      }
      if (tc.id) call.id = tc.id;
      if (tc.function?.name) call.name += tc.function.name;
      if (tc.function?.arguments) call.arguments += tc.function.arguments;
      lastOutput = "tool";
    }
  }
  const end: AttemptEnd = !finish ? "no-signal" : finish === "length" ? "length" : "complete";
  return {
    text,
    reasoning,
    toolCalls: [...byIndex.values()].filter((call) => call.name),
    ...(usage ? { usage } : {}),
    end,
    lastOutput,
    native: { api: "chat-completions" },
  };
}
