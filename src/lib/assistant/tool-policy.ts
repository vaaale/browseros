// A CALLER's limits on what one run may do (framework-free) — on top of the
// run's agent's own allow-list, and inherited by everything the run delegates.
//
// For a run whose task carries text the user did not write — a GitLab issue or
// a comment on it — the caller, not the agent's file and not the model,
// decides what the run may reach (`runSubAgent`'s `toolPolicy`).
//
// ONE mechanism enforces it: the agent loop (`runAgentLoop`'s `toolPolicy`).
// It narrows the loop's gate to the ceiling (`underCeiling`, so a tool outside
// it is neither offered nor executable through the one `isToolOffered`),
// refuses a call the veto names, and puts the policy on every server tool's
// `ToolContext`. A delegation's inner loop (`runInnerLoop`) takes it from the
// delegating call's context, so the limits hold however deep the delegation
// goes; a Claude Code delegation, whose tools are not BOS's to gate, is refused
// where its tools would reach past the veto (`delegateToAgent`).

import type { ToolGateConfig } from "./tools";

export interface RunToolPolicy {
  /** The ceiling: the run's gate is its agent's allow-list INTERSECTED with
   *  this. */
  allow: ReadonlySet<string>;
  /** A per-call veto on a tool the ceiling allows: a reason refuses the call
   *  (the model gets `Error: <tool>: <reason>`), `undefined` lets it run. */
  refuse?: (tool: string, args: Record<string, unknown>) => string | undefined;
}

/** `gate` under the policy's ceiling. */
export function underCeiling(gate: ToolGateConfig, policy: RunToolPolicy): ToolGateConfig {
  return {
    ...gate,
    allow: new Set([...gate.allow].filter((id) => policy.allow.has(id))),
    deferred: new Set([...gate.deferred].filter((id) => policy.allow.has(id))),
  };
}
