// The test sandbox itself, for spec stores.
//
// Regression: `useTestDataDir()` overrode BOS_DATA_DIR (and BOS_CANONICAL_DATA)
// but not BOS_SPECS_ROOT — and `specsRoot()` gives that env var precedence over
// dataDir(). Every Supervisor-managed process sets it explicitly
// (tools/supervisor/lib/base.mjs, proc.mjs) and `run-command.ts` runs the suite
// with `env: process.env`, so inside a real deployment the sandbox silently did
// not cover spec stores: tests/specs/* wrote "Alpha"/"Beta"/"Assistant App"
// projects into the LIVE user-specs and bos-system-specs, once per run, until
// they had accumulated as far as `alpha-37`.
//
// These assertions run with a deliberately hostile ambient environment — they
// fail on the old helper and pass on the new one.
//   npm run test:unit -- tests/specs/test-env-sandbox.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { useTestDataDir } from "../services/_test-env";
import { specsRoot } from "../../src/os/specs-dir";

/** Stand in for the Supervisor's environment: BOS_SPECS_ROOT pointing at a
 *  "live" store root that no test may ever touch. */
async function withAmbientSpecsRoot(body: (live: string) => Promise<void>): Promise<void> {
  const live = mkdtempSync(join(tmpdir(), "live-specs-"));
  const previous = process.env.BOS_SPECS_ROOT;
  process.env.BOS_SPECS_ROOT = live;
  try {
    await body(live);
  } finally {
    if (previous === undefined) delete process.env.BOS_SPECS_ROOT;
    else process.env.BOS_SPECS_ROOT = previous;
    rmSync(live, { recursive: true, force: true });
  }
}

test("useTestDataDir sandboxes the spec-store root even when the ambient env points elsewhere", async () => {
  await withAmbientSpecsRoot(async (live) => {
    expect(specsRoot()).toBe(live); // the hostile precondition really is in effect

    const { dir, cleanup } = useTestDataDir("specs-root-sandbox");
    try {
      // The whole point: inside the sandbox, specsRoot() must resolve under the
      // temp data dir — NOT to whatever the surrounding process was configured
      // with. A store write here can only ever land in the sandbox.
      expect(specsRoot()).toBe(join(dir, "specs"));
      expect(specsRoot().startsWith(dir)).toBe(true);
      expect(specsRoot()).not.toBe(live);
    } finally {
      await cleanup();
    }

    // Restored, not clobbered: a suite running inside a real BOS process must
    // leave that process's configuration exactly as it found it.
    expect(specsRoot()).toBe(live);
  });
});

test("useTestDataDir restores an ABSENT BOS_SPECS_ROOT rather than leaving its own value behind", async () => {
  const previous = process.env.BOS_SPECS_ROOT;
  delete process.env.BOS_SPECS_ROOT;
  try {
    const { cleanup } = useTestDataDir("specs-root-unset");
    expect(process.env.BOS_SPECS_ROOT).toBeTruthy();
    await cleanup();
    // A leftover value would silently redirect every later test in this worker
    // at a directory that has just been deleted.
    expect(process.env.BOS_SPECS_ROOT).toBeUndefined();
  } finally {
    if (previous === undefined) delete process.env.BOS_SPECS_ROOT;
    else process.env.BOS_SPECS_ROOT = previous;
  }
});

test("cleanup removes the sandboxed store root from disk", async () => {
  const { dir, cleanup } = useTestDataDir("specs-root-cleanup");
  const { ensureStores } = await import("../../src/lib/specs/seed");
  await ensureStores();
  expect(existsSync(join(dir, "specs", "user-specs", "spec-store.json"))).toBe(true);
  await cleanup();
  expect(existsSync(dir)).toBe(false);
});

// A record the logger is writing when its test cleans up (found by 057 row 15,
// once the file sink stopped swallowing its write failures: seven ENOENTs per
// full run). The logger flushes on a timer, so cleanup's rmSync raced a write
// already going into the directory. Cleanup now restores the variables at once
// and removes the directory only after the logger has settled — a flush waits
// for the write in flight.
test("cleanup removes the directory only after the logger's write in flight has settled", async () => {
  const { dir, cleanup } = useTestDataDir("specs-root-log-race");
  const { logger } = await import("../../src/lib/logging/server-logger");
  logger().info("test-env", "logged just before cleanup");
  let settled = false;
  void logger()
    .flush()
    .then(() => (settled = true));
  await cleanup();
  expect(settled).toBe(true);
  expect(existsSync(dir)).toBe(false);
});

// A plugin started against one test's data dir counted as started in the next
// test's (found by 057 T041, once a Settings load starts the built-in defaults
// it switches on). The registry keeps "started" per process, keyed by plugin
// id: right in production, where the data dir never changes, and wrong across
// a cleanup — the next test's switch-on skipped initialize(), so memory's jobs
// were never seeded in its data dir, and a test of a failing start saw a 200.
test("a plugin started in one test's data dir is started afresh in the next's", async () => {
  const { GET } = await import("../../src/app/api/plugins/route");
  const first = useTestDataDir("specs-root-plugin-start-1");
  await GET();
  expect(existsSync(join(first.dir, "vfs", "Documents", "System", "scheduler-jobs.json"))).toBe(true);
  await first.cleanup();

  const second = useTestDataDir("specs-root-plugin-start-2");
  try {
    await GET();
    expect(existsSync(join(second.dir, "vfs", "Documents", "System", "scheduler-jobs.json"))).toBe(true);
  } finally {
    await second.cleanup();
  }
});
