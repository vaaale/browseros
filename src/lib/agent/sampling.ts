// Sampling parameters: what a run asks for, and what each provider actually
// accepts (060 FR-016 – FR-019; design §3.6).
//
// Two halves, deliberately separate, because they fail differently:
//
//   - WHAT A PROVIDER ACCEPTS is a table (`SAMPLING_CAPABILITY`), keyed by
//     provider type. Wire names are DATA, not a convention: the same concept
//     is `max_tokens` on one server and `max_completion_tokens` on another,
//     and repetition penalty is `repeat_penalty` on llama.cpp and
//     `repetition_penalty` on vLLM. A convention would be wrong on half the
//     servers BOS is pointed at.
//   - WHAT AN `openai-compatible` SERVER ACCEPTS is DECLARED by the user, not
//     guessed (FR-018). BOS cannot know whether llama.cpp, vLLM or a stricter
//     gateway is behind a base URL, and some reject unknown fields outright —
//     so the default table for that type is deliberately small, and anything
//     beyond it is something the user told BOS about.
//
// BOS does not validate RANGES. A value accepted by name and refused by range
// is the provider's error to report, and inventing ranges BOS does not own is
// how a table goes quietly stale (Clarify).

import type { ProviderType } from "./provider-meta";

/** The parameters BOS knows by name. Not an exhaustive list of what any server
 *  supports — see `extended` for that. */
export const SAMPLING_PARAMETERS = ["temperature", "topP", "topK", "minP", "repetitionPenalty", "seed", "stop"] as const;

export type SamplingParameter = (typeof SAMPLING_PARAMETERS)[number];

/** What a run asks for. Every field optional: a run names only what it cares
 *  about, and anything it does not name is the provider's own default. */
export type Sampling = Partial<Record<SamplingParameter, number | string[]>> & {
  /** Parameters BOS has no name for, declared by the user for this server
   *  (FR-018), keyed by the WIRE name — they are passed through as given. */
  extended?: Record<string, number | string | boolean>;
};

/** One provider type's answer: which parameters it accepts, and the wire name
 *  each goes under. A parameter absent from the map is one this provider type
 *  does not accept, and is dropped. */
export type SamplingCapability = Partial<Record<SamplingParameter, string>> & {
  /** Whether user-declared extended parameters are sent at all. Only the
   *  openai-compatible type, where the user is the one who knows the server. */
  allowExtended?: boolean;
};

/** The table (FR-017). One place, beside the provider metadata it belongs to.
 *
 *  `openai-compatible` is deliberately the SMALLEST: a strict gateway rejects
 *  unknown fields outright, so BOS sends only what every OpenAI-compatible
 *  server has in common and leaves the rest to the user's declaration. */
export const SAMPLING_CAPABILITY: Record<ProviderType, SamplingCapability> = {
  anthropic: { temperature: "temperature", topP: "top_p", topK: "top_k", stop: "stop_sequences" },
  openai: { temperature: "temperature", topP: "top_p", seed: "seed", stop: "stop" },
  // The Codex endpoint takes neither temperature nor top_p.
  "openai-codex": {},
  "openai-compatible": { temperature: "temperature", topP: "top_p", allowExtended: true },
  "openai-responses": { temperature: "temperature", topP: "top_p" },
};

/** THE merge (FR-016a). The run body wins **per parameter**, so a hook's
 *  defaults stand for everything the run did not name — rather than the whole
 *  object being replaced by whichever side is present, which would make
 *  "the character's temperature, this run's seed" inexpressible.
 *
 *  One function, so the precedence lives here and not at each converter. */
export function resolveSampling(hookDefaults?: Sampling, runBody?: Sampling): Sampling | undefined {
  if (!hookDefaults && !runBody) return undefined;
  const merged: Sampling = { ...hookDefaults, ...runBody };
  // `extended` merges per KEY for the same reason the top level does.
  if (hookDefaults?.extended || runBody?.extended) {
    merged.extended = { ...hookDefaults?.extended, ...runBody?.extended };
  }
  // An explicit `undefined` in the run body is "I did not name this", not
  // "unset the hook's value" — spreading would otherwise let a key that is
  // present-but-undefined erase a default.
  for (const key of SAMPLING_PARAMETERS) {
    if (merged[key] === undefined && hookDefaults?.[key] !== undefined) merged[key] = hookDefaults[key];
  }
  return merged;
}

export interface AppliedSampling {
  /** The fields to merge into the provider body, under its wire names. */
  body: Record<string, unknown>;
  /** What this provider does not accept, by BOS's name — reported, never
   *  silently lost (FR-019). Sorted, so a record is stable. */
  dropped: string[];
}

/** THE filter. Used by all three converters, so the accept/drop rule cannot
 *  differ between them — which is the failure this replaces: three call sites
 *  each deciding what a provider takes, and drifting.
 *
 *  `excluded` (065) is what THIS REQUEST may not carry, as opposed to what the
 *  provider never takes: Anthropic refuses temperature/top_p/top_k outright
 *  alongside extended thinking, so turning reasoning on removes them for that
 *  request only. It goes through the same drop-and-report path rather than a
 *  second one, so a parameter that did not reach the body is named exactly
 *  once however it came to be dropped. */
export function applySampling(
  sampling: Sampling | undefined,
  capability: SamplingCapability,
  excluded: readonly SamplingParameter[] = [],
): AppliedSampling {
  const body: Record<string, unknown> = {};
  const dropped: string[] = [];
  if (!sampling) return { body, dropped };

  for (const key of SAMPLING_PARAMETERS) {
    const value = sampling[key];
    if (value === undefined) continue;
    const wire = capability[key];
    if (!wire || excluded.includes(key)) {
      dropped.push(key);
      continue;
    }
    body[wire] = value;
  }

  for (const [wire, value] of Object.entries(sampling.extended ?? {})) {
    if (!capability.allowExtended) {
      dropped.push(wire);
      continue;
    }
    body[wire] = value;
  }

  return { body, dropped: dropped.sort() };
}
