import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { dataDir } from "@/os/data-dir";
import { writeFileAtomic } from "@/os/atomic-write";
import { readJsonFile } from "@/os/json-file";
import { secretValuesChanged } from "@/lib/config/secret-values";
import { familyOf, isTokenCountingMode, PROVIDERS, type ProviderType, type TokenCountingMode } from "./provider-meta";
import type { Sampling } from "@/lib/agent/sampling";
import { isReasoningEffort, type ReasoningEffort } from "@/lib/agent/reasoning";

/** Resolved per call — never at module load (see bos-lint/no-module-scope-data-path). */
const file = () => path.join(dataDir(), "provider.json");

export const DEFAULT_MAX_TOKENS = 65535;

/** Embedding endpoint config (028-memory-curation-retrieval, T3/FR-009). Every
 *  field independently falls back per-field (empty ⇒ use the LLM provider's
 *  value) — see resolveEmbeddingConfig. */
export interface EmbeddingConfig {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
}

export interface ProviderConfig {
  provider: ProviderType;
  apiKey?: string;
  baseUrl?: string;
  model: string;
  /** Max tokens the model may generate per response. Omit to let the provider use its own default. */
  maxTokens?: number;
  /** Context window (max input tokens) used for trimming. Optional. */
  maxInputTokens?: number;
  /** How many times a reply cut at the output budget is continued (spec 056).
   *  Absent = the endpoint's default (`resolveMaxContinuations`). */
  maxContinuations?: number;
  /** Sampling defaults for every call to this provider (060 FR-016/FR-018).
   *  The LOWEST precedence: a `runOptions` provider's values beat these, and
   *  the run body beats both. Its `extended` entries are what the user
   *  DECLARED this server accepts — BOS cannot know whether llama.cpp, vLLM
   *  or a stricter gateway is behind a base URL. */
  sampling?: Sampling;
  /** How hard the model thinks before answering, for every call to this
   *  provider (065 FR-001/FR-003). The LOWEST precedence: a conversation's
   *  own override beats it (`resolveReasoningEffort`). Absent — and `"none"`
   *  — mean no reasoning field is sent at all.
   *
   *  Global on purpose (Clarify): it lives here rather than per provider
   *  type, so switching provider in Settings preserves the choice even when
   *  the new one may not support it. */
  reasoningEffort?: ReasoningEffort;
  /** How compaction measures a request (022 Amendment A). Absent = `auto`. */
  tokenCounting?: TokenCountingMode;
  embeddings?: EmbeddingConfig;
}

/** A patch: `maxContinuations` and `reasoningEffort` arrive raw from the route
 *  and are judged here — a valid value stores, `null` clears, anything else is
 *  refused. */
export type ProviderConfigPatch = Partial<Omit<ProviderConfig, "maxContinuations" | "reasoningEffort" | "tokenCounting">> & {
  maxContinuations?: unknown;
  reasoningEffort?: unknown;
  tokenCounting?: unknown;
};

export interface ProviderConfigView {
  provider: ProviderType;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  maxTokens?: number;
  maxInputTokens?: number;
  /** As stored — absent means the endpoint's default. */
  maxContinuations?: number;
  /** The RESOLVED embedding base URL (safe to show — not a secret): the
   *  configured embeddings.baseUrl, or the LLM base URL when left blank. */
  embedBaseUrl: string;
  /** Whether a SEPARATE embedding API key is set (never the key itself). When
   *  false, the embedding client falls back to the LLM provider's key (whose
   *  own presence is `hasApiKey`). */
  hasEmbeddingKey: boolean;
  /** The configured embedding model (independent of the LLM model; blank ⇒ disabled). */
  embedModel: string;
  /** Sampling defaults for this provider (060). Not secret. */
  sampling?: Sampling;
  /** The default reasoning effort (065). Absent means none is asked for. */
  reasoningEffort?: ReasoningEffort;
  /** How compaction measures a request (022 Amendment A). Absent = auto. */
  tokenCounting?: TokenCountingMode;
  /** Resolved: a non-blank model AND a non-anthropic-family provider. */
  embeddingsEnabled: boolean;
}

/** Per-field embedding fallback resolution (FR-010, design §5.1):
 *    baseUrl  = embeddings.baseUrl  || llm.baseUrl
 *    apiKey   = embeddings.apiKey   || llm.apiKey
 *    model    = embeddings.model    || undefined   (independent; no fallback)
 *    enabled  = model is non-blank AND NOT (falling back to an Anthropic base
 *               URL with no /embeddings) — a pure-Anthropic provider with no
 *               embedding-base-URL override has nothing to fall back to
 *               (spec Edge Case: "pure-Anthropic provider"), but a custom
 *               embeddings.baseUrl pointed at an OpenAI-compatible server
 *               re-enables it (the edge case's documented workaround) even
 *               while the LLM stays on Anthropic. */
export function resolveEmbeddingConfig(c: ProviderConfig): { baseUrl?: string; apiKey?: string; model?: string; enabled: boolean } {
  const baseUrl = c.embeddings?.baseUrl || c.baseUrl || undefined;
  const apiKey = c.embeddings?.apiKey || c.apiKey || undefined;
  const model = c.embeddings?.model || undefined;
  const fallingBackToAnthropic = !c.embeddings?.baseUrl && familyOf(c.provider) === "anthropic";
  const enabled = !!model && !fallingBackToAnthropic;
  return { baseUrl, apiKey, model, enabled };
}

// Backwards-compatible defaults derived from environment variables.
function envConfig(): ProviderConfig {
  const envMax = process.env.BOS_MAX_TOKENS ? Number(process.env.BOS_MAX_TOKENS) : undefined;
  return {
    provider: "anthropic",
    apiKey: process.env.ANTHROPIC_API_KEY || undefined,
    baseUrl: process.env.ANTHROPIC_BASE_URL || undefined,
    model: process.env.BOS_AGENT_MODEL || PROVIDERS.anthropic.defaultModel,
    maxTokens: envMax && envMax > 0 ? envMax : undefined,
    maxInputTokens: process.env.BOS_MAX_INPUT_TOKENS ? Number(process.env.BOS_MAX_INPUT_TOKENS) : undefined,
  };
}

/** Full config including the secret — server-only use (LLM clients, adapters).
 *  `modelOverride` (025-agent-delegation-v2): a named agent's `model` field
 *  substitutes for the resolved model string only — provider/apiKey/baseUrl
 *  are always the single configured provider, never switched per-agent. */
function isContinuationCount(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

export async function getProviderConfig(modelOverride?: string): Promise<ProviderConfig> {
  const base = envConfig();
  // No saved file: the environment's provider. A damaged one is an error — read
  // as "nothing saved", the next updateProviderConfig would write the env
  // defaults over the user's provider, model and API key.
  const saved = (await readJsonFile(file(), "provider settings file provider.json")) as Partial<ProviderConfig> | undefined;
  if (saved === undefined) return modelOverride ? { ...base, model: modelOverride } : base;
  // A damaged value is an error naming the field — read as "unset", the user's
  // choice (say, 0 for a server that ignores the prefill) would silently become
  // the default.
  if (saved.maxContinuations !== undefined && !isContinuationCount(saved.maxContinuations)) {
    throw new Error(
      `provider settings file provider.json: maxContinuations must be a non-negative integer (found ${JSON.stringify(saved.maxContinuations)})`,
    );
  }
  // Same rule, same reason (065): read as "unset", a level no code wrote
  // would silently become "no extended reasoning" while Settings kept showing
  // the level the user picked.
  if (saved.reasoningEffort !== undefined && !isReasoningEffort(saved.reasoningEffort)) {
    throw new Error(
      `provider settings file provider.json: reasoningEffort must be one of none, low, medium, high (found ${JSON.stringify(saved.reasoningEffort)})`,
    );
  }
  // Same rule again (022 Amendment A): read as "unset", a damaged value would
  // silently become `auto` and start counting a provider the user turned off.
  if (saved.tokenCounting !== undefined && !isTokenCountingMode(saved.tokenCounting)) {
    throw new Error(
      `provider settings file provider.json: tokenCounting must be one of auto, on, off (found ${JSON.stringify(saved.tokenCounting)})`,
    );
  }
  {
    const provider = saved.provider ?? base.provider;
    return {
      provider,
      apiKey: saved.apiKey ?? base.apiKey,
      baseUrl: saved.baseUrl ?? base.baseUrl,
      model: modelOverride || saved.model || PROVIDERS[provider]?.defaultModel || base.model,
      maxTokens: "maxTokens" in saved
        ? (saved.maxTokens && saved.maxTokens > 0 ? saved.maxTokens : undefined)
        : base.maxTokens,
      maxInputTokens: saved.maxInputTokens ?? base.maxInputTokens,
      ...(saved.maxContinuations !== undefined ? { maxContinuations: saved.maxContinuations } : {}),
      ...(saved.sampling !== undefined ? { sampling: saved.sampling } : {}),
      ...(saved.reasoningEffort !== undefined ? { reasoningEffort: saved.reasoningEffort } : {}),
      ...(saved.tokenCounting !== undefined ? { tokenCounting: saved.tokenCounting } : {}),
      embeddings: saved.embeddings,
    };
  }
}

/** Safe view for the UI — never exposes either API key (FR-011). */
export async function getProviderConfigView(): Promise<ProviderConfigView> {
  const c = await getProviderConfig();
  const resolved = resolveEmbeddingConfig(c);
  return {
    provider: c.provider,
    baseUrl: c.baseUrl ?? "",
    model: c.model,
    hasApiKey: !!c.apiKey,
    maxTokens: c.maxTokens,
    maxInputTokens: c.maxInputTokens,
    ...(c.maxContinuations !== undefined ? { maxContinuations: c.maxContinuations } : {}),
    // Not a secret, and the tab cannot show what it was never told (060).
    ...(c.sampling !== undefined ? { sampling: c.sampling } : {}),
    ...(c.reasoningEffort !== undefined ? { reasoningEffort: c.reasoningEffort } : {}),
    ...(c.tokenCounting !== undefined ? { tokenCounting: c.tokenCounting } : {}),
    embedBaseUrl: resolved.baseUrl ?? "",
    hasEmbeddingKey: !!c.embeddings?.apiKey,
    embedModel: c.embeddings?.model ?? "",
    embeddingsEnabled: resolved.enabled,
  };
}

/** The next `maxContinuations`: unchanged when the patch omits it. */
function nextContinuations(patch: ProviderConfigPatch, current: number | undefined): number | undefined {
  if (!("maxContinuations" in patch) || patch.maxContinuations === undefined) return current;
  if (patch.maxContinuations === null) return undefined;
  if (isContinuationCount(patch.maxContinuations)) return patch.maxContinuations;
  throw new Error(
    `maxContinuations must be a non-negative integer, or null to use the endpoint's default (got ${JSON.stringify(patch.maxContinuations)})`,
  );
}

/** The next `reasoningEffort`: unchanged when the patch omits it, cleared by
 *  `null`, and refused — never coerced — when it is neither. */
function nextReasoningEffort(patch: ProviderConfigPatch, current: ReasoningEffort | undefined): ReasoningEffort | undefined {
  if (!("reasoningEffort" in patch) || patch.reasoningEffort === undefined) return current;
  if (patch.reasoningEffort === null) return undefined;
  if (isReasoningEffort(patch.reasoningEffort)) return patch.reasoningEffort;
  throw new Error(
    `reasoningEffort must be one of none, low, medium, high, or null to ask for none (got ${JSON.stringify(patch.reasoningEffort)})`,
  );
}

/** The next `tokenCounting` (022 Amendment A): unchanged when the patch omits
 *  it, cleared (= auto) by null, refused by name for anything that is not a
 *  mode — read as "auto", a typo would start counting a provider turned off. */
function nextTokenCounting(patch: ProviderConfigPatch, current: TokenCountingMode | undefined): TokenCountingMode | undefined {
  if (!("tokenCounting" in patch) || patch.tokenCounting === undefined) return current;
  if (patch.tokenCounting === null) return undefined;
  if (isTokenCountingMode(patch.tokenCounting)) return patch.tokenCounting;
  throw new Error(`tokenCounting must be one of auto, on, off, or null for auto (got ${JSON.stringify(patch.tokenCounting)})`);
}

export async function updateProviderConfig(patch: ProviderConfigPatch): Promise<ProviderConfigView> {
  const current = await getProviderConfig();
  const maxContinuations = nextContinuations(patch, current.maxContinuations);
  // Carried across a provider switch on purpose — the setting is global, and
  // a user who moves to a provider that may not take it keeps their choice.
  const reasoningEffort = nextReasoningEffort(patch, current.reasoningEffort);
  const tokenCounting = nextTokenCounting(patch, current.tokenCounting);
  const provider = patch.provider ?? current.provider;
  const sampling = patch.sampling !== undefined ? patch.sampling : current.sampling;
  // Embeddings merge PER-FIELD (design S3) — "" clears that field, undefined
  // leaves it unchanged — mirroring the flat apiKey/baseUrl convention below.
  // NOT `patch.embeddings ?? current.embeddings` (all-or-nothing), which would
  // force a full-object send and break independent per-field fallback.
  const embeddingsPatch = patch.embeddings;
  const nextEmbeddings: EmbeddingConfig | undefined = embeddingsPatch
    ? {
        baseUrl: embeddingsPatch.baseUrl === undefined ? current.embeddings?.baseUrl : embeddingsPatch.baseUrl || undefined,
        apiKey: embeddingsPatch.apiKey === undefined ? current.embeddings?.apiKey : embeddingsPatch.apiKey || undefined,
        model: embeddingsPatch.model === undefined ? current.embeddings?.model : embeddingsPatch.model || undefined,
      }
    : current.embeddings;
  const next: ProviderConfig = {
    provider,
    // An explicit empty string clears the key; undefined leaves it unchanged.
    apiKey: patch.apiKey === undefined ? current.apiKey : patch.apiKey || undefined,
    baseUrl: patch.baseUrl === undefined ? current.baseUrl : patch.baseUrl || undefined,
    model: patch.model || (patch.provider ? PROVIDERS[provider].defaultModel : current.model),
    // `null` or 0 clears the value; undefined leaves it unchanged.
    maxTokens: "maxTokens" in patch
      ? (typeof patch.maxTokens === "number" && patch.maxTokens > 0 ? patch.maxTokens : undefined)
      : current.maxTokens,
    // Same convention as maxTokens: present as `null`/0 clears, absent leaves it.
    // (`=== undefined` read the route's "cleared" as "unchanged", so clearing
    // Context window in Settings kept the old value.)
    maxInputTokens: "maxInputTokens" in patch
      ? (typeof patch.maxInputTokens === "number" && patch.maxInputTokens > 0 ? patch.maxInputTokens : undefined)
      : current.maxInputTokens,
    ...(maxContinuations !== undefined ? { maxContinuations } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    // Replaced WHOLE when sent (060: the declared extended parameters are a
    // set, so removing the last row must clear it), kept when absent. It was
    // missing from this object, so every save dropped it.
    ...(sampling !== undefined ? { sampling } : {}),
    ...(tokenCounting !== undefined ? { tokenCounting } : {}),
    embeddings: nextEmbeddings,
  };
  await fs.mkdir(path.dirname(file()), { recursive: true });
  await writeFileAtomic(file(), JSON.stringify(next, null, 2));
  // The key may have changed: the log redacts the new one from now on (004 FR-005a).
  secretValuesChanged();
  return getProviderConfigView();
}

export async function hasCredentials(): Promise<boolean> {
  const c = await getProviderConfig();
  return !!c.apiKey || c.provider === "openai-compatible" || c.provider === "openai-responses";
}
