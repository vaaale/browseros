import "server-only";
import { randomUUID } from "crypto";
import type OpenAI from "openai";
import type { ProviderConfig } from "@/lib/agent/provider";
import type { ChatMessage } from "@/lib/assistant/messages";
import type { ToolDeclaration } from "@/lib/assistant/tools";
import { isModelImage } from "@/lib/assistant/messages";
import type { TurnToolCall } from "@/lib/assistant/agent-loop";
import { openAIClient } from "./transport";
import { mergeTurnUsage, toTokenUsage, type TokenUsage } from "./usage";
import type { Attempt, AttemptBody, AttemptEnd, DeltaSink, TransportProbe } from "./types";
import { recordSent } from "./record";
import { applySampling, SAMPLING_CAPABILITY } from "@/lib/agent/sampling";
import { applyReasoning, REASONING_CAPABILITY } from "@/lib/agent/reasoning";
import { turnStep } from "./turn-step";

// The OpenAI Responses API, streamed (spec 056): output_text / reasoning deltas
// surface live, function_call arguments accumulate per output item, and the
// terminal event carries the assembled output (native web search reads it).

// Every item names its `type` — `"message"` included. OpenAI accepts the
// `{ role, content }` shorthand; llama.cpp's Responses parser refuses it
// ("Cannot determine type of 'item'", measured 2026-11-15), and this one body
// builds both the model call and its token count (count.ts).
export function toResponsesInput(messages: ChatMessage[]): unknown[] {
  const input: unknown[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      const images = (m.attachments ?? []).filter(isModelImage);
      if (images.length) {
        input.push({
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: m.content ?? "" },
            ...images.map((a) => ({ type: "input_image", image_url: `data:${a.mimeType};base64,${a.data}` })),
          ],
        });
      } else {
        input.push({ type: "message", role: "user", content: m.content ?? "" });
      }
    } else if (m.role === "assistant") {
      if (m.content?.trim()) input.push({ type: "message", role: "assistant", content: m.content });
      for (const tc of m.toolCalls ?? []) {
        input.push({ type: "function_call", call_id: tc.id, name: tc.function.name, arguments: tc.function.arguments });
      }
    } else if (m.role === "tool" && m.toolCallId) {
      input.push({ type: "function_call_output", call_id: m.toolCallId, output: m.content ?? "" });
      // Same limitation as Chat Completions — function_call_output.output is
      // text-only, so an attached image rides a synthetic follow-up user turn.
      const images = (m.attachments ?? []).filter(isModelImage);
      if (images.length) {
        input.push({
          type: "message",
          role: "user",
          content: images.map((a) => ({ type: "input_image", image_url: `data:${a.mimeType};base64,${a.data}` })),
        });
      }
    }
  }
  return input;
}

/** BOS's function tools in the Responses API's shape — for the call and for
 *  counting it (count.ts), so the two cannot describe different tools. */
export function responsesTools(tools: ToolDeclaration[]) {
  return tools.map((t) => ({ type: "function" as const, name: t.name, description: t.description, parameters: t.parameters }));
}

export async function streamResponses(c: ProviderConfig, body: AttemptBody, sink: DeltaSink, probe: TransportProbe): Promise<Attempt> {
  const client = openAIClient(c, probe);
  const input = toResponsesInput(body.messages);
  // Unverified anywhere, which is why every `openai-responses` provider
  // defaults to 0 continuations (spec 056 FR-012).
  if (body.prefill?.text.trimEnd()) input.push({ type: "message", role: "assistant", content: body.prefill.text.trimEnd() });
  const tools = [
    ...responsesTools(body.tools),
    ...(body.nativeTools ?? []),
  ];
  // Step 6: the provider body. Marked here because this IS the conversion —
  // the one place BOS's shape becomes this provider's (060 FR-001).
  await turnStep(body, "provider-conversion");
  const effort = applyReasoning(body.reasoningEffort, REASONING_CAPABILITY[c.provider]);
  const sampling = applySampling(body.sampling, SAMPLING_CAPABILITY[c.provider], effort.excluded);
  // Hoisted so the record is the object sent, not a description of it (060).
  const sent = {
      model: body.model,
      ...(body.system ? { instructions: body.system } : {}),
      input: input as never,
      ...(tools.length ? { tools: tools as never } : {}),
      ...(body.toolChoice ? { tool_choice: { type: "function", name: body.toolChoice.name } } : {}),
      stream: true,
      ...(body.maxTokens && body.maxTokens > 0 ? { max_output_tokens: body.maxTokens } : {}),
      // Only what THIS provider accepts, under its own wire names; the
      // rest is dropped by name and reported (060 FR-016, FR-019).
      ...sampling.body,
      // `reasoning: { effort }`, or nothing at all (065).
      ...effort.body,
  };
  await turnStep(body, "record-request", () => recordSent(c.provider, "responses", { ...body, dropped: sampling.dropped }, sent));
  await turnStep(body, "stream");
  const stream = (await client.responses.create(sent as Parameters<typeof client.responses.create>[0], {
    signal: body.signal,
    ...(body.correlationId ? { headers: { "X-Correlation-Id": body.correlationId } } : {}),
  })) as unknown as AsyncIterable<OpenAI.Responses.ResponseStreamEvent>;

  let text = "";
  let reasoning = "";
  let usage: TokenUsage | undefined;
  let end: AttemptEnd = "no-signal";
  let output: Record<string, unknown>[] = [];
  let lastOutput: Attempt["lastOutput"] = "none";
  // function_call items keyed by output-item id; arguments accumulate across
  // delta events, finalized (authoritatively) on the matching done event.
  const fallbackId = `call-${randomUUID().slice(0, 8)}`;
  const openCalls = new Map<string, TurnToolCall>();
  const calls: TurnToolCall[] = [];
  for await (const ev of stream) {
    switch (ev.type) {
      // The terminal events: usage, the assembled output, and why it stopped.
      case "response.completed":
        end = "complete";
        usage = mergeTurnUsage(usage, toTokenUsage(ev.response?.usage));
        output = (ev.response?.output ?? []) as unknown as Record<string, unknown>[];
        break;
      case "response.incomplete":
        end = ev.response?.incomplete_details?.reason === "max_output_tokens" ? "length" : "complete";
        usage = mergeTurnUsage(usage, toTokenUsage(ev.response?.usage));
        output = (ev.response?.output ?? []) as unknown as Record<string, unknown>[];
        break;
      // The Responses stream reports provider failures as in-band events, NOT
      // as an HTTP error or a top-level `error` field — so the OpenAI SDK does
      // not throw on them (it only throws for `data.error` / an `error` SSE
      // event). Local servers use these for context-overflow, bad-model, etc.
      case "error":
        throw new Error(ev.message || "the model provider returned an error");
      case "response.failed":
        throw new Error(ev.response.error?.message || "the model provider reported a failed response");
      case "response.output_text.delta":
        text += ev.delta;
        sink.text(ev.delta);
        lastOutput = "text";
        break;
      // Some servers/models emit reasoning as a summary, others as raw text.
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta":
        reasoning += ev.delta;
        sink.reasoning(ev.delta);
        lastOutput = "reasoning";
        break;
      case "response.output_item.added":
        if (ev.item.type === "function_call") {
          const call: TurnToolCall = { id: ev.item.call_id || ev.item.id || `${fallbackId}-${calls.length}`, name: ev.item.name, arguments: "" };
          openCalls.set(ev.item.id ?? call.id, call);
          calls.push(call);
          lastOutput = "tool";
        }
        break;
      case "response.function_call_arguments.delta": {
        const call = openCalls.get(ev.item_id);
        if (call) call.arguments += ev.delta;
        lastOutput = "tool";
        break;
      }
      case "response.function_call_arguments.done": {
        const call = openCalls.get(ev.item_id);
        if (call) call.arguments = ev.arguments;
        break;
      }
    }
  }
  for (const call of calls) if (!call.arguments) call.arguments = "{}";
  return { text, reasoning, toolCalls: calls, ...(usage ? { usage } : {}), end, lastOutput, native: { api: "responses", output } };
}
