import "server-only";
import path from "node:path";
import { acquireLockAt, readLockAt, releaseLock, type LockHandle } from "@/lib/locks/file-lock";
import { gitLogger } from "./logging";

// GitLock — serialises ALL git operations per-repo. Different repos can run in
// parallel; operations on the SAME repo are queued.
//
// TWO LAYERS, because there are two questions:
//   - within this process, the in-memory queue below, which is cheap and
//     orders callers without touching the disk;
//   - across processes, THE cross-process lock (`src/lib/locks/file-lock.ts`).
//
// The second layer used to be a `.git-lock` file written with a plain
// `fs.writeFile` after consulting only the in-memory map (063 §2.3). It never
// excluded anyone: two processes each saw nothing in their own map, both
// proceeded, and the second simply overwrote the first's record. The spec
// stores under BOS_SPECS_ROOT are shared, and auto-push, reconcile and
// remote-sync all take this lock on them from whichever process is running, so
// base and a preview could both be mid-fetch on one repo.
//
// Deadlock prevention: if two operations on different repos both need a shared
// resource (e.g. bare cache), callers should acquire locks in alphabetical order
// of `repoPath`. The GitLock itself does NOT enforce ordering — that is the
// caller's responsibility.

export type ReleaseFn = () => Promise<void>;

/** A repo whose cross-process lock could not be taken in time, and who has it. */
export class RepoBusyError extends Error {
  constructor(
    readonly repoPath: string,
    readonly holder: { pid: number; host: string; heldForMs: number } | null,
  ) {
    super(
      holder
        ? `git operations on ${repoPath} are held by pid ${holder.pid} on ${holder.host}, for ${Math.round(holder.heldForMs / 1000)}s`
        : `git operations on ${repoPath} are held by another process`,
    );
    this.name = "RepoBusyError";
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Take the repo's cross-process lock, retrying until LOCK_TIMEOUT_MS.
 *
 *  Waiting, not failing fast: a git fetch legitimately takes seconds, and the
 *  caller's alternative to waiting is a failed sync. The bound is the same
 *  timeout the in-process auto-release uses, so the two cannot disagree about
 *  how long an operation is allowed to be. */
async function acquireWithWait(file: string, operation: string, repoPath: string): Promise<LockHandle> {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    const handle = await acquireLockAt(file, `git:${repoPath}`, { maxAgeMs: LOCK_TIMEOUT_MS, label: operation });
    if (handle) return handle;
    if (Date.now() >= deadline) {
      const rec = await readLockAt(file);
      throw new RepoBusyError(repoPath, rec ? { pid: rec.pid, host: rec.host, heldForMs: Date.now() - rec.acquiredAt } : null);
    }
    await sleep(25);
  }
}

interface LockRecord {
  holder: string;
  acquiredAt: number;
  timeout: NodeJS.Timeout | null;
  /** Proof of the cross-process half, released with the in-process half. */
  handle: LockHandle;
}

const LOCK_TIMEOUT_MS = 30_000;

function normaliseRepo(repoPath: string): string {
  return path.resolve(repoPath);
}

export const LOCK_FILE = ".git-lock";

/** Where a repo's lock lives: IN THE REPO.
 *
 *  Unchanged from before 063 — the location was always right, and only the
 *  acquire was broken. Two processes working on the same repo path share this
 *  file; two on different worktrees do not, which is exactly the scope a git
 *  lock wants. Rooting it in canonical data instead would tie a repo's lock to
 *  an env var that has nothing to do with the repo. */
function lockFilePath(repoPath: string): string {
  return path.join(normaliseRepo(repoPath), LOCK_FILE);
}







export class GitLock {
  /** In-memory queue per repo. Each queue entry holds a deferred resolve. */
  private queues = new Map<string, Array<() => void>>();
  /** Currently held locks. */
  private held = new Map<string, LockRecord>();

  /**
   * Acquire a lock for `repoPath`. Resolves with a `release` function when
   * the lock is obtained. The lock is automatically released after
   * `LOCK_TIMEOUT_MS` with a warning.
   */
  async acquire(repoPath: string, operation: string): Promise<ReleaseFn> {
    const key = normaliseRepo(repoPath);

    // LAYER 1 — this process. Cheap, and it means the process contends for the
    // cross-process lock once rather than once per waiting caller.
    const current = this.held.get(key);
    if (current) {
      await new Promise<void>((resolve) => {
        const q = this.queues.get(key);
        if (q) q.push(resolve);
        else this.queues.set(key, [resolve]);
      });
    }

    // LAYER 2 — every other process. Granted only by link(2), which fails
    // EEXIST atomically; staleness is the lock's own heartbeat rule, so a
    // crashed holder is reclaimed rather than wedging the repo (063 FR-005).
    const handle = await acquireWithWait(lockFilePath(repoPath), operation, repoPath);

    // Set up auto-release timeout.
    const timeout = setTimeout(() => {
      gitLogger().warn({
        op: "git-lock.timeout",
        repoPath,
        durationMs: LOCK_TIMEOUT_MS,
      });
      // Bound, and reported with its cause: an auto-release that failed
      // silently would leave the repo locked with nothing to say so.
      this.forceRelease(key, repoPath).catch((err: Error) => {
        gitLogger().warn({ op: "git-lock.force-release-failed", repoPath, error: { code: "LOCK_FORCE_RELEASE_FAILED", message: err.message } });
      });
    }, LOCK_TIMEOUT_MS);
    // Don't keep the process alive for lock timeouts.
    timeout.unref();

    this.held.set(key, { holder: operation, acquiredAt: Date.now(), timeout, handle });

    gitLogger().debug({ op: "git-lock.acquire", repoPath, remote: operation });

    // Return release function.
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      await this.release(key, repoPath);
    };
  }

  private async release(key: string, repoPath: string): Promise<void> {
    const record = this.held.get(key);
    if (record?.timeout) clearTimeout(record.timeout);
    this.held.delete(key);

    if (record) await releaseLock(record.handle);

    gitLogger().debug({ op: "git-lock.release", repoPath });

    // Wake up next waiter.
    const q = this.queues.get(key);
    if (q && q.length > 0) {
      const next = q.shift()!;
      next();
    } else {
      this.queues.delete(key);
    }
  }

  private async forceRelease(key: string, repoPath: string): Promise<void> {
    await this.release(key, repoPath);
  }

  /**
   * Convenience wrapper: acquires a lock, runs `fn`, releases the lock,
   * and returns the result. If `fn` throws, the lock is still released.
   */
  async withLock<T>(
    repoPath: string,
    operation: string,
    fn: (release: ReleaseFn) => Promise<T>,
  ): Promise<T> {
    const release = await this.acquire(repoPath, operation);
    try {
      return await fn(release);
    } finally {
      await release();
    }
  }

  /**
   * Check if a repo is currently locked.
   */
  isLocked(repoPath: string): boolean {
    return this.held.has(normaliseRepo(repoPath));
  }
}

// Singleton.
let _instance: GitLock | undefined;

export function gitLock(): GitLock {
  return (_instance ??= new GitLock());
}
