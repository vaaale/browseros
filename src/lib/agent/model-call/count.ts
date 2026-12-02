import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { ProviderConfig } from "@/lib/agent/provider";
import { familyOf, normalizeApiBase } from "@/lib/agent/provider-meta";
import type { ChatMessage } from "@/lib/assistant/messages";
import type { ToolDeclaration } from "@/lib/assistant/tools";
import { anthropicPlainClient, openAIPlainClient } from "./transport";
import { normaliseTranscript } from "./normalise";
import { toResponsesInput, responsesTools } from "./responses";
import { toAnthropicMessages, anthropicTools } from "./anthropic";
import { failure, type CallContext } from "./errors";

// Counting a request's tokens with the provider's STANDARD endpoint (022
// Amendment A, FR-021): OpenAI's `POST /v1/responses/input_tokens` for every
// OpenAI-family provider, Anthropic's `POST /v1/messages/count_tokens`. Both
// count the whole request — template framing, tools and images — without
// running the model, and llama.cpp implements both. No server-specific
// endpoint is used.
//
// It lives beside the adapters because it must convert the request EXACTLY as
// the model call does (the same normalisation, message and tool conversions):
// a count of a different request is worth nothing.

export interface CountRequest {
  system?: string;
  messages: ChatMessage[];
  tools?: ToolDeclaration[];
}

/** The endpoint answered 404: this provider does not count tokens. Not a
 *  failure — the caller measures with the estimator instead (Clarify Q1). */
export class CountingUnsupportedError extends Error {
  constructor(readonly endpoint: string) {
    super(`${endpoint} answered 404: this endpoint does not count tokens`);
    this.name = "CountingUnsupportedError";
  }
}

/** A 404 where counting was required (`tokenCounting: "on"`): the named
 *  count-failed failure, naming the endpoint and the 404 (FR-023). */
export function unsupportedAsFailure(c: ProviderConfig, err: CountingUnsupportedError): Error {
  const ctx: CallContext = { config: c, api: familyOf(c.provider) === "anthropic" ? "anthropic-messages" : "responses", endpoint: err.endpoint };
  return failure("count-failed", ctx, { cause: err });
}

/** The URL a count goes to, as the SDK builds it — for messages and logs. */
export function countingEndpoint(c: ProviderConfig): string {
  if (familyOf(c.provider) === "anthropic") return `${(c.baseUrl || "https://api.anthropic.com").replace(/\/+$/, "")}/v1/messages/count_tokens`;
  return `${c.baseUrl ? normalizeApiBase(c.baseUrl) : "https://api.openai.com/v1"}/responses/input_tokens`;
}

function isNotFound(e: unknown): boolean {
  return (e instanceof Anthropic.APIError || e instanceof OpenAI.APIError) && e.status === 404;
}

function isUserAbort(e: unknown, signal: AbortSignal | undefined): boolean {
  return !!signal?.aborted && (e instanceof Anthropic.APIUserAbortError || e instanceof OpenAI.APIUserAbortError || (e instanceof Error && e.name === "AbortError"));
}

/** The provider's own count of `req`'s input tokens, for the configured model.
 *
 *  Throws CountingUnsupportedError on a 404, rethrows a Stop as it came, and
 *  turns every other failure — unreachable, a 5xx, an error answer — into the
 *  named `count-failed` ModelCallError (FR-023). Never retries. */
export async function countRequestTokens(
  c: ProviderConfig,
  req: CountRequest,
  opts: { signal?: AbortSignal; correlationId?: string } = {},
): Promise<number> {
  const anthropic = familyOf(c.provider) === "anthropic";
  const endpoint = countingEndpoint(c);
  const ctx: CallContext = { config: c, api: anthropic ? "anthropic-messages" : "responses", correlationId: opts.correlationId, userSignal: opts.signal, endpoint };
  // The same refusal callModel makes: on the e2e rig an unconfigured provider
  // would send this to the vendor's public endpoint without credentials.
  if (process.env.BOS_E2E_SCRIPTED === "1" && !c.apiKey && !c.baseUrl) throw failure("e2e-unscripted", ctx);
  const messages = normaliseTranscript(req.messages);
  const tools = req.tools ?? [];
  const options = { signal: opts.signal, ...(opts.correlationId ? { headers: { "X-Correlation-Id": opts.correlationId } } : {}) };
  try {
    if (anthropic) {
      const counted = await anthropicPlainClient(c).messages.countTokens(
        {
          model: c.model,
          ...(req.system ? { system: [{ type: "text" as const, text: req.system }] } : {}),
          messages: toAnthropicMessages(messages),
          ...(tools.length ? { tools: anthropicTools(tools) } : {}),
        },
        options,
      );
      return counted.input_tokens;
    }
    const counted = await openAIPlainClient(c).responses.inputTokens.count(
      {
        model: c.model,
        ...(req.system ? { instructions: req.system } : {}),
        input: toResponsesInput(messages) as never,
        ...(tools.length ? { tools: responsesTools(tools) as never } : {}),
      },
      options,
    );
    return counted.input_tokens;
  } catch (e) {
    if (isNotFound(e)) throw new CountingUnsupportedError(endpoint);
    if (isUserAbort(e, opts.signal)) throw e;
    throw failure("count-failed", ctx, { cause: e });
  }
}
