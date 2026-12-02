// What the reasoning-effort button and its menu SAY (065 FR-004, FR-005,
// FR-011) — the decisions, with no React and no icons in them.
//
// Split out of `ReasoningEffortControl.tsx` for the reason `ToolCardSummary.ts`
// is split out of its card: the unit suite runs with `--conditions=react-server`,
// where `react` has no `createContext`, so a module importing `lucide-react`
// (this control's Brain icon) cannot be loaded by a test at all. Keeping the
// decisions here means they are PINNED by `tests/components/reasoning-effort-menu.test.ts`
// rather than only observable through a browser.
//
// The resolution itself is NOT re-decided here: `resolveReasoningEffort` in
// `@/lib/agent/reasoning` is the one copy of the precedence rule, and the same
// function the server applies inside `callModel`. A second implementation here
// is exactly how a control comes to show a level the run does not use.

import { PROVIDERS, type ProviderType } from "@/lib/agent/provider-meta";
import {
  REASONING_CAPABILITY,
  REASONING_EFFORTS,
  REASONING_EFFORT_LABELS,
  isReasoningEffort,
  resolveReasoningEffort,
  type ReasoningEffort,
} from "@/lib/agent/reasoning";

export interface ReasoningMenuItem {
  /** What choosing this row writes to the conversation. `null` is the CLEAR —
   *  "Use default" stores no override, so the conversation keeps following the
   *  provider default as it changes (Clarify), rather than freezing a copy. */
  value: ReasoningEffort | null;
  label: string;
  /** Whether this row is what the conversation currently has stored. */
  selected: boolean;
}

/** The provider default as a level. Anything that is not one of the four reads
 *  as `none`, which is the body BOS has always sent — so an unconfigured or
 *  damaged setting degrades to "ask for nothing", never to a level the user
 *  did not choose. */
export function providerDefaultEffort(stored: unknown): ReasoningEffort {
  return isReasoningEffort(stored) ? stored : "none";
}

/** The five rows, in order: the clear first, then the four levels.
 *
 *  "Use default" NAMES the default it will follow, so choosing it is not a
 *  guess about what the setting currently is.
 *
 *  Selection follows what is STORED, not what is in force: a conversation
 *  explicitly set to "medium" while the default is also "medium" ticks the
 *  level, not the clear — the two differ the moment the default next changes,
 *  so they must not look the same (Clarify). */
export function reasoningMenuItems(
  providerDefault: ReasoningEffort | undefined,
  override: ReasoningEffort | undefined,
): ReasoningMenuItem[] {
  return [
    {
      value: null,
      label: `Use default (${providerDefaultEffort(providerDefault)})`,
      selected: override === undefined,
    },
    ...REASONING_EFFORTS.map((effort) => ({
      value: effort,
      label: REASONING_EFFORT_LABELS[effort],
      selected: override === effort,
    })),
  ];
}

/** What the closed button says — the level in force AND where it came from,
 *  because "high" alone leaves the user unable to tell whether this
 *  conversation carries an override or merely inherits one. */
export function reasoningButtonLabel(
  providerDefault: ReasoningEffort | undefined,
  override: ReasoningEffort | undefined,
): string {
  const effective = resolveReasoningEffort(providerDefaultEffort(providerDefault), override) ?? "none";
  const source = override === undefined ? "provider default" : "this conversation";
  return `Reasoning effort: ${effective} (${source})`;
}

/** Whether the model is actually being asked to think, which is what the lit
 *  button means. It follows the RESOLVED level, so an override of "none" over
 *  a default of "high" reads as off — the request is what the icon is about. */
export function reasoningIsEngaged(
  providerDefault: ReasoningEffort | undefined,
  override: ReasoningEffort | undefined,
): boolean {
  const effective = resolveReasoningEffort(providerDefaultEffort(providerDefault), override);
  return !!effective && effective !== "none";
}

/** FR-011: whether this provider type has a reasoning control at all, answered
 *  by the one capability table.
 *
 *  An UNKNOWN provider — including the moment before the config has loaded —
 *  is assumed to support it (the clarified silent fallback). Hiding the button
 *  while the answer is still in flight would make it vanish from under the
 *  user on every chat open, and the parameter is harmless to a model that
 *  does not take it. */
export function reasoningSupported(provider: ProviderType | undefined): boolean {
  if (!provider) return true;
  // Every wire name is a non-empty string, so this is the `wire: null` test —
  // and it also catches a provider the table has never heard of.
  return !!REASONING_CAPABILITY[provider]?.wire;
}

/** Said in place of a selector that could not do anything (FR-011) — naming
 *  the provider, so it reads as a fact about the configuration rather than as
 *  the control being broken. */
export function reasoningUnsupportedLabel(provider: ProviderType): string {
  return `Reasoning effort is not applicable for ${PROVIDERS[provider]?.label ?? provider}`;
}
