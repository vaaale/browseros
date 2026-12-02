import "server-only";
import OpenAI from "openai";
import { getProviderConfig, resolveEmbeddingConfig } from "@/lib/agent/provider";
import { normalizeApiBase } from "@/lib/agent/provider-meta";
import { logger } from "@/lib/logging";
import { EmbeddingsNotConfiguredError, EmbeddingsRequestError } from "./errors";

// BOS's ONE embeddings call (065 FR-003, SC-003). Memory search, the provider
// test and every item's `sdk.embeddings` reach the provider through
// `embedTexts`, and nothing else in src/ calls an embeddings endpoint.
//
// Not the streaming model-call core (design D-2): an embeddings request is one
// JSON answer, not a generation — no SSE, no budgets, no continuations. So it
// keeps its own `openai` client, here and only here (tests/agent/
// one-model-path.test.ts).
//
// The contract (design §3):
//   - it THROWS, typed — EmbeddingsNotConfiguredError or EmbeddingsRequestError
//     with the provider's own reason — and never answers a plausible empty
//     value for a failure (D-1). A caller that wants to degrade (memory search)
//     decides so at its own call site, on these two classes;
//   - any number of texts, sent EMBEDDING_BATCH_SIZE per request, in order, one
//     request at a time: the LLM host keeps one model resident with a parallel
//     budget of two (G-5), and parallel batches would take both slots from the
//     chat model (D-3);
//   - what the provider answered is validated — count, position, numbers, one
//     dimension for the whole call — so a short or reordered answer is an
//     error, never a misaligned list; a failing batch fails the call, and no
//     partial result is returned;
//   - an abort rejects with the signal's own reason, unwrapped, and no later
//     batch is sent;
//   - one log line per call (FR-006), never the texts.

export { EmbeddingsNotConfiguredError, EmbeddingsRequestError } from "./errors";

/** Texts per provider request (C-3). */
export const EMBEDDING_BATCH_SIZE = 64;
/** Per request, unless the caller bounds it (Q-1): on the one-model host the
 *  first request pays for loading the embeddings model. */
export const EMBEDDING_REQUEST_TIMEOUT_MS = 60_000;

export interface EmbeddingResult {
  /** One per input text, in input order. */
  vectors: number[][];
  /** The CONFIGURED embedding model id (D-4) — what a stored vector is keyed
   *  by, and what the user changes in Settings. */
  model: string;
  /** The vectors' length; 0 for an empty result (Q-2). */
  dimensions: number;
}

export interface EmbedOptions {
  /** Who is asking — "item:<id>", "memory:<agentId>", "provider-test". Logged,
   *  and sent as X-Correlation-Id. */
  caller: string;
  signal?: AbortSignal;
  /** Per request. Default EMBEDDING_REQUEST_TIMEOUT_MS. */
  timeoutMs?: number;
}

/** One provider request, as the transport sends it. */
export interface EmbeddingsWireRequest {
  baseUrl?: string;
  apiKey?: string;
  model: string;
  input: string[];
  caller: string;
  signal?: AbortSignal;
  timeoutMs: number;
}

/** Sends one request and answers the provider's raw JSON body. Throws the
 *  `openai` SDK's errors, which `embedTexts` names. */
export type EmbeddingsTransport = (req: EmbeddingsWireRequest) => Promise<unknown>;

const openaiTransport: EmbeddingsTransport = async (req) => {
  // A client per call: the configuration is read per call, so a change in
  // Settings applies to the next call without a restart.
  const client = new OpenAI({
    apiKey: req.apiKey || "local",
    baseURL: req.baseUrl ? normalizeApiBase(req.baseUrl) : undefined,
    maxRetries: 0,
  });
  // `encoding_format: "float"` explicitly (design fact 4): left out, the SDK
  // asks for base64 and decodes whatever comes back with Buffer.from — a server
  // that ignores the field and answers floats gets a wrong vector, silently.
  return client.embeddings.create(
    { model: req.model, input: req.input, encoding_format: "float" },
    { signal: req.signal, timeout: req.timeoutMs, headers: { "X-Correlation-Id": req.caller } },
  );
};

let transport: EmbeddingsTransport = openaiTransport;

/** The seam (FR-007): replaces ONLY the wire call — config resolution,
 *  batching, validation, errors and the log stay real. `null` restores it. */
export function _setEmbeddingsTransportForTests(fn: EmbeddingsTransport | null): void {
  transport = fn ?? openaiTransport;
}

/** The configured embeddings endpoint, or EmbeddingsNotConfiguredError. Wraps
 *  `resolveEmbeddingConfig` (unchanged), and also refuses a model with neither
 *  a base URL nor a key (Q-5): that would go to the SDK's default host with
 *  the key "local". */
export async function resolveEmbeddingEndpoint(): Promise<{ baseUrl?: string; apiKey?: string; model: string }> {
  const config = await getProviderConfig();
  const r = resolveEmbeddingConfig(config);
  if (!r.model) throw new EmbeddingsNotConfiguredError("no-model");
  // With a model, `enabled` is false for exactly one reason: an Anthropic
  // provider with no embeddings base URL of its own to send to.
  if (!r.enabled) throw new EmbeddingsNotConfiguredError("anthropic-fallback");
  if (!r.baseUrl && !r.apiKey) throw new EmbeddingsNotConfiguredError("no-endpoint");
  return { baseUrl: r.baseUrl, apiKey: r.apiKey, model: r.model };
}

function checkInput(texts: readonly string[]): void {
  if (!Array.isArray(texts)) throw new TypeError(`embeddings: texts must be an array of strings (got ${typeof texts})`);
  texts.forEach((t, i) => {
    if (typeof t !== "string") throw new TypeError(`embeddings: texts[${i}] is not a string (got ${t === null ? "null" : typeof t})`);
  });
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

/** The SDK's failure, named — or, when it is not a provider failure, as is. */
function named(err: unknown, batch: { index: number; of: number }, timeoutMs: number): unknown {
  const at = `(batch ${batch.index} of ${batch.of})`;
  if (err instanceof OpenAI.APIConnectionTimeoutError) {
    return new EmbeddingsRequestError("timeout", `the embeddings request timed out after ${timeoutMs} ms ${at}`, batch, { cause: err });
  }
  if (err instanceof OpenAI.APIConnectionError) {
    const cause = (err as { cause?: unknown }).cause;
    const why = cause instanceof Error ? `${err.message} ${cause.message}` : err.message;
    return new EmbeddingsRequestError("unreachable", `the embeddings endpoint is unreachable: ${why} ${at}`, batch, { cause: err });
  }
  if (err instanceof OpenAI.APIError && err.status !== undefined) {
    return new EmbeddingsRequestError("http", `the embeddings endpoint answered ${err.message} ${at}`, batch, { status: err.status, cause: err });
  }
  return err;
}

const malformed = (why: string, batch: { index: number; of: number }) =>
  new EmbeddingsRequestError("malformed", `the embeddings endpoint ${why} (batch ${batch.index} of ${batch.of})`, batch);

/** One batch's answer, validated. `offset` is the batch's first input's index
 *  in the whole call, so a breach names the caller's own index. */
function vectorsOf(body: unknown, count: number, offset: number, batch: { index: number; of: number }, dims: { n?: number }): number[][] {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) throw malformed("answered no data list", batch);
  if (data.length !== count) throw malformed(`answered ${data.length} vectors for ${count} inputs`, batch);
  return data.map((item, i) => {
    const at = offset + i;
    const entry = item as { index?: unknown; embedding?: unknown } | null;
    if (entry?.index !== undefined && entry.index !== i) {
      throw malformed(`answered index ${String(entry.index)} at position ${i} (input ${at}) — out of order`, batch);
    }
    const v = entry?.embedding;
    if (!Array.isArray(v) || v.length === 0) {
      throw malformed(`answered ${typeof v === "string" ? "a string" : "no vector"} for input ${at}, not an array of numbers`, batch);
    }
    if (!v.every((x) => typeof x === "number" && Number.isFinite(x))) throw malformed(`answered a non-finite number for input ${at}`, batch);
    if (dims.n === undefined) dims.n = v.length;
    else if (v.length !== dims.n) throw malformed(`answered a ${v.length}-dimension vector for input ${at}, after ${dims.n}-dimension ones`, batch);
    return v as number[];
  });
}

type Outcome = "ok" | "failed" | "aborted" | "not-configured";

/** Embed `texts` with BOS's configured embeddings model. */
export async function embedTexts(texts: readonly string[], opts: EmbedOptions): Promise<EmbeddingResult> {
  checkInput(texts);
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? EMBEDDING_REQUEST_TIMEOUT_MS;
  const batches = Math.ceil(texts.length / EMBEDDING_BATCH_SIZE);
  /** What the call's log line reports, as far as the call got. */
  const known: { model?: string; dimensions?: number } = {};
  const log = (outcome: Outcome, err?: unknown) => {
    const data = { caller: opts.caller, ...known, count: texts.length, batches, durationMs: Date.now() - started, outcome };
    const msg = `embeddings ${outcome} for ${opts.caller}`;
    if (outcome === "failed") {
      const e = err as Error;
      logger().log({ level: "warn", component: "agent.embeddings", msg: `${msg}: ${e.message}`, data, err: { message: e.message, stack: e.stack } });
    } else if (outcome === "not-configured") logger().debug("agent.embeddings", msg, data);
    else logger().info("agent.embeddings", msg, data);
  };

  let endpoint: Awaited<ReturnType<typeof resolveEmbeddingEndpoint>>;
  try {
    // Read once per call: a call never mixes models.
    endpoint = await resolveEmbeddingEndpoint();
  } catch (err) {
    log(err instanceof EmbeddingsNotConfiguredError ? "not-configured" : "failed", err);
    throw err;
  }
  known.model = endpoint.model;

  const vectors: number[][] = [];
  const dims: { n?: number } = {};
  try {
    for (let b = 0; b < batches; b++) {
      if (opts.signal?.aborted) throw abortReason(opts.signal);
      const batch = { index: b + 1, of: batches };
      const input = texts.slice(b * EMBEDDING_BATCH_SIZE, (b + 1) * EMBEDDING_BATCH_SIZE);
      let body: unknown;
      try {
        body = await transport({ ...endpoint, input, caller: opts.caller, signal: opts.signal, timeoutMs });
      } catch (err) {
        if (opts.signal?.aborted) throw abortReason(opts.signal);
        throw named(err, batch, timeoutMs);
      }
      vectors.push(...vectorsOf(body, input.length, b * EMBEDDING_BATCH_SIZE, batch, dims));
    }
  } catch (err) {
    log(opts.signal?.aborted ? "aborted" : "failed", err);
    throw err;
  }
  known.dimensions = dims.n ?? 0;
  log("ok");
  return { vectors, model: endpoint.model, dimensions: known.dimensions };
}
