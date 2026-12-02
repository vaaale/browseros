// WHERE the scheduler's lock files live is part of the contract (063 ADR-2;
// design §2.2, §8 row 10).
//
//   npm run test:unit -- tests/scheduler/lock-paths.test.ts
//
// 063 moves the lock MODULE so conversations can use the same mechanism
// (AGENTS.md §1.3 — one mechanism per concept). The lock FILES must not move
// with it, and nothing pinned them before this test.
//
// The reason is the Supervisor: it shares one canonical `data/` across
// versions, and during a promote an old process and a new one are alive at the
// same time. If the new one looked for `locks/scheduler/daemon` while the old
// one held `scheduler/daemon`, both would hold "the" daemon lock and both
// would fire every due job — the precise failure 042 exists to prevent,
// reintroduced by a refactor nobody would connect to it.
//
// Written BEFORE the move, so the move has something to break.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
import { lockPath, lockRoot, DAEMON_LOCK_NAME, jobLockName } from "../../src/lib/scheduler/lock";
import { canonicalDataDir } from "../../src/os/data-dir";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("lock-paths");
});
test.afterEach(async () => {
  await env.cleanup();
});

test("the scheduler's locks live under <canonical>/scheduler/", () => {
  expect(lockRoot()).toBe(path.join(canonicalDataDir(), "scheduler"));
});

test("the daemon lock's exact path", () => {
  // Spelled out, not derived: deriving it from `lockRoot()` would let both
  // move together and still agree, which is the one thing this must catch.
  expect(lockPath(DAEMON_LOCK_NAME)).toBe(path.join(canonicalDataDir(), "scheduler", "daemon.lock"));
});

test("a job lock's exact path, nesting included", () => {
  // `jobLockName` returns "job-locks/<id>", and slashes become nested
  // directories. Spelled out from what the code DOES, not from what the name
  // suggested: this test's first version asserted "job/<id>" and failed, which
  // is the whole reason to write the pin before the move rather than after.
  expect(lockPath(jobLockName("daily-review"))).toBe(
    path.join(canonicalDataDir(), "scheduler", "job-locks", "daily-review.lock"),
  );
});

test("it is CANONICAL data, not this version's", () => {
  // The two racing processes have different BOS_DATA_DIRs and one
  // BOS_CANONICAL_DATA. A BOS_DATA_DIR-rooted lock would not dedup them at
  // all — each version would carry its own copy of the lock and fire the job.
  const previous = process.env.BOS_CANONICAL_DATA;
  process.env.BOS_CANONICAL_DATA = path.join(env.dir, "canonical");
  try {
    expect(lockRoot()).toBe(path.join(env.dir, "canonical", "scheduler"));
    expect(lockRoot()).not.toContain(path.join(env.dir, "scheduler"));
  } finally {
    if (previous === undefined) delete process.env.BOS_CANONICAL_DATA;
    else process.env.BOS_CANONICAL_DATA = previous;
  }
});
