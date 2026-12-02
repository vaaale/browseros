// 086 ADR-6: opens held for a window until it can take them. A file or event handed to
// a window that is already running waits in its queue until the window has said it
// can receive opens (an iframe app: `__bos.onOpen`; a built-in: `useOnOpen`), is then
// delivered in order and exactly once, and — if the window never says so — is reported
// as undelivered instead of silently dropped.
//
//   npm run test:unit -- tests/os/open-queue.test.ts

import { test, expect } from "@playwright/test";
import {
  _resetOpenQueueForTests,
  _setSchedulerForTests,
  enqueueOpen,
  forgetWindow,
  markWindowLoaded,
  setUndeliveredHandler,
  subscribeOpens,
  UNDELIVERED_GRACE_MS,
} from "../../src/os/open-queue";

test.beforeEach(() => _resetOpenQueueForTests());

const collect = () => {
  const got: Record<string, unknown>[] = [];
  return { got, cb: (p: Record<string, unknown>) => void got.push(p) };
};

test("an open enqueued before the window subscribes waits, and is delivered in order when it does", () => {
  enqueueOpen("w1", { path: "/a.md" });
  enqueueOpen("w1", { path: "/b.md" });
  const c = collect();
  subscribeOpens("w1", c.cb);
  expect(c.got).toEqual([{ path: "/a.md" }, { path: "/b.md" }]);
});

test("an open enqueued after the window subscribed is delivered at once", () => {
  const c = collect();
  subscribeOpens("w1", c.cb);
  enqueueOpen("w1", { path: "/a.md" });
  expect(c.got).toEqual([{ path: "/a.md" }]);
});

test("each open is delivered exactly once — a second subscriber does not see the first's", () => {
  enqueueOpen("w1", { path: "/a.md" });
  const first = collect();
  const off = subscribeOpens("w1", first.cb);
  off();
  const second = collect();
  subscribeOpens("w1", second.cb);
  expect(first.got).toHaveLength(1);
  expect(second.got).toEqual([]);
});

test("windows are separate: an open for one is never delivered to another", () => {
  const a = collect();
  const b = collect();
  subscribeOpens("a", a.cb);
  subscribeOpens("b", b.cb);
  enqueueOpen("b", { path: "/x" });
  expect(a.got).toEqual([]);
  expect(b.got).toEqual([{ path: "/x" }]);
});

test("while nobody is subscribed (a reloading frame), opens queue again", () => {
  const c = collect();
  const off = subscribeOpens("w1", c.cb);
  off();
  enqueueOpen("w1", { path: "/later" });
  expect(c.got).toEqual([]);
  const d = collect();
  subscribeOpens("w1", d.cb);
  expect(d.got).toEqual([{ path: "/later" }]);
});

test("a newer subscriber replaces an older one, and the older one's unsubscribe does not remove it", () => {
  const old = collect();
  const offOld = subscribeOpens("w1", old.cb);
  const fresh = collect();
  subscribeOpens("w1", fresh.cb);
  offOld();
  enqueueOpen("w1", { path: "/x" });
  expect(old.got).toEqual([]);
  expect(fresh.got).toEqual([{ path: "/x" }]);
});

test.describe("an open the window never takes", () => {
  /** A scheduler the test fires by hand — the queue's one seam for time. */
  function clock() {
    const scheduled: { fn: () => void; ms: number }[] = [];
    _setSchedulerForTests((fn, ms) => void scheduled.push({ fn, ms }));
    return { scheduled, fire: () => scheduled.splice(0).forEach((t) => t.fn()) };
  }

  test("is reported as undelivered once the grace has passed on a LOADED window, and dropped", () => {
    const reported: [string, Record<string, unknown>[]][] = [];
    setUndeliveredHandler((id, items) => void reported.push([id, items]));
    const t = clock();
    markWindowLoaded("w1");
    enqueueOpen("w1", { path: "/a.md" });
    expect(t.scheduled.map((x) => x.ms)).toEqual([UNDELIVERED_GRACE_MS]);
    t.fire();
    expect(reported).toEqual([["w1", [{ path: "/a.md" }]]]);
    // dropped: a late subscriber gets nothing
    const c = collect();
    subscribeOpens("w1", c.cb);
    expect(c.got).toEqual([]);
  });

  test("is NOT reported when the window subscribes in time", () => {
    const reported: unknown[] = [];
    setUndeliveredHandler((id, items) => void reported.push([id, items]));
    const t = clock();
    markWindowLoaded("w1");
    enqueueOpen("w1", { path: "/a.md" });
    subscribeOpens("w1", collect().cb);
    t.fire();
    expect(reported).toEqual([]);
  });

  test("a window still LOADING is given time: no clock runs until it has loaded", () => {
    const reported: unknown[] = [];
    setUndeliveredHandler((id, items) => void reported.push([id, items]));
    const t = clock();
    enqueueOpen("w1", { path: "/a.md" }); // not loaded yet
    expect(t.scheduled).toHaveLength(0);
    markWindowLoaded("w1"); // loaded with an open waiting: now it runs
    expect(t.scheduled).toHaveLength(1);
    expect(reported).toEqual([]);
  });
});

test("a window that closes with opens waiting reports them — they are not lost quietly", () => {
  const reported: [string, Record<string, unknown>[]][] = [];
  setUndeliveredHandler((id, items) => void reported.push([id, items]));
  enqueueOpen("w1", { path: "/a.md" });
  forgetWindow("w1");
  expect(reported).toEqual([["w1", [{ path: "/a.md" }]]]);
  forgetWindow("w2"); // nothing waiting: nothing said
  expect(reported).toHaveLength(1);
});
