import { DISCOVERY_TOOLS } from "@/lib/assistant/tools";
// Tool-state classification for the Assistant Info Panel's Tools tab
// (042-tool-color-coding). Framework-free — no React, no `server-only`, no Node
// APIs — so the client component, the server, and the hand-run test all import
// the SAME predicate.
//
// The point of this module is that the panel's colours can never disagree with
// what the agent can actually call: it consumes exactly the three sources the
// run uses.
//
//   allow     ← the selected agent's `tools`        (run: gate.ts `allow`)
//   deferred  ← the selected agent's `deferredTools` (run: gate.ts `deferred`)
//   revealed  ← `deriveRevealedIds(messages)` from `@/lib/assistant/messages`
//               (run: agent-loop.ts calls that exact function)
//
// The revealed set MUST come from `src/lib/assistant/messages.ts` — the
// client-safe, zero-import version that reads the persisted `ChatMessage[]`
// shape, and the one the agent loop itself uses.

/** The four visual states a tool row can be in. `neutral` is the absence of a
 *  state (today's grey), not a fifth colour. */
export type ToolState = "granted" | "deferredHidden" | "deferredRevealed" | "neutral";

/** The discovery tools — they bypass the allowlist entirely (and are off for
 *  an agent whose discovery is off), so colouring them "granted" would
 *  misrepresent the gate. The ONE set, from the framework-free tool contract
 *  (src/lib/assistant/tools.ts). */
export const DISCOVERY_TOOL_IDS: ReadonlySet<string> = DISCOVERY_TOOLS;

export interface ToolStateContext {
  /** The selected agent's allowlist. Empty ⇒ zero granted — the one
   *  allow-list rule (072), the same reading every other list gets. */
  allow: ReadonlySet<string>;
  /** The selected agent's deferred set. Deferral is a sub-state of granted. */
  deferred: ReadonlySet<string>;
  /** Tool ids revealed by a prior `find_tools` result in THIS conversation. */
  revealed: ReadonlySet<string>;
  /** `DISCOVERY_TOOL_IDS.has(toolId)` — computed by the caller so this function
   *  stays a pure predicate over sets. */
  isDiscovery: boolean;
}

/**
 * Classify one tool row. Predicate order is normative:
 *
 *   1. discovery                       → neutral (bypasses the allowlist)
 *   2. not allowed                     → neutral (incl. the empty allowlist)
 *   3. deferred AND revealed           → deferredRevealed (blue)
 *   4. deferred                        → deferredHidden   (orange)
 *   5. otherwise                       → granted          (green)
 *
 * Steps 3–5 are only reached once the tool is granted, so "granted" is the
 * implicit precondition for every coloured state. Neutral first means a
 * revealed-but-not-granted tool is neutral, never blue; blue before orange
 * means a revealed deferred tool is blue, never orange.
 */
export function classifyToolState(toolId: string, ctx: ToolStateContext): ToolState {
  if (ctx.isDiscovery) return "neutral";
  if (!ctx.allow.has(toolId)) return "neutral";
  if (ctx.deferred.has(toolId)) return ctx.revealed.has(toolId) ? "deferredRevealed" : "deferredHidden";
  return "granted";
}
