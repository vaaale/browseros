// The progress reporter of one set's `prepareTurn` (067 FR-002, ADR-5).
// Framework-free, clock injectable (the speech-claims precedent).
//
// What an item reports reaches every viewer of the run and the run's event log
// (50 000 events), so it is bounded here: a text is a string of at most
// PROGRESS_MAX_CHARS; an identical text is not re-sent; at most one progress
// event per PROGRESS_INTERVAL_MS, the latest text winning; and the last text
// still pending when the set settles is emitted then — so viewers always see
// the first and the last, deterministically. Nothing is emitted after the set
// settled or after the run was stopped.

export const PROGRESS_INTERVAL_MS = 250;
export const PROGRESS_MAX_CHARS = 200;

/** A set started preparing (no `text`), or said what it is preparing. */
export interface PreparingEvent {
  set: string;
  text?: string;
}

export interface PrepareClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: PrepareClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface PrepareReporter {
  /** The set's `ctx.progress`. Throws `TypeError` for a text that is not a
   *  string of at most PROGRESS_MAX_CHARS characters. */
  progress(text: string): void;
  /** The set's `prepareTurn` settled (either way): flush the last pending
   *  text, then emit nothing more. */
  settle(): void;
}

/** Start reporting for `set`: emits its start event at once — so a hook that
 *  never reports still shows the run is preparing, not stuck. */
export function prepareReporter(
  set: string,
  emit: (e: PreparingEvent) => void,
  opts: { signal?: AbortSignal; clock?: PrepareClock } = {},
): PrepareReporter {
  const clock = opts.clock ?? systemClock;
  const stopped = () => opts.signal?.aborted === true;
  let over = false;
  let lastSent: string | undefined;
  let lastAt = -Infinity;
  let pending: string | undefined;
  let timer: unknown;

  const send = (text: string) => {
    lastSent = text;
    lastAt = clock.now();
    emit({ set, text });
  };
  const flush = () => {
    timer = undefined;
    if (over || stopped() || pending === undefined) return;
    const text = pending;
    pending = undefined;
    if (text !== lastSent) send(text);
  };

  emit({ set });
  return {
    progress(text) {
      if (typeof text !== "string" || text.length > PROGRESS_MAX_CHARS) {
        throw new TypeError(
          `ctx.progress takes a text of at most ${PROGRESS_MAX_CHARS} characters, not ${typeof text === "string" ? `${text.length} characters` : typeof text}`,
        );
      }
      if (over || stopped()) return;
      if (text === lastSent && pending === undefined) return;
      pending = text;
      if (timer !== undefined) return;
      const wait = lastAt + PROGRESS_INTERVAL_MS - clock.now();
      if (wait <= 0) flush();
      else timer = clock.setTimeout(flush, wait);
    },
    settle() {
      if (over) return;
      if (timer !== undefined) clock.clearTimeout(timer);
      flush();
      over = true;
    },
  };
}
