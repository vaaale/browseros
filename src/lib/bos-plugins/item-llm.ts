import "server-only";
import { callModel } from "@/lib/agent/model-call";
import { getProviderConfig } from "@/lib/agent/provider";
import type { Sampling } from "@/lib/agent/sampling";
import type { ModelRequestRecord } from "@/lib/agent/model-call/record";

// `sdk.llm` — one model call for an item (060 FR-024).
//
// A BINDING over the one model call, never a second way to reach a provider:
// `callModel` is still where the request is built, streamed and judged, so an
// item's call obeys the same sampling filter, the same continuation rules and
// the same streaming requirement as BOS's own.
//
// It does NOT select a model. BOS's LLM server keeps one model resident and
// serves it with a small parallel budget; a request naming another model makes
// the server evict the chat model mid-stream, so a user watching a reply
// appear sees it stop. An item asking for "a cheaper model for this summary"
// is asking for exactly that failure, which is why the parameter does not
// exist rather than being documented as discouraged (ADR-7).

export interface ItemCompletion {
  text: string;
  /** What was actually sent, so an item can show or log its own call
   *  (060 FR-013). The same record BOS's observers receive. */
  request?: ModelRequestRecord;
  /** Sampling parameters this provider does not accept, by name. Empty rather
   *  than absent: an item that asked for `top_k` against a server that has no
   *  such thing should see WHY nothing changed (FR-019). */
  dropped: string[];
}

export interface ItemLlm {
  complete(opts: { prompt: string; system?: string; maxTokens?: number; sampling?: Sampling; signal?: AbortSignal }): Promise<ItemCompletion>;
}

/** No provider configured. Named, because "the model said nothing" and "there
 *  is no model" are different problems and an item can only report the one it
 *  is told about. */
export class NoProviderConfiguredError extends Error {
  constructor(itemId: string) {
    super(`item ${JSON.stringify(itemId)} asked for a model call, but BOS has no provider configured (Settings → AI Provider)`);
    this.name = "NoProviderConfiguredError";
  }
}

export function makeItemLlm(itemId: string): ItemLlm {
  return {
    complete: async (opts) => {
      if (!opts || typeof opts.prompt !== "string" || !opts.prompt.trim()) {
        throw new Error(`item ${JSON.stringify(itemId)}: llm.complete needs a prompt`);
      }
      // Checked HERE rather than left to the transport. With no provider the
      // clients send the api key "MISSING" and the call leaves the machine —
      // so the honest answer to "no provider" is a named rejection, not a
      // request to whatever host the defaults point at (AGENTS.md §1.2).
      const c = await getProviderConfig();
      if (!c.apiKey && !c.baseUrl) throw new NoProviderConfiguredError(itemId);

      let request: ModelRequestRecord | undefined;
      const result = await callModel({
        ...(opts.system ? { system: opts.system } : {}),
        messages: [{ id: `item-${itemId}`, role: "user", content: opts.prompt }],
        ...(opts.maxTokens ? { maxTokens: opts.maxTokens } : {}),
        ...(opts.sampling ? { sampling: opts.sampling } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
        correlationId: `item:${itemId}`,
        recorder: {
          request: async (r) => void (request = r),
          response: async () => {},
        },
      });

      return { text: result.text, ...(request ? { request } : {}), dropped: request?.dropped ?? [] };
    },
  };
}
