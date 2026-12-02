import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { spawn } from "child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
import {
  INTEGRATIONS_POLL_LOCK_NAME,
  _resetDaemonStateForTests,
  ensureSchedulerStarted,
  getSchedulerStatus,
  isSchedulerRunning,
  stopScheduler,
} from "../../src/lib/integrations/scheduler/daemon";
import {
  DAEMON_LOCK_NAME,
  acquireLock,
  lockPath,
  readLock,
  releaseLock,
  type LockRecord,
} from "../../src/lib/scheduler/lock";

// 003-poll-daemon-boot (GitLab #56, "Gmail service does not start at boot").
//
// REPRODUCTION, before the fix: the integrations poll daemon was started ONLY
// by `ensureSchedulerStarted()` from three `/api/integrations*` route handlers.
// `src/instrumentation.ts` — where every other daemon is booted — never called
// it, so after a restart nothing polled until a human opened
// Settings → Integrations. And the daemon was not lock-gated, so boot-starting
// it in every server process (Supervisor BASE + PREVIEW, `next dev`) would have
// made each one tick the same job over the same `lastSync` window and emit the
// SAME email event N times:
//
//     export function ensureSchedulerStarted(): void {
//       if (g.__bosIntegrationsDaemon) return;         // ← per-process only
//       const timer = setInterval(() => { void tick(); }, TICK_INTERVAL_MS);
//       ...
//     }
//
// This file pins both halves: the daemon is boot-wired, and exactly one process
// container-wide ticks (dedicated `integrations-poll` lock, heartbeat, stand-down
// on reclaim, reclaim of a dead owner).
//
//     npm run test:unit -- tests/integrations/daemon-election.test.ts

function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error("waitUntil timed out"));
      setTimeout(poll, 10);
    };
    poll();
  });
}

/** Fast timings so a test observes elections/heartbeats in milliseconds. */
const FAST = { tickMs: 100, electionMs: 100, lockMaxAgeMs: 2_000 };

/** Write a lock record straight to disk — i.e. a lock held by "another process". */
function writeForeignRecord(overrides: Partial<LockRecord> = {}): LockRecord {
  const file = lockPath(INTEGRATIONS_POLL_LOCK_NAME);
  mkdirSync(path.dirname(file), { recursive: true });
  const rec: LockRecord = {
    name: INTEGRATIONS_POLL_LOCK_NAME,
    pid: process.pid,
    host: os.hostname(),
    token: "held-by-another-process",
    acquiredAt: Date.now(),
    heartbeatAt: Date.now(),
    ...overrides,
  };
  writeFileSync(file, JSON.stringify(rec, null, 2) + "\n", "utf8");
  return rec;
}

/** A pid that is guaranteed dead: spawn a process and wait for it to exit. */
async function deadPid(): Promise<number> {
  const proc = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = proc.pid!;
  await new Promise<void>((resolve) => proc.on("exit", () => resolve()));
  return pid;
}

test.describe("integrations poll daemon: boot-start + single-owner election (003)", () => {
  test.beforeEach(() => {
    stopScheduler();
    _resetDaemonStateForTests();
  });

  // ── US1: events flow automatically after a restart ──────────────────────

  test("the boot entry point elects an owner and takes the dedicated lock", async () => {
    const { dir, cleanup } = useTestDataDir("integrations-daemon-elect");
    try {
      ensureSchedulerStarted(FAST);
      await waitUntil(() => isSchedulerRunning());

      // FR-003: its own lock file, NOT the 042 job engine's `daemon` lock.
      expect(lockPath(INTEGRATIONS_POLL_LOCK_NAME)).toBe(
        path.join(dir, "scheduler", "integrations-poll.lock"),
      );
      expect(INTEGRATIONS_POLL_LOCK_NAME).not.toBe(DAEMON_LOCK_NAME);
      expect(existsSync(lockPath(DAEMON_LOCK_NAME))).toBe(false);
      expect((await readLock(INTEGRATIONS_POLL_LOCK_NAME))?.pid).toBe(process.pid);
    } finally {
      stopScheduler();
      await cleanup();
    }
  });

  test("the owner ticks and reports running with no settings-page visit", async () => {
    const { cleanup } = useTestDataDir("integrations-daemon-tick");
    try {
      ensureSchedulerStarted(FAST);
      await waitUntil(() => isSchedulerRunning());
      await waitUntil(() => getSchedulerStatus().tickCount > 0);

      const status = getSchedulerStatus();
      expect(status.running).toBe(true);
      expect(status.owner).toBe(true);
      expect(status.ownerPid).toBe(process.pid);
      expect(status.lastTickAt).toBeTruthy();
    } finally {
      stopScheduler();
      await cleanup();
    }
  });

  test("stopScheduler hands the lock back so another process can take over", async () => {
    const { cleanup } = useTestDataDir("integrations-daemon-stop");
    try {
      ensureSchedulerStarted(FAST);
      await waitUntil(() => isSchedulerRunning());

      stopScheduler();
      expect(isSchedulerRunning()).toBe(false);
      expect(existsSync(lockPath(INTEGRATIONS_POLL_LOCK_NAME))).toBe(false);
    } finally {
      stopScheduler();
      await cleanup();
    }
  });

  // The boot wiring itself is asserted against the source of the boot hook:
  // `register()` cannot be unit-loaded (it boots the event kernel, the service
  // manager, git repos and the self-heal spine — none of which belong in a
  // hermetic unit run). The omission this feature fixes was exactly a MISSING
  // line in this file, so the line is what the test pins.
  test("the boot hook starts the integrations poll daemon", () => {
    // The hook (instrumentation.ts) runs the boot steps (src/lib/boot/steps.ts)
    // only past its Node-runtime guard, and one of those steps starts the daemon.
    const hook = readFileSync(path.join(__dirname, "..", "..", "src", "instrumentation.ts"), "utf8");
    const guardAt = hook.indexOf('NEXT_RUNTIME !== "nodejs"');
    const stepsAt = hook.indexOf("@/lib/boot/steps");
    expect(guardAt).toBeGreaterThan(-1);
    // FR-008: reachable only past the Node-runtime guard, so a static build
    // never ticks.
    expect(stepsAt).toBeGreaterThan(guardAt);

    const steps = readFileSync(path.join(__dirname, "..", "..", "src", "lib", "boot", "steps.ts"), "utf8");
    const importAt = steps.indexOf("@/lib/integrations/scheduler/daemon");
    const callAt = steps.indexOf("ensureSchedulerStarted()");
    expect(importAt).toBeGreaterThan(-1);
    expect(callAt).toBeGreaterThan(importAt);
  });

  // ── US2: no duplicate events across server processes ────────────────────

  test("a second process does not start a second ticker while the lock is held", async () => {
    const { cleanup } = useTestDataDir("integrations-daemon-single-owner");
    try {
      ensureSchedulerStarted(FAST);
      await waitUntil(() => isSchedulerRunning());
      const ownerToken = (await readLock(INTEGRATIONS_POLL_LOCK_NAME))?.token;

      // Simulate a SECOND server process: empty in-memory state, same lock file
      // on disk (this is precisely what `runtimeStatus` being per-process means).
      _resetDaemonStateForTests();
      expect(isSchedulerRunning()).toBe(false);

      ensureSchedulerStarted(FAST);
      await new Promise((r) => setTimeout(r, 400));
      expect(isSchedulerRunning()).toBe(false);
      // The owner's lock is untouched — no second acquisition, no second ticker.
      expect((await readLock(INTEGRATIONS_POLL_LOCK_NAME))?.token).toBe(ownerToken);
    } finally {
      stopScheduler();
      await cleanup();
    }
  });

  test("the owner stands down when its lock is reclaimed underneath it", async () => {
    const { cleanup } = useTestDataDir("integrations-daemon-standdown");
    try {
      ensureSchedulerStarted(FAST);
      await waitUntil(() => isSchedulerRunning());

      // Another process reclaimed us (we were paused past the staleness window)
      // and linked its own record. Our next heartbeat must notice and stop.
      const foreign = writeForeignRecord();
      await waitUntil(() => !isSchedulerRunning(), 3_000);

      expect(getSchedulerStatus().owner).toBe(false);
      // We never delete a lock that is no longer ours.
      expect((await readLock(INTEGRATIONS_POLL_LOCK_NAME))?.token).toBe(foreign.token);
    } finally {
      stopScheduler();
      await cleanup();
    }
  });

  test("a lock left behind by a dead owner is reclaimed and polling resumes", async () => {
    const { cleanup } = useTestDataDir("integrations-daemon-reclaim");
    try {
      writeForeignRecord({ pid: await deadPid() });

      ensureSchedulerStarted(FAST);
      await waitUntil(() => isSchedulerRunning(), 3_000);
      expect((await readLock(INTEGRATIONS_POLL_LOCK_NAME))?.pid).toBe(process.pid);
    } finally {
      stopScheduler();
      await cleanup();
    }
  });

  // ── US3: the settings-page path stays a safe fallback ───────────────────

  test("the settings-page fallback is a no-op on a non-owner", async () => {
    const { cleanup } = useTestDataDir("integrations-daemon-fallback-noop");
    try {
      // Held by "another process" — a live, heartbeating owner.
      const held = await acquireLock(INTEGRATIONS_POLL_LOCK_NAME, { maxAgeMs: 2_000 });
      expect(held).not.toBeNull();

      // GET /api/integrations on this process.
      ensureSchedulerStarted(FAST);
      await new Promise((r) => setTimeout(r, 400));

      expect(isSchedulerRunning()).toBe(false);
      expect((await readLock(INTEGRATIONS_POLL_LOCK_NAME))?.token).toBe(held!.token);
      // …and the status still reports the daemon as running container-wide.
      const status = getSchedulerStatus();
      expect(status.running).toBe(true);
      expect(status.owner).toBe(false);
      expect(status.ownerPid).toBe(held!.pid);

      await releaseLock(held!);
    } finally {
      stopScheduler();
      await cleanup();
    }
  });

  test("the settings-page fallback still starts the daemon when nobody owns it", async () => {
    const { cleanup } = useTestDataDir("integrations-daemon-fallback-start");
    try {
      expect(existsSync(lockPath(INTEGRATIONS_POLL_LOCK_NAME))).toBe(false);

      ensureSchedulerStarted(FAST);
      await waitUntil(() => isSchedulerRunning());
      expect(getSchedulerStatus().running).toBe(true);
    } finally {
      stopScheduler();
      await cleanup();
    }
  });
});
