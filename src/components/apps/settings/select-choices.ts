// What a settings select offers (ConfigForm's SelectField). Framework-free, so
// the decision is tested without a DOM (tests/components/config-form-select.test.ts).

import type { ConfigOption } from "@/lib/config/types";

export type SelectChoice = ConfigOption & { disabled?: true };

/** The select's choices, and whether its saved value is one the list lacks.
 *  A saved value that is not among the options — a voice the server no longer
 *  has, a choice an older version offered — stays the select's value (it is
 *  what is stored) but is drawn "(not in list)" and cannot be picked again, as
 *  Settings → Voice draws its own (VoiceTab). It was drawn as a plain option,
 *  which made a voice the server does not have look like one it has
 *  (production, 2026-10-24). Nothing is said while the list loads, and a list
 *  that failed to load says nothing about the value: the error is its own. */
export function selectChoices(options: ConfigOption[], current: string, status: "idle" | "loading" | "error"): { choices: SelectChoice[]; unavailable: boolean } {
  if (!current || options.some((o) => o.value === current) || status === "loading") return { choices: options, unavailable: false };
  if (status === "error") return { choices: [...options, { value: current, label: current }], unavailable: false };
  return { choices: [...options, { value: current, label: `${current} (not in list)`, disabled: true }], unavailable: true };
}
