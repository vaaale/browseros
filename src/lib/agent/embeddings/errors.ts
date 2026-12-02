// Named failures of an embeddings call (065) — the one place for their wording,
// as model-call/errors.ts is for generation. A caller tells "not configured"
// from "the request failed" by class (in BOS) or by `name` (in an item's
// CommonJS plugin, which cannot `instanceof` BOS's classes). An abort is
// neither: it comes back as the signal's own reason.

/** Where the user turns embeddings on. Every "not configured" names it. */
export const EMBEDDINGS_SETTING = "Settings → AI Provider → Embeddings → Model";

export type EmbeddingsNotConfiguredReason = "no-model" | "anthropic-fallback" | "no-endpoint";

const NOT_CONFIGURED: Record<EmbeddingsNotConfiguredReason, string> = {
  "no-model": `embeddings are not configured: no embedding model is set (${EMBEDDINGS_SETTING})`,
  "anthropic-fallback":
    `embeddings are not configured: the provider is Anthropic, which has no embeddings endpoint, and no separate embeddings base URL is set (${EMBEDDINGS_SETTING})`,
  "no-endpoint":
    `embeddings are not configured: an embedding model is set, but neither a base URL nor an API key — there is no endpoint to send it to (${EMBEDDINGS_SETTING})`,
};

export class EmbeddingsNotConfiguredError extends Error {
  constructor(readonly reason: EmbeddingsNotConfiguredReason) {
    super(NOT_CONFIGURED[reason]);
    this.name = "EmbeddingsNotConfiguredError";
  }
}

export type EmbeddingsRequestErrorKind = "http" | "unreachable" | "timeout" | "malformed";

/** The provider failed: what it said, or what went wrong with what it said.
 *  `batch` is 1-based for the message's sake (`batch 2 of 3`). Never carries
 *  the texts. */
export class EmbeddingsRequestError extends Error {
  readonly status?: number;
  constructor(
    readonly kind: EmbeddingsRequestErrorKind,
    message: string,
    readonly batch: { index: number; of: number },
    opts: { status?: number; cause?: unknown } = {},
  ) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "EmbeddingsRequestError";
    if (opts.status !== undefined) this.status = opts.status;
  }
}
