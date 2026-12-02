// Reasoning effort: how hard a model thinks before it answers (065).
//
// Deliberately NOT part of `Sampling`, even though the two travel together
// through the same layers. A sampling parameter is a dial on how the next
// token is picked; reasoning effort turns a model CAPABILITY on and chooses
// its depth. They have different shapes on the wire (Anthropic's is a nested
// `thinking` block plus `output_config`, not a scalar), different UI homes,
// and on Anthropic they are mutually exclusive — which a single table could
// not express without one half contradicting the other.
//
// Two halves, like sampling's:
//
//   - WHAT BOS ASKS FOR is a fixed four-level vocabulary. The user does not
//     think in token budgets; the adapter layer does the translation, exactly
//     as it already does for the wire names of temperature and top_p.
//   - WHAT EACH PROVIDER CALLS IT is a table (`REASONING_CAPABILITY`), keyed
//     by provider type. Anthropic takes `thinking` + `output_config.effort`,
//     Chat Completions takes a flat `reasoning_effort`, the Responses API
//     nests it under `reasoning`. A convention derived from BOS's own name
//     would be wrong on two of the three.
//
// BOS does not decide whether the configured MODEL supports it. Detection is
// at runtime with a silent fallback (Clarify): the parameter is sent, and a
// provider that does not take it says so — Settings → Test connection names
// that case specifically. Guessing from model-name patterns is how a table
// goes quietly stale, and the one thing worse than a dropped parameter is a
// capability list that is wrong.

import type { ProviderType } from "./provider-meta";
import type { SamplingParameter } from "./sampling";

/** The four levels, lowest first. `none` is "do not ask this model for
 *  extended reasoning" — which is the body BOS has always sent, not a new
 *  field saying no. (A field saying no is itself refused by some current
 *  models, so "off" must mean "unasked".) */
export const REASONING_EFFORTS = ["none", "low", "medium", "high"] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && (REASONING_EFFORTS as readonly string[]).includes(value);
}

/** Labels for the two selectors (Settings and the conversation control), so
 *  the two can never drift into different words for the same level. */
export const REASONING_EFFORT_LABELS: Record<ReasoningEffort, string> = {
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
};

/** How a provider type is ASKED. One per shape, not one per provider — the
 *  three OpenAI-family types that speak Chat Completions share a wire. */
export type ReasoningWire = "anthropic-thinking" | "chat-reasoning-effort" | "responses-reasoning";

export interface ReasoningCapability {
  /** `null` means this provider type has no reasoning control at all: nothing
   *  is sent, and the Settings UI says "not applicable" rather than offering a
   *  selector that does nothing (FR-011). */
  wire: ReasoningWire | null;
  /** Sampling parameters this provider refuses WHILE reasoning is on. Not a
   *  preference: Anthropic returns 400 for a request carrying both extended
   *  thinking and a sampling dial, so these come off the body — by name,
   *  through the same `dropped` channel sampling already reports on. */
  excludesSampling?: readonly SamplingParameter[];
}

/** The table (FR-010). One place, beside the sampling table it sits next to
 *  in every converter. */
export const REASONING_CAPABILITY: Record<ProviderType, ReasoningCapability> = {
  // `thinking: {type: "adaptive"}` is the current on-switch (the fixed
  // `budget_tokens` form is refused by every model released since) and
  // `output_config.effort` is the depth. Temperature, top_p and top_k are not
  // accepted alongside it.
  anthropic: { wire: "anthropic-thinking", excludesSampling: ["temperature", "topP", "topK"] },
  openai: { wire: "chat-reasoning-effort" },
  "openai-codex": { wire: "chat-reasoning-effort" },
  // Sent for the same reason the sampling table does NOT send unknown fields
  // here: this one is never a default. It appears only because the user went
  // and chose a level, which is itself the declaration that this server takes
  // it — and a server that does not will say so on Test connection.
  "openai-compatible": { wire: "chat-reasoning-effort" },
  "openai-responses": { wire: "responses-reasoning" },
};

export interface AppliedReasoning {
  /** The fields to merge into the provider body, under its wire names. */
  body: Record<string, unknown>;
  /** Sampling parameters this request must not carry, by BOS's name. Empty
   *  unless reasoning is actually on. */
  excluded: SamplingParameter[];
}

const NOTHING: AppliedReasoning = { body: {}, excluded: [] };

/** THE filter, used by all three converters — so what "high" means on the
 *  wire cannot differ between them, which is the drift the sampling table
 *  exists to prevent. */
export function applyReasoning(effort: ReasoningEffort | undefined, capability: ReasoningCapability): AppliedReasoning {
  if (!effort || effort === "none" || !capability.wire) return NOTHING;
  const excluded = [...(capability.excludesSampling ?? [])];
  switch (capability.wire) {
    case "anthropic-thinking":
      return { body: { thinking: { type: "adaptive" }, output_config: { effort } }, excluded };
    case "chat-reasoning-effort":
      return { body: { reasoning_effort: effort }, excluded };
    case "responses-reasoning":
      return { body: { reasoning: { effort } }, excluded };
  }
}

/** THE precedence (FR-006), in one function so it is not re-decided per
 *  caller: a conversation's override wins; its ABSENCE is "follow whatever the
 *  default is at the moment", never a captured copy of it (Clarify). `"none"`
 *  is a choice, not an absence, and beats a default of `"high"`. */
export function resolveReasoningEffort(
  providerDefault: ReasoningEffort | undefined,
  override: ReasoningEffort | undefined,
): ReasoningEffort | undefined {
  return override ?? providerDefault;
}
