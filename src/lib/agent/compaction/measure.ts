import "server-only";
import { createHash } from "crypto";
import type { ProviderConfig } from "@/lib/agent/provider";
import { countRequestTokens, countingEndpoint, CountingUnsupportedError, unsupportedAsFailure, type CountRequest } from "@/lib/agent/model-call/count";
import { logger } from "@/lib/logging";
import { estimateChatTokens, estimateToolsTokens } from "./estimate";

// How compaction measures a request (022 Amendment A): the policy around the
// provider's count (model-call/count.ts) — what Clarify decided.
//
//   auto (absent)  count; a 404 records "unsupported" for this provider, base
//                  URL and model, logs it once, and estimates from then on
//   on             count; a 404 fails by name like any other failure (Q2)
//   off            never ask
//
// State is in memory only (FR-031): support per provider/base URL/model, and
// the counts of the last few requests, so an identical request — the verify of
// a turn compaction left unchanged — is not counted twice. A restart forgets
// both; the first turn asks again with one request.

export type Measure =
  | { kind: "counted"; ratio: number; counted: number; estimated: number }
  | { kind: "estimated"; reason: "off" | "unsupported" | "small"; estimated: number };

type Support = "supported" | "unsupported";

const support = new Map<string, Support>();
const counts = new Map<string, number>();
/** Enough for the requests of the few runs in flight at once; oldest first out. */
const MAX_COUNTS = 64;

function providerKey(c: ProviderConfig): string {
  return `${c.provider}|${c.baseUrl ?? ""}|${c.model}`;
}

function requestKey(c: ProviderConfig, req: CountRequest): string {
  return createHash("sha256").update(providerKey(c)).update("\u0000").update(JSON.stringify([req.system ?? "", req.messages, req.tools ?? []])).digest("hex");
}

/** What is known about this provider's counting, for Settings → AI Provider. */
export function countingSupport(c: ProviderConfig): Support | "unknown" {
  return support.get(providerKey(c)) ?? "unknown";
}

/** Record what a Test connection learned (the settings route). */
export function recordCountingSupport(c: ProviderConfig, s: Support): void {
  support.set(providerKey(c), s);
}

/** The estimator's figure for a whole request — the denominator of the ratio. */
export function estimateRequest(req: CountRequest): number {
  return estimateChatTokens(req.system ?? "", req.messages) + estimateToolsTokens(req.tools ?? []);
}

/** The provider's count of `req`, or undefined when this provider is not
 *  counted (off, or a 404 under auto). Throws the named count-failed failure
 *  for anything else, and for a 404 under `on`. */
export async function countIfSupported(c: ProviderConfig, req: CountRequest, opts: { signal?: AbortSignal; correlationId?: string } = {}): Promise<number | undefined> {
  const mode = c.tokenCounting ?? "auto";
  if (mode === "off") return undefined;
  const pKey = providerKey(c);
  if (mode === "auto" && support.get(pKey) === "unsupported") return undefined;
  const rKey = requestKey(c, req);
  const known = counts.get(rKey);
  if (known !== undefined) return known;
  let tokens: number;
  try {
    tokens = await countRequestTokens(c, req, opts);
  } catch (err) {
    if (!(err instanceof CountingUnsupportedError)) throw err;
    if (mode === "on") throw unsupportedAsFailure(c, err);
    support.set(pKey, "unsupported");
    logger().warn("compaction", "the provider does not count tokens — estimating from now on", {
      provider: c.provider,
      model: c.model,
      endpoint: countingEndpoint(c),
    });
    return undefined;
  }
  support.set(pKey, "supported");
  counts.set(rKey, tokens);
  if (counts.size > MAX_COUNTS) counts.delete(counts.keys().next().value as string);
  return tokens;
}

/** Count `req` — or say why it was estimated. A request whose estimate, even
 *  doubled (the worst measured error is ~1.8x low), is under `thresholdTokens`
 *  cannot reach it and is not counted (FR-028). */
export async function measureRequest(
  c: ProviderConfig,
  req: CountRequest,
  opts: { thresholdTokens: number; signal?: AbortSignal; correlationId?: string },
): Promise<Measure> {
  const estimated = estimateRequest(req);
  if ((c.tokenCounting ?? "auto") === "off") return { kind: "estimated", reason: "off", estimated };
  if (estimated * 2 < opts.thresholdTokens) return { kind: "estimated", reason: "small", estimated };
  const counted = await countIfSupported(c, req, opts);
  if (counted === undefined) return { kind: "estimated", reason: "unsupported", estimated };
  return { kind: "counted", ratio: counted / Math.max(1, estimated), counted, estimated };
}

/** How a conversation's last turn was measured — for `GET /api/compaction`
 *  (FR-030). In memory, like the rest of this module's state. */
export type MeasureRecord =
  | { measure: "counted"; ratio: number; countedBefore: number; countedAfter: number; inputBudget: number }
  | { measure: "estimated"; reason: "off" | "unsupported" | "small"; estimated: number };

const lastMeasures = new Map<string, MeasureRecord & { at: number }>();
const MAX_REMEMBERED = 256;

export function rememberMeasure(conversationId: string, record: MeasureRecord): void {
  lastMeasures.delete(conversationId);
  lastMeasures.set(conversationId, { ...record, at: Date.now() });
  if (lastMeasures.size > MAX_REMEMBERED) lastMeasures.delete(lastMeasures.keys().next().value as string);
}

export function lastMeasure(conversationId: string): (MeasureRecord & { at: number }) | undefined {
  return lastMeasures.get(conversationId);
}

/** Tests only: forget everything this module has learned. */
export function _resetCountingStateForTests(): void {
  support.clear();
  counts.clear();
  lastMeasures.clear();
}
