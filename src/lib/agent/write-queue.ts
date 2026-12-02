// Per-key async task serialization. Framework-free (usable from client, server,
// or tests). Used to make conversation-file persistence single-writer: every
// read-modify-write of /Documents/Chats/<id>.json runs as a queued critical
// section keyed by the conversation id, so concurrent writers (debounced saves,
// RUN_ERROR flush, rename/agent/branch changes, a second mounted surface in the
// same page) can never interleave. Distinct keys run concurrently.
//
// ONE QUEUE PER PROCESS (055 D-4). The chains live on `globalThis`, not in a
// module-level Map: Next/Turbopack compiles instrumentation.ts and the route
// handlers into separate module graphs, each with its own copy of this module,
// and a run started from instrumentation (conflict-session recovery) must queue
// on the same chains as a route handler writing the same conversation. In the
// browser `globalThis` is the page's window — equally one per page. It does NOT
// span processes: base and a preview are two processes sharing the conversation
// files, which no in-process queue can order (see design-heuristics).

const g = globalThis as unknown as { __bosWriteQueueChains?: Map<string, Promise<unknown>> };

function chains(): Map<string, Promise<unknown>> {
  return (g.__bosWriteQueueChains ??= new Map());
}

/** Run `task` after all previously enqueued tasks for `key` have settled.
 *  Returns the task's own promise (rejections propagate to the caller but do
 *  not poison the chain — the next task for the key still runs). */
export function enqueuePerKey<T>(key: string, task: () => Promise<T>): Promise<T> {
  const map = chains();
  const prev = map.get(key) ?? Promise.resolve();
  const run = prev.then(task, task);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  map.set(key, settled);
  void settled.then(() => {
    if (map.get(key) === settled) map.delete(key);
  });
  return run;
}

/** Number of keys with an unsettled chain (test/diagnostic aid). */
export function pendingKeyCount(): number {
  return chains().size;
}
