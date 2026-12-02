import "server-only";
import { embedTexts, type EmbeddingResult } from "@/lib/agent/embeddings";
import { ItemUseRefusedError } from "./refusal";
import type { PluginUse } from "./types";

// `sdk.embeddings` — an item embeds with BOS's configured embeddings model
// (065 FR-001; design §5.2).
//
// A BINDING over the one embeddings call, never a second way to a provider:
// `embedTexts` is where the request is batched, validated, named and logged.
// Bound to the item — its id is the call's `caller`, logged and sent as
// X-Correlation-Id — and gated on the item's own declaration, checked per call
// so the refusal names the call.
//
// No model parameter, for the reason `sdk.llm` has none (060 ADR-7): one model
// is resident on the LLM host, and a request for another evicts it. Vectors are
// the item's to keep (`sdk.data`, FR-008), with `model` and `dimensions`.

export type { EmbeddingResult };

export interface ItemEmbeddings {
  /** One vector per text, in order. Rejects with EmbeddingsNotConfiguredError,
   *  EmbeddingsRequestError (`kind`, `status`, `batch`) or ItemUseRefusedError —
   *  told apart by `err.name` — or with the signal's AbortError. */
  embed(texts: readonly string[], opts?: { signal?: AbortSignal }): Promise<EmbeddingResult>;
}

export function makeItemEmbeddings(itemId: string, uses: readonly PluginUse[]): ItemEmbeddings {
  return {
    embed: async (texts, opts = {}) => {
      if (!uses.includes("embeddings")) {
        throw new ItemUseRefusedError(
          `plugin ${JSON.stringify(itemId)} may not use embeddings: its plugin/bos-plugin.json does not declare "uses": ["embeddings"]`,
        );
      }
      return embedTexts(texts, { caller: `item:${itemId}`, ...(opts.signal ? { signal: opts.signal } : {}) });
    },
  };
}
