// Framework-free, deliberately NOT `server-only`: the generator
// (generate-config.ts, server) and the Settings tab (DevHarnessTab.tsx,
// "use client") must agree on this number — the tab shows it as the
// placeholder for a blank field, the generator writes it. Two copies would
// drift, and the UI would start promising a default BOS no longer writes.
//
// Every other module under devharness/ is server-only (it touches fs, secrets
// and the config store), so this pair of values gets its own narrow module
// rather than widening one of those.

/**
 * `limit.output` written when "Max response tokens" is left blank.
 *
 * OpenCode's config schema requires `limit.context` AND `limit.output`
 * together; a block with only one is rejected and OpenCode exits before doing
 * any work. BOS used to emit only `context`, so filling in the Context window
 * field was enough on its own to make every `dev_delegate` fail in under a
 * second with "Missing key provider.<id>.models.<model>.limit.output".
 *
 * The output key therefore cannot be conditional on the user filling in a
 * second field — requiring that would just move the trap. Conservative on
 * purpose: it only reserves response headroom inside the context window, so it
 * is safe for any model large enough to hold `contextSize` in the first place.
 */
export const DEFAULT_OPENCODE_OUTPUT_TOKENS = 32_000;
