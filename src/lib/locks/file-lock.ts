import "server-only";
import { promises as fs, existsSync, readFileSync, unlinkSync } from "fs";
import os from "os";
import path from "path";
import { randomUUID } from "crypto";
import { canonicalDataDir } from "@/os/data-dir";
import { parseJsonOrUndefined } from "@/lib/safe-parse";
import { logger } from "@/lib/logging";

// ── THE cross-process file lock ───────────────────────────────────────────
//
// One implementation, for every caller that needs two BOS processes to agree
// (063 FR-001). It was built for the job engine (042) and moved here when
// conversations needed the same thing — not copied, because a second lock
// implementation beside a correct one is how the next reader picks the wrong
// one (AGENTS.md §1.3).
//
// Callers: the scheduler (`src/lib/scheduler/lock.ts`, namespace "scheduler"),
// conversations (`src/lib/locks/conversation-lock.ts`) and the cloned-voice
// record (`src/lib/voice/voices.ts`, 066) — the last two through `withLock`.
//
// Why it exists (042-scheduler-daemon-lock): every Node server process runs
// `register()` in src/instrumentation.ts, and therefore used to start its own
// scheduler daemon. The Supervisor keeps at least two such processes alive (a
// BASE plus, while a feature branch is previewed, a PREVIEW), and `next dev`
// adds more. All of them ticked the same due job in the same ~60s window, so a
// non-idempotent job (the "Daily Review") launched N concurrent runs. The
// engine's only guards — a module-level `runningJobIds` Set and a per-process
// `globalThis` daemon singleton — are invisible across process boundaries.
//
// The fix needs a lock that is (a) shared by every process in the container and
// (b) genuinely atomic. Both properties come from the filesystem:
//
//   ATOMICITY. A lock is ONLY ever granted by `fs.link(staged, lockFile)`.
//   link(2) fails with EEXIST if the target exists, and does so atomically —
//   there is no read-then-write gap for a second process to slip through. (We
//   link a pre-written staging file rather than open(…, "wx") + write so the
//   lock file is never observable in a half-written, "no owner yet" state.)
//
//   SHARING. Lock files live under `lockRoot()` — see below.
//
// Liveness. A holder that crashes must not wedge scheduling forever, so every
// record carries `pid` + `heartbeatAt` and holders refresh the heartbeat while
// they work. A record is reclaimable when its heartbeat has aged out, or (same
// host only) when its PID is provably gone.

/** The on-disk lock file contents. Small, human-readable, and safe to `cat`. */
export interface LockRecord {
  /** Lock name, duplicated into the body so a stray file identifies itself. */
  name: string;
  pid: number;
  /** `os.hostname()`. PID liveness only means something on the same host. */
  host: string;
  /** Unique per acquisition — the authority for "is this lock still mine?". */
  token: string;
  acquiredAt: number;
  heartbeatAt: number;
  /** Which BOS version/process took it (BOS_VERSION_LABEL), for debugging. */
  label?: string;
}

/** Proof of ownership. Pass it back to refresh/release. */
export interface LockHandle {
  name: string;
  file: string;
  token: string;
  pid: number;
}

export interface AcquireOptions {
  /** A record whose heartbeat is at least this old is reclaimable. */
  maxAgeMs?: number;
  label?: string;
}

/** Default staleness window. Holders heartbeat far more often than this. */
export const DEFAULT_LOCK_MAX_AGE_MS = 60_000;

/**
 * Where lock files live: the container's canonical data root.
 *
 * A lock's NAME carries its namespace (`scheduler/daemon`,
 * `conversations/<id>.write`) and slashes become nested directories, so a
 * namespace needs no parameter of its own — and the scheduler's files stay
 * exactly where they have always been.
 *
 * That last part is not tidiness. The Supervisor shares one canonical `data/`
 * across versions, so during a promote an old process and a new one are both
 * alive. A new one looking for `locks/scheduler/daemon` while an old one held
 * `scheduler/daemon` would mean both hold "the" daemon lock and both fire
 * every due job — the precise failure 042 exists to prevent, reintroduced by
 * a refactor nobody would connect to it (063 ADR-2).
 *
 * BOS_CANONICAL_DATA, not BOS_DATA_DIR, when both are set. The two racing
 * processes in production are the Supervisor's BASE and PREVIEW, and those have
 * DIFFERENT BOS_DATA_DIRs (a preview runs on a throwaway hardlink clone of the
 * data dir — tools/supervisor/lib/proc.mjs) while sharing one
 * BOS_CANONICAL_DATA. A BOS_DATA_DIR-rooted lock would therefore not dedup the
 * exact case this feature exists to fix: both versions carry a copy of the same
 * job id and would each fire it. Canonical rooting is also what os/vfs.ts does
 * for state that must survive a preview clone being discarded, and it sidesteps
 * hardlink-clone aliasing (a clone hardlinks existing files, so a lock created
 * before the clone would appear pre-held inside it).
 *
 * Outside the Supervisor, BOS_CANONICAL_DATA is unset and this is just
 * `dataDir()/scheduler` — i.e. per user container, exactly as intended.
 * `canonicalDataDir()` states that rule once for every caller (057 FR-012).
 * Resolved per call, never cached: tests override the env after import.
 */
export function lockRoot(): string {
  return canonicalDataDir();
}

const isNotFound = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";

/** The lock file backing `name` (slashes in the name become nested dirs). */
export function lockPath(name: string): string {
  const safe = name
    .split("/")
    .map((seg) => seg.replace(/[^A-Za-z0-9._-]/g, "_"))
    .filter((seg) => seg.length > 0 && seg !== "." && seg !== "..")
    .join(path.sep);
  if (!safe) throw new Error(`Invalid lock name: ${name}`);
  return path.join(lockRoot(), `${safe}.lock`);
}

/** The daemon-ownership lock: whoever holds it runs THE scheduler daemon. */
export const DAEMON_LOCK_NAME = "daemon";

/** Per-job dispatch lock, so one due job runs once container-wide. */
export function jobLockName(jobId: string): string {
  return `job-locks/${jobId}`;
}

/**
 * Is `pid` still running?
 *
 * `process.kill(pid, 0)` sends no signal, it only performs the permission +
 * existence check:
 *   - ESRCH  → no such process → dead.
 *   - EPERM  → the process exists but belongs to another user → ALIVE. Treating
 *              this as dead would let one container's user steal a lock that is
 *              genuinely held.
 * Anything else (including Windows, where the call is emulated) is treated as
 * alive: refusing to reclaim is always the safe direction — the heartbeat check
 * still expires a truly dead holder.
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** A record, or null when the text is not one — a truncated or half-written
 *  leftover from a hard kill, which `isReclaimable` treats as no live holder. */
function parseRecord(raw: string): LockRecord | null {
  const rec = parseJsonOrUndefined(raw) as LockRecord | undefined;
  if (typeof rec?.token !== "string" || typeof rec?.pid !== "number") return null;
  if (typeof rec.heartbeatAt !== "number") return null;
  return rec;
}

/** The current holder of `name`, or null if the lock is free (no file) or its
 *  record is not one. A file that cannot be READ is an error — it is never
 *  "free", or a second process could believe it won the election. */
export async function readLockAt(file: string): Promise<LockRecord | null> {
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
  return parseRecord(raw);
}

export async function readLock(name: string): Promise<LockRecord | null> {
  return readLockAt(lockPath(name));
}

/**
 * May we take a lock away from the process described by `rec`?
 *
 * A malformed/truncated record (`null`) counts as reclaimable — that is a
 * half-written leftover from a hard kill, not a live holder.
 */
export function isReclaimable(rec: LockRecord | null, maxAgeMs: number, now = Date.now()): boolean {
  if (!rec) return true;
  if (now - rec.heartbeatAt >= maxAgeMs) return true;
  // A dead PID is reclaimed immediately (no need to wait out the heartbeat),
  // but only when the record was written on THIS host: PIDs from another
  // machine/container sharing the directory are meaningless numbers here.
  if (rec.host === os.hostname() && !isPidAlive(rec.pid)) return true;
  return false;
}

/** Read a record together with the inode that held it (see `stealStale`).
 *  Null when the file vanished first; any other failure is an error. */
async function readHeld(file: string): Promise<{ rec: LockRecord | null; ino: bigint } | null> {
  let handle;
  try {
    handle = await fs.open(file, "r");
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
  try {
    const [st, raw] = await Promise.all([handle.stat({ bigint: true }), handle.readFile("utf8")]);
    return { rec: parseRecord(raw), ino: st.ino };
  } finally {
    await handle.close();
  }
}

/**
 * Remove a stale lock file so the caller can re-compete for it.
 *
 * `rename` — not `unlink` — because rename of the SOURCE is itself atomic: when
 * several processes spot the same stale record, exactly one rename succeeds and
 * the rest get ENOENT. That matters because the loser must NOT go on to delete
 * whatever file has replaced it. The inode check before the rename adds the
 * second half of that guarantee: we only ever displace the exact file we read
 * and judged stale, never a fresh lock that was linked in the meantime (a new
 * holder always links a NEW file, so a changed inode means "someone beat us").
 */
async function stealStale(file: string, ino: bigint): Promise<void> {
  try {
    const st = await fs.stat(file, { bigint: true });
    if (st.ino !== ino) return; // replaced under us — re-read on the next pass
  } catch (err) {
    if (isNotFound(err)) return; // already gone
    throw err;
  }
  const stolen = `${file}.stale.${process.pid}.${randomUUID()}`;
  try {
    await fs.rename(file, stolen);
  } catch (err) {
    if (isNotFound(err)) return; // another process reclaimed it first
    throw err;
  }
  await fs.rm(stolen, { force: true });
}

/**
 * Try to take `name`. Returns a handle on success, null if someone else holds
 * it. Never throws for ordinary contention.
 *
 * The whole acquisition is one atomic `link()`; the surrounding loop only exists
 * to retry after reclaiming a stale record (and to re-check who won that race).
 */
export async function acquireLock(name: string, opts: AcquireOptions = {}): Promise<LockHandle | null> {
  return acquireLockAt(lockPath(name), name, opts);
}

/**
 * The same grant, at an explicit PATH.
 *
 * Most locks are named and live under the canonical data root. A few belong
 * somewhere else because the thing they protect is somewhere else: a git
 * repo's lock is `<repo>/.git-lock`, which is what makes two processes
 * operating on the SAME repo share it and two processes on different
 * worktrees not (063 §2.3).
 *
 * Rooting those in canonical data instead would be worse in both directions:
 * it would make a lock depend on an env var that has nothing to do with the
 * repo, and — since `canonicalDataDir()` falls back to `<cwd>/data` — it would
 * silently share one lock directory between every parallel test worker.
 */
export async function acquireLockAt(file: string, name: string, opts: AcquireOptions = {}): Promise<LockHandle | null> {
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_LOCK_MAX_AGE_MS;
  await fs.mkdir(path.dirname(file), { recursive: true });

  // Three passes is enough for any real contention: pass 1 competes, pass 2
  // competes again after one reclaim, pass 3 settles who won that reclaim.
  for (let attempt = 0; attempt < 3; attempt++) {
    const now = Date.now();
    const record: LockRecord = {
      name,
      pid: process.pid,
      host: os.hostname(),
      token: randomUUID(),
      acquiredAt: now,
      heartbeatAt: now,
      ...(opts.label ? { label: opts.label } : {}),
    };
    const staged = `${file}.staged.${process.pid}.${record.token}`;
    await fs.writeFile(staged, JSON.stringify(record, null, 2) + "\n", "utf8");
    try {
      await fs.link(staged, file); // ← the atomic step. EEXIST = someone holds it.
      return { name, file, token: record.token, pid: record.pid };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    } finally {
      await fs.rm(staged, { force: true });
    }

    const held = await readHeld(file);
    if (!held) continue; // vanished between link and read — compete again
    if (!isReclaimable(held.rec, maxAgeMs)) return null; // legitimately held
    await stealStale(file, held.ino);
  }
  return null;
}

/**
 * Refresh our heartbeat. Returns false if the lock is no longer ours — the
 * caller MUST then stop acting as the owner (stand the daemon down / stop
 * treating a job as claimed). This is how a holder discovers it was reclaimed
 * (e.g. it was paused past `maxAgeMs` and another process took over).
 *
 * A heartbeat that cannot be read or written REJECTS with the cause: it is not
 * "lost" (nobody took the lock), and reading it as lost made the holder stand
 * down with no reason recorded anywhere.
 *
 * Written in place, keeping the inode, so a concurrent reclaimer's inode check
 * still refers to the same lock generation.
 */
export async function refreshLock(handle: LockHandle): Promise<boolean> {
  // The handle's FILE, not its name. A path-addressed lock (a git repo's
  // `.git-lock`) has a name that describes it rather than locating it, so
  // re-deriving the path from the name would look at the wrong file — and
  // "not ours" is the answer that leaves the real lock behind forever.
  const rec = await readLockAt(handle.file);
  if (!rec || rec.token !== handle.token) return false;
  await fs.writeFile(
    handle.file,
    JSON.stringify({ ...rec, heartbeatAt: Date.now() }, null, 2) + "\n",
    "utf8",
  );
  return true;
}

/** Who holds a lock a caller gave up waiting for. */
export interface LockHolder {
  pid: number;
  host: string;
  heldForMs: number;
  label?: string;
}

const LOCK_RETRY_MS = 25;

/** Run `fn` holding `name`: retry until `waitMs`, then fail with `busy(holder)`
 *  naming who has it; release however `fn` ends.
 *
 *  Failing rather than waiting forever (063 C-1): an indefinite wait is
 *  indistinguishable at the UI from BOS having hung. The release is in a
 *  `finally` AND the lock has a staleness window — the first covers a throw,
 *  only the second covers the process dying mid-section. The ONE wait policy
 *  for a short read-modify-write; a caller names only its error. */
export async function withLock<T>(
  name: string,
  opts: { waitMs: number; busy: (holder: LockHolder | null) => Error },
  fn: () => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + opts.waitMs;
  let handle: LockHandle | null;
  for (;;) {
    handle = await acquireLock(name, { label: process.env.BOS_VERSION_LABEL });
    if (handle) break;
    if (Date.now() >= deadline) {
      const rec = await readLock(name);
      throw opts.busy(rec ? { pid: rec.pid, host: rec.host, heldForMs: Date.now() - rec.acquiredAt, label: rec.label } : null);
    }
    await new Promise<void>((r) => setTimeout(r, LOCK_RETRY_MS));
  }
  try {
    return await fn();
  } finally {
    await releaseLock(handle);
  }
}

/** Release a lock we hold. A lock that is no longer ours is left alone; a file
 *  that cannot be removed rejects with the cause. */
export async function releaseLock(handle: LockHandle): Promise<void> {
  const rec = await readLockAt(handle.file);
  if (!rec || rec.token !== handle.token) return;
  await fs.rm(handle.file, { force: true });
}

/** Synchronous release, for `stopDaemon()` and process-exit paths.
 *
 *  A failure here is logged with its cause and NOT thrown — a deliberate
 *  containment: the callers are shutdown paths that cannot act on it, and a
 *  leftover file is reclaimed by the heartbeat check once it ages out
 *  (`isReclaimable`). An already-removed file is not a failure. */
export function releaseLockSync(handle: LockHandle): void {
  try {
    if (!existsSync(handle.file)) return;
    const rec = parseRecord(readFileSync(handle.file, "utf8"));
    if (!rec || rec.token !== handle.token) return;
    unlinkSync(handle.file);
  } catch (err) {
    if (isNotFound(err)) return;
    logger().error("locks", `could not release lock ${handle.name}; it will be reclaimed once its heartbeat ages out`, err, {
      file: handle.file,
    });
  }
}

/**
 * Keep `handle` alive on a timer for as long as the holder is working. Returns
 * a stop function. `onLost` fires (once) if a refresh shows the lock was taken.
 */
export function beginHeartbeat(
  handle: LockHandle,
  intervalMs: number,
  onLost?: () => void,
): () => void {
  let stopped = false;
  const lose = () => {
    stopped = true;
    clearInterval(timer);
    onLost?.();
  };
  const timer = setInterval(() => {
    void refreshLock(handle).then(
      (ok) => {
        if (ok || stopped) return;
        lose();
      },
      (err) => {
        if (stopped) return;
        // The holder can no longer prove it owns the lock, so it stands down
        // (another process reclaims it once the heartbeat ages out) — and the
        // cause is recorded, never just "lost".
        logger().error("locks", `lock ${handle.name}: heartbeat could not be written; standing down`, err, { file: handle.file });
        lose();
      },
    );
  }, intervalMs);
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

/** Delete a job's lock file outright (used when the job itself is deleted).
 *  An absent file is fine (`force`); one that cannot be removed rejects. */
export async function discardLock(name: string): Promise<void> {
  await fs.rm(lockPath(name), { force: true });
}
