// The scheduler's cross-process lock reports what it cannot do, instead of
// reading every failure as "free", "held" or "lost" (spec 057 FR-023; design
// §3.12 — `scheduler/lock.ts` is touched for FR-012's canonical root and so
// leaves the lint BASELINE).
//
//   npm run test:unit -- tests/scheduler/lock-errors.test.ts
//
// The lock guards the scheduler's election: whoever holds `daemon` runs THE
// scheduler daemon, and a job lock makes one due job fire once container-wide.
// Thirteen catches in lock.ts answered every failure with a plausible value:
//   - a lock file that could not be read (EISDIR, EACCES) was "free" — so a
//     second process could believe it won an election nobody lost;
//   - a heartbeat that could not be WRITTEN was "lost" — the holder stood down
//     silently, with no cause anywhere;
//   - a release or a discard that could not remove the file "succeeded".
// The election protocol itself — EEXIST takeover of a stale or dead holder, a
// malformed record counting as reclaimable — is pinned here too, so the cleanup
// cannot change it.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "fs";
import os from "os";
import { dirname, join } from "path";
import { useTestDataDir } from "../services/_test-env";
import {
  acquireLock,
  beginHeartbeat,
  discardLock,
  lockPath,
  readLock,
  refreshLock,
  releaseLock,
  type LockRecord,
} from "../../src/lib/scheduler/lock";
import { logger } from "../../src/lib/logging/server-logger";

let env: ReturnType<typeof useTestDataDir>;
let restoreMode: (() => void) | undefined;
test.beforeEach(() => {
  env = useTestDataDir("lock-errors");
});
test.afterEach(async () => {
  restoreMode?.();
  restoreMode = undefined;
  await env.cleanup();
});

/** File modes do not bind root, so the EACCES cases need an ordinary user. */
const asRoot = process.getuid?.() === 0;

function writeRecord(name: string, rec: Partial<LockRecord>): void {
  const file = lockPath(name);
  mkdirSync(dirname(file), { recursive: true });
  const now = Date.now();
  writeFileSync(file, JSON.stringify({ name, pid: process.pid, host: os.hostname(), token: "t-held", acquiredAt: now, heartbeatAt: now, ...rec }));
}

test.describe("the election protocol is unchanged", () => {
  test("a holder whose heartbeat aged out is taken over (EEXIST, then reclaim)", async () => {
    writeRecord("daemon", { heartbeatAt: Date.now() - 120_000 });
    const handle = await acquireLock("daemon", { maxAgeMs: 60_000 });
    expect(handle).not.toBeNull();
    expect((await readLock("daemon"))?.token).toBe(handle!.token);
  });

  test("a holder whose pid is gone on this host is taken over at once", async () => {
    writeRecord("daemon", { pid: 2 ** 22 + 12345 });
    expect(await acquireLock("daemon")).not.toBeNull();
  });

  test("a live, fresh holder is not displaced", async () => {
    writeRecord("daemon", {});
    expect(await acquireLock("daemon")).toBeNull();
  });

  test("a truncated record (a hard kill mid-write) counts as reclaimable", async () => {
    const file = lockPath("daemon");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{"name":"daemon","pid":1,"tok');
    expect(await readLock("daemon")).toBeNull();
    expect(await acquireLock("daemon")).not.toBeNull();
  });

  test("an absent lock is free", async () => {
    expect(await readLock("never-taken")).toBeNull();
  });
});

test.describe("a failure is reported with its cause", () => {
  test("a lock file that cannot be read is an error, not a free lock", async () => {
    mkdirSync(lockPath("daemon"), { recursive: true }); // a directory where the record should be
    await expect(readLock("daemon")).rejects.toThrow(/EISDIR/);
    await expect(acquireLock("daemon")).rejects.toThrow(/EISDIR/);
  });

  test("a lock that cannot be discarded is an error", async () => {
    mkdirSync(join(lockPath("job-locks/j1"), "inside"), { recursive: true });
    await expect(discardLock("job-locks/j1")).rejects.toThrow();
  });

  test("a heartbeat that cannot be written rejects with the cause, not 'lost'", async () => {
    test.skip(asRoot, "file modes do not bind root");
    const handle = (await acquireLock("daemon"))!;
    chmodSync(handle.file, 0o444);
    restoreMode = () => chmodSync(handle.file, 0o644);
    await expect(refreshLock(handle)).rejects.toThrow(/EACCES/);
  });

  test("a heartbeat timer that cannot write logs the cause, then stands the holder down", async () => {
    test.skip(asRoot, "file modes do not bind root");
    const handle = (await acquireLock("daemon"))!;
    chmodSync(handle.file, 0o444);
    restoreMode = () => chmodSync(handle.file, 0o644);
    await new Promise<void>((resolve) => {
      const stop = beginHeartbeat(handle, 10, () => {
        stop();
        resolve();
      });
    });
    await logger().flush();
    const logs = readdirSync(join(env.dir, "logs"))
      .filter((f) => f.startsWith("timeline-"))
      .map((f) => readFileSync(join(env.dir, "logs", f), "utf8"))
      .join("");
    expect(logs).toContain("heartbeat");
    expect(logs).toContain("EACCES");
  });

  test("a release that cannot remove the file rejects with the cause", async () => {
    test.skip(asRoot, "file modes do not bind root");
    const handle = (await acquireLock("daemon"))!;
    const dir = dirname(handle.file);
    chmodSync(dir, 0o555);
    restoreMode = () => chmodSync(dir, 0o755);
    await expect(releaseLock(handle)).rejects.toThrow(/EACCES/);
  });
});
