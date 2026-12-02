import "server-only";
import type { HookFailure } from "@/lib/assistant/hooks";
import type { HookSetLastError } from "./types";

// Each hook set's most recent failure, for Settings → Hooks (057 FR-010, design
// §3.6). A hook that failed used to be logged and nothing else: the page that
// switches hooks on and off could not say that one had been failing on every
// tool call.
//
// In memory, per process, the latest one per set — a restart clears it
// (clarified). On globalThis, because the hooks run in the route handlers' and
// instrumentation's module graphs and the page reads from either.

export type { HookSetLastError };

const KEY = "__bosHookSetLastErrors" as const;

function lastErrors(): Map<string, HookSetLastError> {
  const g = globalThis as Record<string, unknown>;
  if (!g[KEY]) g[KEY] = new Map<string, HookSetLastError>();
  return g[KEY] as Map<string, HookSetLastError>;
}

function describe(cause: unknown): string {
  return cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
}

/** A hook of set `f.set` failed in a run (the hook guard's report). */
export function recordHookFailure(f: HookFailure): void {
  const entry =
    f.kind === "failed"
      ? { what: `${f.hook} failed`, cause: describe(f.cause) }
      : f.kind === "timed-out"
        ? { what: `${f.hook} timed out after ${f.limitMs} ms`, cause: `no answer within ${f.limitMs} ms` }
        : f.kind === "ignored-stop"
          ? {
              what: `${f.hook} settled after the run was stopped — it does not honour ctx.signal`,
              cause: f.cause === undefined ? "it answered after the stop instead of aborting" : describe(f.cause),
            }
          : { what: `${f.hook} failed after its ${f.limitMs} ms timeout`, cause: describe(f.cause) };
  lastErrors().set(f.set, { ...entry, at: Date.now() });
}

/** One of a plugin's lifecycle steps failed (Settings, or the boot step). */
export function recordLifecycleFailure(pluginId: string, step: "initialize()" | "dispose()" | "setConfig()", cause: unknown): void {
  lastErrors().set(pluginId, { what: `${step} failed`, cause: describe(cause), at: Date.now() });
}

/** A callback an item's plugin registered through its SDK failed, or gave no
 *  answer within its limit — `sdk.conversations.onTruncate` (059 FR-020),
 *  `.onAlternatives` (064 FR-007).
 *  Recorded under the plugin's own id, where its lifecycle failures are. */
export function recordCallbackFailure(
  pluginId: string,
  callback: string,
  f: { kind: "failed"; cause: unknown } | { kind: "timed-out"; limitMs: number },
): void {
  const entry =
    f.kind === "failed"
      ? { what: `${callback} failed`, cause: describe(f.cause) }
      : { what: `${callback} timed out after ${f.limitMs} ms`, cause: `no answer within ${f.limitMs} ms` };
  lastErrors().set(pluginId, { ...entry, at: Date.now() });
}

/** Something of an item's — not one of its hook sets — failed: one of its
 *  tools ignored a stop (062 A-9). Recorded under the item's id; Settings →
 *  Hooks shows it on the item's sets. */
export function recordItemFailure(itemId: string, what: string, cause: unknown): void {
  lastErrors().set(itemId, { what, cause: typeof cause === "string" ? cause : describe(cause), at: Date.now() });
}

export function lastErrorOf(id: string): HookSetLastError | undefined {
  return lastErrors().get(id);
}

/** The set is gone (unregistered, or reloaded with new code): its old failure
 *  says nothing about what comes next. */
export function clearLastError(id: string): void {
  lastErrors().delete(id);
}
