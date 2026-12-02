import "server-only";
import path from "path";
import {
  acquireLock as fileAcquire,
  discardLock as fileDiscard,
  lockPath as filePath,
  lockRoot as fileRoot,
  readLock as fileRead,
  type AcquireOptions,
  type LockHandle,
  type LockRecord,
} from "@/lib/locks/file-lock";

// The scheduler's locks, on THE cross-process lock (063 FR-001).
//
// This module used to BE the implementation; 063 moved it to
// `src/lib/locks/file-lock.ts` so conversations could use the same mechanism
// rather than a second one. Nothing here is a copy — it is the same functions,
// in this namespace.
//
// The namespace is applied HERE, in one place, rather than by each caller
// remembering a prefix: a name that only works if you remember to decorate it
// is a trap, and the decoration is not the caller's business.
//
// The paths are unchanged — `<canonical>/scheduler/…` — on purpose. A promote
// runs an old process and a new one at once, and a lock whose location changed
// between versions is not a lock (063 ADR-2,
// tests/scheduler/lock-paths.test.ts).

export {
  DEFAULT_LOCK_MAX_AGE_MS,
  isPidAlive,
  isReclaimable,
  refreshLock,
  releaseLock,
  releaseLockSync,
  beginHeartbeat,
  type LockRecord,
  type LockHandle,
  type AcquireOptions,
} from "@/lib/locks/file-lock";

const NS = "scheduler";
const scoped = (name: string) => `${NS}/${name}`;

export const DAEMON_LOCK_NAME = "daemon";

export function jobLockName(jobId: string): string {
  return `job-locks/${jobId}`;
}

/** `<canonical>/scheduler` — unchanged, and asserted by lock-paths.test.ts. */
export function lockRoot(): string {
  return path.join(fileRoot(), NS);
}

export function lockPath(name: string): string {
  return filePath(scoped(name));
}

export function readLock(name: string): Promise<LockRecord | null> {
  return fileRead(scoped(name));
}

export function acquireLock(name: string, opts?: AcquireOptions): Promise<LockHandle | null> {
  return fileAcquire(scoped(name), opts);
}

export function discardLock(name: string): Promise<void> {
  return fileDiscard(scoped(name));
}
