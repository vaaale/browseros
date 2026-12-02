import "server-only";
import { currentVersionLabel, logger } from "@/lib/logging";
import {
  acquireLock,
  beginHeartbeat,
  isReclaimable,
  readLock,
  releaseLockSync,
  type LockHandle,
  type LockRecord,
} from "@/lib/scheduler/lock";
import { collectRunnableJobs, listJobStatus, runJobOnce } from "./jobs";
import { retireExpiredPreviousSecrets } from "../webhooks/manager";
import type { SchedulerStatus } from "./types";

// Integrations polling daemon.
//
// Lifecycle (003-poll-daemon-boot):
//   - `ensureSchedulerStarted()` is the ONE entry point, called from the server
//     boot hook (src/instrumentation.ts) and, as a fallback, from every
//     `/api/integrations*` route handler. It is idempotent.
//   - It does not start ticking directly: it stands in an election for the
//     container-wide `integrations-poll` lock and only the WINNER ticks. Losers
//     keep re-electing, so a crashed owner is taken over rather than leaving
//     polling wedged.
//   - Interval is unref'd so it never keeps the Node process alive on its own
//     (Next dev / prod would exit anyway on SIGINT; test runners can too).
//   - TICK_INTERVAL_MS is deliberately larger than MIN_INTERVAL_SEC (which
//     bounds per-job intervals): the daemon checks eligibility on every tick,
//     so a coarse tick keeps CPU low and jobs still fire within a few seconds
//     of their scheduled time.
//
// Why the election is not optional. Before 003 the daemon started lazily on the
// first `GET /api/integrations`, which meant a restart delivered NO integration
// events until a human opened Settings → Integrations (GitLab #56). Boot-starting
// it is the fix — but EVERY server process runs the boot hook (the Supervisor
// keeps a BASE and, while previewing a branch, a PREVIEW alive; `next dev` adds
// more), and this daemon is not safe to run twice:
//
//   - `runtimeStatus` in ./jobs.ts is a module-level Map, i.e. PER PROCESS. Its
//     "did we already poll this recently?" guard is empty in a freshly booted
//     process, so every process finds the same job immediately eligible.
//   - `runJobOnce()` reads `lastSync`, polls with `since = lastSync`, then
//     writes it back — a read-then-write with no cross-process atomicity.
//
// So N booting processes would poll the SAME window and emit the same
// `com.bos.gsuite.email.received` event N times. Boot-start without gating turns
// "no events after a restart" into "duplicate events after a restart", which is
// strictly worse. The gate is the lock, and it is the same mechanism 042 already
// uses for the job engine — see src/lib/scheduler/engine.ts LAYER 1.
//
// Failure isolation: one job's exception must not stop the daemon. `runJobOnce`
// reports its errors as results already, and each iteration is still wrapped so
// an unexpected throw is logged with its cause instead of killing the loop.
//
// Each tick also retires webhook secrets whose rotation grace is over
// (`retireExpiredPreviousSecrets`, webhooks/manager.ts) — one elected process,
// so the routing index is not rewritten by every server process at once.

const LOG = "integrations.scheduler";

const TICK_INTERVAL_MS = 15_000;

// Fire once shortly after winning the election so we don't wait a full interval
// for the first tick — helpful right after enabling polling in the UI.
const FIRST_TICK_DELAY_MS = 500;

/**
 * This daemon's OWN lock (FR-003). Deliberately NOT `DAEMON_LOCK_NAME`
 * ("daemon"), which the 042 job engine holds: sharing one lock would couple the
 * two daemons to a single owner process, so whichever lost would stop doing its
 * unrelated work. `lockPath()` resolves this to
 * `<canonical data>/scheduler/integrations-poll.lock`.
 */
export const INTEGRATIONS_POLL_LOCK_NAME = "integrations-poll";

// Lock timings, mirroring engine.ts's. The owner refreshes every HEARTBEAT_MS;
// a record older than LOCK_MAX_AGE_MS (or one whose PID is provably gone) is
// reclaimable. The gap between them absorbs a slow tick or a long GC pause
// without handing the daemon over. Losers re-run the election every
// ELECTION_MS, which bounds how long polling pauses after the owner dies.
const LOCK_MAX_AGE_MS = 60_000;
const HEARTBEAT_MS = 15_000;
const ELECTION_MS = 30_000;

interface DaemonState {
  /** True only when THIS process won the lock and is ticking. */
  running: boolean;
  timer: NodeJS.Timeout | null;
  startedAt: number | null;
  lastTickAt?: number;
  tickCount: number;
  tickMs: number;
  /** This process asked for a daemon and has not stopped it, so it keeps
   *  standing in the election even while it loses. */
  wanted: boolean;
  electing: boolean;
  electionTimer: NodeJS.Timeout | null;
  lock: LockHandle | null;
  stopHeartbeat: (() => void) | null;
  lockMaxAgeMs: number;
  heartbeatMs: number;
  electionMs: number;
  /** The holder seen by the last election we LOST — see getSchedulerStatus(). */
  lastSeenOwner: LockRecord | null;
}

// Lives on globalThis (same pattern as scheduler/engine.ts) so every module
// instance shares ONE daemon. Two reasons, both load-bearing: a dev hot-reload
// gets the SAME daemon instead of orphaning the old interval (an orphaned timer
// ticks forever and pins its entire stale module graph in memory), and Next dev
// (Turbopack) compiles instrumentation.ts and the route handlers into SEPARATE
// module graphs — with a module-level `let`, the boot copy would tick while the
// route copy reported `running: false` and started a second ticker.
const g = globalThis as unknown as { __bosIntegrationsDaemon?: DaemonState };

function freshState(): DaemonState {
  return {
    running: false,
    timer: null,
    startedAt: null,
    tickCount: 0,
    tickMs: TICK_INTERVAL_MS,
    wanted: false,
    electing: false,
    electionTimer: null,
    lock: null,
    stopHeartbeat: null,
    lockMaxAgeMs: LOCK_MAX_AGE_MS,
    heartbeatMs: HEARTBEAT_MS,
    electionMs: ELECTION_MS,
    lastSeenOwner: null,
  };
}

const state: DaemonState = (g.__bosIntegrationsDaemon ??= freshState());

/** True once THIS process has won the election and its interval is active. */
export function isSchedulerRunning(): boolean {
  return state.running;
}

/**
 * Ask this process to run the polling daemon. Idempotent — safe to call from
 * the boot hook and from every `/api/integrations*` route handler; a call made
 * while already running, or while already standing in the election, returns
 * immediately (the contract those routes have always relied on).
 *
 * It ticks only if it wins the `integrations-poll` lock. Otherwise it keeps
 * re-electing, so the settings-page path stays a safe fallback (FR-005): on a
 * non-owner it never starts a second ticker, and when nobody owns the lock it
 * starts the daemon here exactly as the old lazy path did.
 *
 * `opts` exists for tests (and a tighter deployment); production callers pass
 * nothing, so the signature the routes use is unchanged.
 */
export function ensureSchedulerStarted(
  opts: { tickMs?: number; electionMs?: number; lockMaxAgeMs?: number } = {},
): void {
  if (state.running || state.electionTimer) return;
  state.tickMs = opts.tickMs ?? TICK_INTERVAL_MS;
  state.electionMs = opts.electionMs ?? ELECTION_MS;
  state.lockMaxAgeMs = opts.lockMaxAgeMs ?? LOCK_MAX_AGE_MS;
  // Always refresh several times inside the staleness window, so a caller that
  // shortens lockMaxAgeMs cannot end up losing its own lock between heartbeats.
  state.heartbeatMs = Math.max(500, Math.min(HEARTBEAT_MS, Math.floor(state.lockMaxAgeMs / 4)));
  state.wanted = true;
  void runElection();
  state.electionTimer = setInterval(() => void runElection(), state.electionMs);
  state.electionTimer.unref?.();
}

/**
 * Compete for the poll lock. A loser records who holds it (for status) and
 * tries again on the next election, which is what makes a crashed owner
 * recoverable rather than a permanent outage.
 */
async function runElection(): Promise<void> {
  if (!state.wanted || state.running || state.electing) return;
  state.electing = true;
  try {
    const lock = await acquireLock(INTEGRATIONS_POLL_LOCK_NAME, {
      maxAgeMs: state.lockMaxAgeMs,
      label: currentVersionLabel(),
    });
    if (!lock) {
      state.lastSeenOwner = await readLock(INTEGRATIONS_POLL_LOCK_NAME);
      return; // someone else owns it; try again next election
    }
    state.lock = lock;
    state.lastSeenOwner = null;
    beginTicking();
  } catch (err) {
    logger().error(LOG, "poll daemon election failed", err);
  } finally {
    state.electing = false;
  }
}

function beginTicking(): void {
  state.running = true;
  state.startedAt = Date.now();
  logger().info(LOG, "poll daemon starting (elected owner)", {
    tickMs: state.tickMs,
    pid: process.pid,
  });
  state.stopHeartbeat = beginHeartbeat(state.lock!, state.heartbeatMs, () => {
    // We were reclaimed (e.g. this process was suspended past the max age).
    // Stand down immediately rather than poll alongside the new owner and emit
    // every event twice.
    logger().error(LOG, "poll lock lost — standing down", undefined, { pid: process.pid });
    standDown();
  });
  state.timer = setInterval(() => void tick(), state.tickMs);
  state.timer.unref?.();
  setTimeout(() => {
    if (state.running) void tick();
  }, Math.min(FIRST_TICK_DELAY_MS, state.tickMs)).unref?.();
}

/**
 * Stop ticking but stay in the election (used when the lock is taken away).
 * The lock is NOT released here: it is no longer ours to release — the new
 * owner holds it, and `releaseLockSync` would refuse anyway.
 */
function standDown(): void {
  if (state.timer) clearInterval(state.timer);
  state.timer = null;
  state.stopHeartbeat?.();
  state.stopHeartbeat = null;
  state.lock = null;
  state.running = false;
}

/**
 * Stop the daemon and leave the election. Test/hot-reload only — production
 * callers never stop it. The lock is released synchronously so the next process
 * can take over immediately (and so a test's teardown never leaks a lock into
 * the following test).
 */
export function stopScheduler(): void {
  if (!state.wanted && !state.running) return;
  state.wanted = false;
  if (state.electionTimer) clearInterval(state.electionTimer);
  state.electionTimer = null;
  const lock = state.lock;
  standDown();
  state.lastSeenOwner = null;
  if (lock) releaseLockSync(lock);
}

/**
 * Manually run a single tick. Used by the /api/integrations/scheduler POST
 * endpoint (developer-only) and by tests. Never throws.
 *
 * Deliberately NOT gated on ownership: it is an explicit, one-shot operator
 * action, exactly as it was before the election existed. The election gates the
 * recurring interval, which is what could duplicate events on its own.
 */
export async function tick(): Promise<void> {
  state.lastTickAt = Date.now();
  state.tickCount += 1;
  // Webhook secrets whose rotation grace is over leave the store and the
  // Bastion's routing index (retireExpiredPreviousSecrets logs each failure
  // with its cause and the next tick retries it). First, and independent of
  // polling: a webhook-only deployment polls nothing.
  await retireExpiredPreviousSecrets(state.lastTickAt);
  let jobs: Awaited<ReturnType<typeof collectRunnableJobs>>;
  try {
    jobs = await collectRunnableJobs(state.lastTickAt);
  } catch (err) {
    // Contained: an unreadable integration state must not kill the daemon's
    // interval; the next tick reads it again.
    logger().error(LOG, "could not collect the poll jobs for this tick", err);
    return;
  }
  // Run jobs sequentially — each poll may hit the same OAuth refresh; there's
  // no upside to parallelising a handful of adapters. Kept as `for...of` so a
  // later change can `Promise.allSettled(...)` without a big refactor.
  for (const job of jobs) {
    try {
      await runJobOnce(job.integrationId, job.serviceId);
    } catch (err) {
      // runJobOnce is documented not to throw; if it does, the other jobs
      // still run, and this one is logged with its cause.
      logger().error(LOG, "poll job threw", err, { integrationId: job.integrationId, serviceId: job.serviceId });
    }
  }
}

/**
 * Snapshot the daemon's current status. Called by /api/integrations/scheduler GET.
 *
 * `running` is the CONTAINER-WIDE answer, not this process's: a process that
 * lost the election is not ticking, but polling is very much running. Without
 * that distinction the settings page would report "daemon stopped" whenever its
 * request happened to be served by a non-owner (engine.ts solves the same
 * problem with an async `readDaemonStatus()`; this stays synchronous — the
 * route's response shape is unchanged — by reusing the record the last lost
 * election already read, re-checked against the same staleness rule the
 * election uses so status never claims an owner that is about to be reclaimed).
 */
export function getSchedulerStatus(): SchedulerStatus {
  const jobs = listJobStatus();
  if (state.running) {
    return {
      running: true,
      owner: true,
      ...(state.lock ? { ownerPid: state.lock.pid } : {}),
      lastTickAt: state.lastTickAt,
      tickCount: state.tickCount,
      jobs,
    };
  }
  const rec = state.lastSeenOwner;
  if (rec && !isReclaimable(rec, state.lockMaxAgeMs)) {
    return { running: true, owner: false, ownerPid: rec.pid, tickCount: state.tickCount, jobs };
  }
  return { running: false, owner: false, tickCount: state.tickCount, jobs };
}

/**
 * Test-only: forget this process's daemon state WITHOUT releasing the lock —
 * i.e. simulate a SECOND server process, whose in-memory state is empty while
 * the first one's lock file is still on disk. That asymmetry is the whole point
 * of the feature (`runtimeStatus` in ./jobs.ts is per-process too), so it has to
 * be reproducible in a single test process.
 */
export function _resetDaemonStateForTests(): void {
  if (state.timer) clearInterval(state.timer);
  if (state.electionTimer) clearInterval(state.electionTimer);
  state.stopHeartbeat?.();
  Object.assign(state, freshState());
}
