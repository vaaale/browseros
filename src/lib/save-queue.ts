// The queue behind an auto-saving form (useAutoSave): at most one save in
// flight, and what is saved meanwhile waits behind it — one save per thing
// changed (`keyOf`). Field patches (plain objects) waiting for the same thing
// are MERGED — a later value of a field wins — so a form that saves field by
// field loses no edit made while a save runs; any other value (a whole draft,
// a flag) replaces the waiting one. Before, every patch replaced whatever
// waited, and only the last field changed was written (057 T059).
// Framework-free.

export interface SaveQueue<P> {
  save(patch: P): void;
}

const isFieldPatch = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

export interface SaveQueueOptions<P> {
  /** Which thing a patch changes, when patches name one (a tool's id, a
   *  group's id): patches for different things wait apart — each is written —
   *  and only those for the same thing merge. Without it, everything waiting
   *  is one thing. */
  keyOf?: (patch: P) => string;
}

export function createSaveQueue<P>(
  run: (patch: P) => Promise<void>,
  report: (outcome: { saving: boolean; error?: Error }) => void,
  options: SaveQueueOptions<P> = {},
): SaveQueue<P> {
  let inFlight = false;
  // What waits, by key, in the order it was first saved.
  const pending = new Map<string, P>();
  const drain = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      while (pending.size > 0) {
        const [key, patch] = pending.entries().next().value as [string, P];
        pending.delete(key);
        report({ saving: true });
        try {
          await run(patch);
          if (pending.size === 0) report({ saving: false });
        } catch (err) {
          report({ saving: false, error: err instanceof Error ? err : new Error(String(err)) });
        }
      }
    } finally {
      inFlight = false;
    }
  };
  return {
    save(patch) {
      const key = options.keyOf?.(patch) ?? "";
      const waiting = pending.get(key);
      pending.set(key, isFieldPatch(waiting) && isFieldPatch(patch) ? ({ ...waiting, ...patch } as P) : patch);
      void drain();
    },
  };
}
