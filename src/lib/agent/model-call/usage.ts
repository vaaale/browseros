// Token usage (031-self-healing ADR-5). Framework-free: the agent loop imports
// it too.
//
// BOS surfaces what its own model calls cost so features can budget against
// real numbers instead of estimates. Every provider reports usage in a
// different place and some (local inference servers, older proxies) never
// report it at all — so this is strictly best-effort: absent usage stays
// `undefined` and callers treat that as "unknown", never as zero.

/** Provider-reported token usage for ONE model call. Optional everywhere: some
 *  providers (and most local inference servers) never report it, so every
 *  consumer must tolerate `undefined` rather than assume 0. */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/** Sum two usages, treating `undefined` as "nothing reported" (not zero) — so
 *  a run where no call reported usage stays `undefined` instead of becoming a
 *  misleading 0. */
export function addUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined {
  if (!a) return b;
  if (!b) return a;
  const cacheRead = (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0);
  const cacheWrite = (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0);
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    ...(cacheRead ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite ? { cacheWriteTokens: cacheWrite } : {}),
  };
}

/** Normalize any `{input_tokens|prompt_tokens, output_tokens|completion_tokens}`
 *  shaped object into a TokenUsage, or undefined when neither field is a
 *  finite number (an all-zero/garbage body is not "usage"). */
export function toTokenUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const num = (...keys: string[]): number | undefined => {
    for (const k of keys) {
      const v = u[k];
      if (typeof v === "number" && Number.isFinite(v)) return v;
    }
    return undefined;
  };
  // Anthropic reports the cache counters flat; every OpenAI-compatible server
  // nests them under `prompt_tokens_details` (the Responses API uses
  // `input_tokens_details`). Reading only the flat form meant BOS never saw a
  // cache hit on the OpenAI path, so "prompt caching does nothing" could not be
  // distinguished from "prompt caching is not being measured".
  const details = (u.prompt_tokens_details ?? u.input_tokens_details) as Record<string, unknown> | undefined;
  const nested = (key: string): number | undefined => {
    if (!details || typeof details !== "object") return undefined;
    const v = details[key];
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
  };

  const inputTokens = num("input_tokens", "prompt_tokens");
  const outputTokens = num("output_tokens", "completion_tokens");
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  const cacheRead = num("cache_read_input_tokens", "cached_tokens") ?? nested("cached_tokens");
  const cacheWrite = num("cache_creation_input_tokens") ?? nested("cache_creation_tokens");
  // A reported ZERO is signal — it means the provider answered and it was a
  // miss. Only an absent field is "unknown", so test for undefined, not truth.
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
  };
}

/** Merge a later usage report over an earlier one for the SAME call. Anthropic
 *  splits it: `message_start` carries the input/cache counts and a partial
 *  output count, `message_delta` carries the final output count. Taking the max
 *  per field means neither report can regress the other. */
export function mergeTurnUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined {
  if (!a) return b;
  if (!b) return a;
  // Same undefined-vs-zero rule as toTokenUsage: a side that reported 0 knows
  // something a side that reported nothing does not, so the key survives.
  const readKnown = a.cacheReadTokens !== undefined || b.cacheReadTokens !== undefined;
  const writeKnown = a.cacheWriteTokens !== undefined || b.cacheWriteTokens !== undefined;
  const cacheRead = Math.max(a.cacheReadTokens ?? 0, b.cacheReadTokens ?? 0);
  const cacheWrite = Math.max(a.cacheWriteTokens ?? 0, b.cacheWriteTokens ?? 0);
  return {
    inputTokens: Math.max(a.inputTokens, b.inputTokens),
    outputTokens: Math.max(a.outputTokens, b.outputTokens),
    ...(readKnown ? { cacheReadTokens: cacheRead } : {}),
    ...(writeKnown ? { cacheWriteTokens: cacheWrite } : {}),
  };
}

/** Exported for unit tests (tests/self-heal/usage-surface.test.ts) — the
 *  per-provider extraction is the part most likely to silently drift when a
 *  provider changes its stream shape. */
export const _usageInternals = { toTokenUsage, mergeTurnUsage };
