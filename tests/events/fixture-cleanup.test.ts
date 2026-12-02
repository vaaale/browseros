// The events fixture lets go of its root (tests/events/_test-env.ts).
//
//   npm run test:unit -- tests/events/fixture-cleanup.test.ts
//
// `setStoreRoot` replaces the process-global store, and the fixture's cleanup
// removed the directory but left the store pointing at it. The next test in
// the same worker — often in another file, with no events fixture of its own —
// that registered a handler or emitted an event recreated the removed root:
// `events/.tmp/ui-registration-granted-<pid>-<n>/handlers.json` and an events
// `.jsonl` were left in the checkout by every run, named after whichever events
// test that worker ran last (tests/test-scratch.test.ts).

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { useEventTestRoot } from "./_test-env";
import * as api from "../../src/lib/events/api";
import * as kernel from "../../src/lib/events/kernel";
import { _forgetStoreForTests, getStoreRoot } from "../../src/lib/events/store";

test("after cleanup, the next use of the store never recreates the removed root", async () => {
  const { dir, cleanup } = useEventTestRoot("fixture-cleanup");
  await kernel.startEventKernel();
  await cleanup();
  expect(existsSync(dir)).toBe(false);

  // What the next test in this worker might do, with no fixture of its own.
  const next = useEventTestRoot("fixture-cleanup-next");
  try {
    await next.cleanup();
    await api.register({ handlerId: "late:h", eventType: "com.bos.late.thing", mode: "headless", ownerId: "late" });
    expect(existsSync(dir), "the first test's removed root came back").toBe(false);
    expect(existsSync(next.dir), "the second test's removed root came back").toBe(false);
    expect(getStoreRoot()).not.toBe(next.dir);
  } finally {
    // The registration above loaded a store at this worker's own data dir.
    _forgetStoreForTests();
  }
});

test("useTestDataDir lets go of the event store too — the store memoises <dataDir>/events at first use", async () => {
  // Found by the same check one run later: `services/.tmp/tg-webhook-recv-ok-…/events`
  // and `self-heal/.tmp/consent-subfile-ref-…/events` — tests on the DATA-DIR
  // fixture whose code emitted an event, after which the store kept that root
  // and the worker's next event recreated it.
  const env = useTestDataDir("fixture-cleanup-datadir");
  _forgetStoreForTests();
  try {
    await kernel.emit({ type: "com.bos.fixture.first", payload: {}, source: { appId: "fixture", name: "Fixture" } });
    expect(getStoreRoot()).toBe(join(env.dir, "events"));
  } finally {
    await env.cleanup();
  }
  try {
    await kernel.emit({ type: "com.bos.fixture.later", payload: {}, source: { appId: "fixture", name: "Fixture" } });
    expect(existsSync(env.dir), "the data-dir fixture's removed root came back").toBe(false);
  } finally {
    _forgetStoreForTests();
  }
});
