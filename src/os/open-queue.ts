// 086 ADR-6: opens held for a window until it can take them. Framework-free — the OS
// store, the iframe broker and a built-in app's hook all use it.
//
// A file or event handed to a window that is ALREADY running (an app that set
// `opensInRunningWindow`) is not launch params for a new window: it is queued here for
// that window. The window takes them when it says it can — an iframe app by
// registering `__bos.onOpen` (the broker's `open:ready`), a built-in by `useOnOpen` —
// and they are then delivered in order and exactly once. A window that never says so
// is the app breaking its own manifest's promise: after a grace period from when it
// had loaded, what waited is REPORTED (the undelivered handler) and dropped, not
// retried and not lost quietly.

export type OpenParams = Record<string, unknown>;

/** How long a LOADED window may leave an open waiting before it is reported. */
export const UNDELIVERED_GRACE_MS = 5000;

interface WindowQueue {
  pending: OpenParams[];
  sub: ((p: OpenParams) => void) | null;
  loaded: boolean;
  /** A check is already scheduled. */
  checking: boolean;
}

const queues = new Map<string, WindowQueue>();
let undelivered: ((windowId: string, items: OpenParams[]) => void) | null = null;
let schedule: (fn: () => void, ms: number) => void = (fn, ms) => void setTimeout(fn, ms);

function queueOf(id: string): WindowQueue {
  let q = queues.get(id);
  if (!q) {
    q = { pending: [], sub: null, loaded: false, checking: false };
    queues.set(id, q);
  }
  return q;
}

/** Report and drop what is still waiting. */
function reportPending(id: string): void {
  const q = queues.get(id);
  if (!q || q.pending.length === 0 || q.sub) return;
  const items = q.pending.splice(0);
  undelivered?.(id, items);
}

/** Start the clock for a loaded window with opens waiting and nobody to take them. */
function armCheck(id: string): void {
  const q = queueOf(id);
  if (q.checking || !q.loaded || q.sub || q.pending.length === 0) return;
  q.checking = true;
  schedule(() => {
    q.checking = false;
    reportPending(id);
  }, UNDELIVERED_GRACE_MS);
}

/** Hand `params` to a window: now if it is subscribed, else when it is. */
export function enqueueOpen(windowId: string, params: OpenParams): void {
  const q = queueOf(windowId);
  if (q.sub) {
    q.sub(params);
    return;
  }
  q.pending.push(params);
  armCheck(windowId);
}

/** The window can take opens. The backlog is delivered now, in order; later ones as
 *  they come. One subscriber per window: a newer replaces an older, and the older's
 *  unsubscribe does not remove it. Returns the unsubscribe (a reloading frame
 *  releases; opens then queue again). */
export function subscribeOpens(windowId: string, cb: (p: OpenParams) => void): () => void {
  const q = queueOf(windowId);
  q.sub = cb;
  for (const p of q.pending.splice(0)) cb(p);
  return () => {
    if (q.sub === cb) q.sub = null;
  };
}

/** The window's page has loaded: from now an open it does not take is its fault, so the
 *  clock starts for any that wait. A built-in window is loaded as it is opened. */
export function markWindowLoaded(windowId: string): void {
  queueOf(windowId).loaded = true;
  armCheck(windowId);
}

/** Where undelivered opens are reported (the shell wires an event emit). */
export function setUndeliveredHandler(fn: ((windowId: string, items: OpenParams[]) => void) | null): void {
  undelivered = fn;
}

/** The window closed: opens still waiting for it are reported, not lost quietly. */
export function forgetWindow(windowId: string): void {
  const q = queues.get(windowId);
  if (!q) return;
  q.sub = null;
  reportPending(windowId);
  queues.delete(windowId);
}

export function _resetOpenQueueForTests(): void {
  queues.clear();
  undelivered = null;
  schedule = (fn, ms) => void setTimeout(fn, ms);
}

export function _setSchedulerForTests(fn: (fn: () => void, ms: number) => void): void {
  schedule = fn;
}
