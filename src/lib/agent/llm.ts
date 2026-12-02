import "server-only";
import { callModel } from "./model-call";
import { newMessageId, type ChatMessage } from "@/lib/assistant/messages";
import type { ToolDeclaration } from "@/lib/assistant/tools";
import { parseJsonOrUndefined } from "@/lib/safe-parse";
import type { ReasoningEffort } from "./reasoning";

// Background model calls — titles, compaction summaries, skill improve, the
// provider test (complete), the memory loops and self-improve (runToolLoop).
// Both are thin callers of the one streaming model call (spec 056,
// src/lib/agent/model-call/): a prompt in, an answer out — no conversation, no
// compaction. Embeddings are not generation: BOS's one embeddings call is
// `embedTexts` in src/lib/agent/embeddings/ (065), with its own client.

export interface LlmTool {
  description?: string;
  /** JSON Schema for the tool input (accepted by both Anthropic and OpenAI). */
  parameters: Record<string, unknown>;
  execute: (input: Record<string, unknown>) => Promise<string>;
}

export interface ToolLoopResult {
  text: string;
  steps: number;
  toolCalls: { tool: string; input: unknown }[];
}

export type ToolEvent = { tool: string; input: unknown };

const MAX_STEPS = 8;

function userTurn(prompt: string): ChatMessage {
  return { id: newMessageId(), role: "user", content: prompt };
}

/** A single, non-tool completion: the answer text. A reply cut at the output
 *  budget is continued; an answer of reasoning only, a cut stream or a server
 *  that does not stream is a named error (src/lib/agent/model-call/errors.ts). */
export async function complete(opts: {
  system?: string;
  prompt: string;
  maxTokens?: number;
  correlationId?: string;
  /** Overrides the provider's default reasoning effort for this one call
   *  (065). Settings → Test connection uses it to ask the same question
   *  twice — with the level, and with `"none"` — so a refusal can be
   *  attributed to the reasoning parameter rather than guessed at. */
  reasoningEffort?: ReasoningEffort;
}): Promise<string> {
  const result = await callModel({
    system: opts.system,
    messages: [userTurn(opts.prompt)],
    maxTokens: opts.maxTokens,
    correlationId: opts.correlationId,
    ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
  });
  return result.text;
}

function isVisible(id: string, hiddenIds: Set<string> | undefined, revealed: Set<string>): boolean {
  return !hiddenIds || !hiddenIds.has(id) || revealed.has(id);
}

/** Provider-agnostic bounded tool-use loop — one loop for every provider API,
 *  over BOS's own transcript shape.
 *
 *  Deferred-tool discovery (025): callers may pass `hiddenIds` (tools to hide
 *  from the model's initial visible schema) and `revealed` (a mutable set the
 *  loop reads each iteration — a `find_tools` execution can push ids into it
 *  so they become callable in the next step). The executor still resolves the
 *  full tool map by name, so a revealed tool works even if the model already
 *  had the schema; hidden-but-not-revealed calls fall through to the "unknown
 *  tool" branch, which is fine (the model was never told they existed).
 *
 *  A tool call whose arguments are not a JSON object is NOT executed: the model
 *  is told so in-band, rather than the tool running with `{}`. */
export async function runToolLoop(opts: {
  system: string;
  prompt: string;
  tools: Record<string, LlmTool>;
  maxSteps?: number;
  onEvent?: (e: ToolEvent) => void;
  hiddenIds?: Set<string>;
  revealed?: Set<string>;
  /** Sent as X-Correlation-Id on every LLM call in this loop, when the caller
   *  has an identifier worth tracing by (conversationId, runId, ...). */
  correlationId?: string;
}): Promise<ToolLoopResult> {
  const maxSteps = opts.maxSteps ?? MAX_STEPS;
  const revealed = opts.revealed ?? new Set<string>();
  const messages: ChatMessage[] = [userTurn(opts.prompt)];
  const toolCalls: ToolLoopResult["toolCalls"] = [];

  for (let step = 0; step < maxSteps; step++) {
    // Rebuilt per step so tools revealed by the previous step's find_tools
    // call become callable next.
    const tools: ToolDeclaration[] = Object.entries(opts.tools)
      .filter(([name]) => isVisible(name, opts.hiddenIds, revealed))
      .map(([name, t]) => ({ name, description: t.description ?? "", parameters: t.parameters }));
    const result = await callModel({ system: opts.system, messages, tools, cacheSystem: true, correlationId: opts.correlationId });
    if (result.toolCalls.length === 0) return { text: result.text.trim(), steps: step + 1, toolCalls };

    messages.push({
      id: newMessageId(),
      role: "assistant",
      content: result.text,
      toolCalls: result.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } })),
    });
    for (const call of result.toolCalls) {
      const parsed = parseJsonOrUndefined(call.arguments || "{}");
      let out: string;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        out = `Error: ${call.name}: the arguments are not valid JSON`;
      } else {
        const input = parsed as Record<string, unknown>;
        opts.onEvent?.({ tool: call.name, input });
        const tool = opts.tools[call.name];
        try {
          out = tool ? await tool.execute(input) : `Unknown tool: ${call.name}`;
        } catch (e) {
          // In-band, as every tool failure is: the model sees it and can react.
          out = `Error: ${(e as Error).message}`;
        }
        toolCalls.push({ tool: call.name, input });
      }
      messages.push({ id: newMessageId(), role: "tool", content: out, toolCallId: call.id });
    }
  }
  return {
    text: `Reached the step limit (${maxSteps} steps) before finishing. Partial changes may already be applied — review what was done and delegate a focused follow-up to continue, rather than restarting from scratch.`,
    steps: maxSteps,
    toolCalls,
  };
}
