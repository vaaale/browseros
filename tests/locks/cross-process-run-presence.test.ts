// A run in one process is visible to the other (063 FR-006 – FR-009, SC-002;
// design §4, §8 rows 5–7).
//
//   npm run test:unit -- tests/locks/cross-process-run-presence.test.ts
//
// `runManager()` lives on `globalThis`, so `activeFor` only ever answered for
// the process asked. Every guard built on it — 055's refusal while a run is
// active, 059's `ifRunning` — was therefore honest within one process and
// blind across two, and a process that saw no run concluded there was none.
//
// That is the 055 rating, exactly: a reply runs in the preview, the user pins
// base and rates a message, base sees no run, accepts, and the preview's next
// whole-array save erases it. No lock can make both land — the loop's read and
// write are two calls minutes apart — so the answer is that base must SEE the
// run and refuse, naming it.
//
// A run is modelled as a LEASE on the conversation, which makes three things
// fall out of one mechanism rather than needing three: "two processes cannot
// both run" is the lock's own EEXIST, "a dead process's run" is its staleness
// rule, and "is one active" is a read.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { runTwoProcesses, markerLines } from "./_two-processes";
import {
  acquireRunLease,
  releaseRunLease,
  conversationRunActive,
  runLeaseHolder,
} from "../../src/lib/locks/conversation-lock";

const CONVERSATION = "c-run-presence";

test("a run in ANOTHER process is visible here", async () => {
  test.setTimeout(90_000);
  const { dir, cleanup } = useTestDataDir("run-presence-visible");

  const run = await runTwoProcesses({
    dataDir: dir,
    mode: "run-lease",
    count: 1,
    holdMs: 5_000,
    barrierMs: 500,
    env: () => ({ CHILD_CONVERSATION: CONVERSATION }),
  });
  try {
    await expect.poll(() => markerLines(run.marker).filter((l) => l.startsWith("IN ")).length, { timeout: 20_000 }).toBe(1);

    // SC-002. The whole point: this process never saw that run start.
    expect(await conversationRunActive(CONVERSATION)).toBe(true);
    const holder = await runLeaseHolder(CONVERSATION);
    expect(holder?.pid).toBe(run.children[0].proc.pid);
  } finally {
    run.kill();
    await cleanup();
  }
});

test("a second run in the same conversation is refused", async () => {
  // AS3.3, and it is the lock's own EEXIST rather than a second check —
  // which is why it cannot drift from "is a run active".
  test.setTimeout(90_000);
  const { dir, cleanup } = useTestDataDir("run-presence-second");

  const run = await runTwoProcesses({
    dataDir: dir,
    mode: "run-lease",
    count: 1,
    holdMs: 5_000,
    barrierMs: 500,
    env: () => ({ CHILD_CONVERSATION: CONVERSATION }),
  });
  try {
    await expect.poll(() => markerLines(run.marker).filter((l) => l.startsWith("IN ")).length, { timeout: 20_000 }).toBe(1);
    expect(await acquireRunLease(CONVERSATION)).toBeNull();
  } finally {
    run.kill();
    await cleanup();
  }
});

test("two processes racing for one conversation: exactly one wins", async () => {
  test.setTimeout(90_000);
  const { dir, cleanup } = useTestDataDir("run-presence-race");

  const run = await runTwoProcesses({
    dataDir: dir,
    mode: "run-lease",
    count: 3,
    holdMs: 800,
    env: () => ({ CHILD_CONVERSATION: CONVERSATION }),
  });
  try {
    await run.settle();
    const lines = markerLines(run.marker);
    expect(lines.filter((l) => l.startsWith("IN "))).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith("REFUSED "))).toHaveLength(2);
  } finally {
    run.kill();
    await cleanup();
  }
});

test("a run whose process DIED stops blocking the conversation", async () => {
  // AS3.2. There is no reaper and no cleanup pass: the lease heartbeats, so a
  // process that dies simply stops refreshing and the claim ages out — and a
  // dead PID on this host is reclaimable at once, which is what makes "no
  // restart needed" true in practice rather than in principle.
  test.setTimeout(90_000);
  const { dir, cleanup } = useTestDataDir("run-presence-died");

  const run = await runTwoProcesses({
    dataDir: dir,
    mode: "run-lease",
    count: 1,
    holdMs: 60_000,
    barrierMs: 500,
    env: () => ({ CHILD_CONVERSATION: CONVERSATION }),
  });
  try {
    await expect.poll(() => markerLines(run.marker).filter((l) => l.startsWith("IN ")).length, { timeout: 20_000 }).toBe(1);
    expect(await conversationRunActive(CONVERSATION)).toBe(true);

    run.kill();
    await Promise.all(run.children.map((c) => c.exited));

    expect(await conversationRunActive(CONVERSATION)).toBe(false);
    const mine = await acquireRunLease(CONVERSATION);
    expect(mine).not.toBeNull();
    await releaseRunLease(mine!);
  } finally {
    run.kill();
    await cleanup();
  }
});

test("a released lease leaves nothing behind", async () => {
  const { dir, cleanup } = useTestDataDir("run-presence-release");
  try {
    const lease = await acquireRunLease(CONVERSATION);
    expect(lease).not.toBeNull();
    expect(await conversationRunActive(CONVERSATION)).toBe(true);

    await releaseRunLease(lease!);
    expect(await conversationRunActive(CONVERSATION)).toBe(false);
    // And the conversation can be run again immediately — a lease that
    // outlived its run would make every second message in a conversation fail.
    const again = await acquireRunLease(CONVERSATION);
    expect(again).not.toBeNull();
    await releaseRunLease(again!);
  } finally {
    await cleanup();
  }
});
