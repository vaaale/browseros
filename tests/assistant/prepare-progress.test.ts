// The progress a `prepareTurn` reports reaches every viewer of the run, so it
// is bounded (spec 067 FR-002, US2 AS-3; design ADR-5).
//
//   npm run test:unit -- tests/assistant/prepare-progress.test.ts
//
// An item that reported per message instead of per batch would put thousands
// of events into the run's log (50 000 at most) and re-render every viewer for
// each. The reporter coalesces: one event per 250 ms, the latest text winning,
// the last one always delivered when the set settles.

import { test, expect } from "@playwright/test";
import { prepareReporter, PROGRESS_INTERVAL_MS, PROGRESS_MAX_CHARS, type PrepareClock, type PreparingEvent } from "../../src/lib/assistant/turn/prepare";

/** A clock the test moves by hand. */
function fakeClock() {
  let now = 0;
  let timers: { at: number; fn: () => void; id: number }[] = [];
  let next = 0;
  const clock: PrepareClock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = ++next;
      timers.push({ at: now + ms, fn, id });
      return id;
    },
    clearTimeout: (h) => {
      timers = timers.filter((t) => t.id !== h);
    },
  };
  const advance = (ms: number) => {
    const until = now + ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers = timers.filter((t) => t !== due);
      now = due.at;
      due.fn();
    }
    now = until;
  };
  return { clock, advance };
}

function setup(signal?: AbortSignal) {
  const { clock, advance } = fakeClock();
  const events: PreparingEvent[] = [];
  const r = prepareReporter("roleplay:turn", (e) => events.push(e), { clock, ...(signal ? { signal } : {}) });
  return { r, events, advance };
}

test("a set that starts preparing is announced at once, with no text", () => {
  const { events } = setup();
  expect(events).toEqual([{ set: "roleplay:turn" }]);
});

test("progress is coalesced to one event per 250 ms, the latest text winning", () => {
  const { r, events, advance } = setup();
  r.progress("1 of 900");
  r.progress("2 of 900");
  r.progress("3 of 900");
  advance(PROGRESS_INTERVAL_MS - 1);
  r.progress("4 of 900");
  advance(1);
  r.progress("5 of 900");
  advance(PROGRESS_INTERVAL_MS);
  expect(events).toEqual([
    { set: "roleplay:turn" },
    { set: "roleplay:turn", text: "1 of 900" },
    { set: "roleplay:turn", text: "4 of 900" },
    { set: "roleplay:turn", text: "5 of 900" },
  ]);
});

test("the last text still pending when the set settles is emitted then; nothing after", () => {
  const { r, events, advance } = setup();
  r.progress("1 of 2");
  r.progress("2 of 2");
  r.settle();
  expect(events.at(-1)).toEqual({ set: "roleplay:turn", text: "2 of 2" });
  const count = events.length;
  r.progress("after");
  advance(10 * PROGRESS_INTERVAL_MS);
  expect(events.length).toBe(count);
});

test("an identical text is not sent again", () => {
  const { r, events, advance } = setup();
  r.progress("indexing");
  advance(PROGRESS_INTERVAL_MS);
  r.progress("indexing");
  advance(PROGRESS_INTERVAL_MS);
  r.settle();
  expect(events.filter((e) => e.text === "indexing")).toHaveLength(1);
});

test("a text that is not a string of at most 200 characters is refused by name", () => {
  const { r } = setup();
  expect(() => r.progress("x".repeat(PROGRESS_MAX_CHARS + 1))).toThrow(TypeError);
  expect(() => r.progress("x".repeat(PROGRESS_MAX_CHARS + 1))).toThrow(/200 characters/);
  expect(() => r.progress(42 as unknown as string)).toThrow(TypeError);
  expect(() => r.progress("x".repeat(PROGRESS_MAX_CHARS))).not.toThrow();
});

test("nothing is emitted after the run is stopped", () => {
  const stop = new AbortController();
  const { r, events, advance } = setup(stop.signal);
  r.progress("1");
  r.progress("2");
  stop.abort();
  advance(PROGRESS_INTERVAL_MS);
  r.progress("3");
  r.settle();
  expect(events).toEqual([{ set: "roleplay:turn" }, { set: "roleplay:turn", text: "1" }]);
});
