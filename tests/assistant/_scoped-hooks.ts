// The agent loop takes its hooks WITH their context (`ScopedHooks`, 057 —
// selected by selectRunHooks in the product). The loop's own unit tests drive
// the loop directly, so they hand it a composed set and a context here.
//
// Every HookContext a test writes comes from `testHookContext()`, so a field
// the product adds (067: `sets`, `signal`) is given in one place. Tests are not
// type-checked: a literal that missed one would fail only at run time.

import type { ComposedRunHooks, HookContext, ScopedHooks } from "../../src/lib/assistant/hooks";

/** A run's context, as `selectRunHooks` builds it: no sets, and a signal that
 *  never aborts — unless the test says otherwise. */
export function testHookContext(context?: Partial<HookContext>): HookContext {
  return {
    runId: "run-test",
    conversationId: "c-test",
    agentId: "default_agent",
    owner: "bos",
    runKind: "chat",
    sets: [],
    signal: new AbortController().signal,
    ...context,
  };
}

export function scopedHooks(hooks: ComposedRunHooks, context?: Partial<HookContext>): ScopedHooks {
  return { hooks, context: testHookContext(context), sets: [] };
}

/** A RunHookRequest's stop, for tests that call `selectRunHooks` directly. */
export const NEVER_ABORTS: AbortSignal = new AbortController().signal;
