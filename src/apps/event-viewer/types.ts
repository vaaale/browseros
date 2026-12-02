// Client-side mirrors of the `GET /api/events/handlers` response shape
// (contracts/event-api.md §9) — deliberately not imported from
// src/lib/events/kernel.ts (server-only): the HTTP response is the contract,
// not the kernel's internal types.

export interface HeadlessHandlerView {
  handlerId: string;
  displayName: string;
  icon?: string;
  enabled: boolean;
  timeoutMs: number;
  recentFailures: number;
  ownerId: string;
}

/** `GET /api/events/handlers`: the headless handlers, by the type they process (086: a
 *  handler that opens an app is no registration — see /api/associations/events). */
export interface HandlerGroup {
  headless: HeadlessHandlerView[];
}
