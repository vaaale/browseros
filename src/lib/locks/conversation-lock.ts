import "server-only";
import { acquireLock, beginHeartbeat, readLock, releaseLock, isReclaimable, withLock, DEFAULT_LOCK_MAX_AGE_MS, type LockHandle } from "./file-lock";
import { logger } from "@/lib/logging";

// Ordering the two processes that share a conversation (063).
//
// Conversations are shared ON PURPOSE: `src/os/vfs.ts` roots
// `Documents/Chats` in canonical data so that "history written while viewing a
// preview must not vanish when that preview's clone is deleted on Stop", and
// 059 made the same choice for an item's conversations. The in-process write
// queue (`write-queue.ts`) orders every writer inside one process and says so
// in its own comment — it cannot order two.
//
// Two names, not one, and the distinction is load-bearing:
//
//   <id>.write  — held across ONE read-modify-write;
//   <id>.run    — held for the LIFETIME of a run.
//
// A run writes to its own conversation many times, so a run holding the WRITE
// lock for its whole life would deadlock against itself.

/** The namespace, as a name prefix (file-lock nests on slashes). */
const NS = "conversations";

const writeLockName = (conversationId: string) => `${NS}/${conversationId}.write`;
const runLeaseName = (conversationId: string) => `${NS}/${conversationId}.run`;
const sidecarLockName = (conversationId: string) => `${NS}/${conversationId}.sidecar`;

/** How long to keep trying before giving up (063 C-1, ADR-4).
 *
 *  A conversation write is a few milliseconds, so this is a wide margin over a
 *  healthy critical section while staying under a user's patience. It is NOT
 *  the answer to a dead holder — that is the heartbeat's staleness window,
 *  which is far longer and far more certain. */
export const LOCK_WAIT_MS = 2_000;

/** The lock could not be taken in time, and who has it. */
export class ConversationBusyError extends Error {
  constructor(
    readonly conversationId: string,
    readonly holder: { pid: number; host: string; heldForMs: number; label?: string } | null,
  ) {
    super(
      holder
        ? `conversation ${JSON.stringify(conversationId)} is being written by pid ${holder.pid} on ${holder.host}` +
            `${holder.label ? ` (${holder.label})` : ""}, which has held it for ${Math.round(holder.heldForMs / 1000)}s`
        : `conversation ${JSON.stringify(conversationId)} is being written by another process`,
    );
    this.name = "ConversationBusyError";
  }
}

/** Run `fn` holding this conversation's WRITE lock.
 *
 *  The whole read-modify-write goes inside. A lock around the write alone
 *  orders the writes and still loses the data: A reads, B reads, A writes, B
 *  writes B's copy of what A had before A's change.
 *
 *  Called from exactly two modules (conversation-store.ts, sidecar.ts) and at
 *  one layer — inside the in-process queue, around the body. Putting it inside
 *  the read and write helpers instead would deadlock the first caller that
 *  composed two of them. */
export async function withConversationLock<T>(conversationId: string, fn: () => Promise<T>, waitMs = LOCK_WAIT_MS): Promise<T> {
  return holding(writeLockName(conversationId), conversationId, waitMs, fn);
}

/** The same, for a conversation's compaction sidecar — a SEPARATE name, so a
 *  slow summarisation cannot block a reply from being saved (063 C-3). */
export async function withSidecarLock<T>(conversationId: string, fn: () => Promise<T>, waitMs = LOCK_WAIT_MS): Promise<T> {
  return holding(sidecarLockName(conversationId), conversationId, waitMs, fn);
}

/** Take `name`, run `fn`, release it however `fn` ends — through the one
 *  wait policy (`withLock`), failing as this conversation being busy. */
async function holding<T>(name: string, conversationId: string, waitMs: number, fn: () => Promise<T>): Promise<T> {
  return withLock(name, { waitMs, busy: (holder) => new ConversationBusyError(conversationId, holder) }, fn);
}

/** Proof that this process owns the run in a conversation. */
export interface RunLease {
  conversationId: string;
  handle: LockHandle;
  stop: () => void;
}

/** Claim the conversation for a run (063 FR-007).
 *
 *  `null` means another process is already running in it — the lock's own
 *  EEXIST, not a second check. The lease heartbeats while it is held, so a
 *  process that dies stops refreshing and the claim ages out. */
export async function acquireRunLease(conversationId: string): Promise<RunLease | null> {
  const handle = await acquireLock(runLeaseName(conversationId), { label: process.env.BOS_VERSION_LABEL });
  if (!handle) return null;
  // Refreshed while the run lives, so a process that DIES stops refreshing and
  // the claim ages out on its own. That is the whole of AS3.2 — no reaper, no
  // cleanup pass, nothing to remember.
  // Refreshed at a third of the staleness window: often enough that a healthy
  // holder is never mistaken for a dead one, rarely enough to be free.
  const stop = beginHeartbeat(handle, Math.floor(DEFAULT_LOCK_MAX_AGE_MS / 3), () =>
    logger().error("locks", `run lease for ${conversationId} was reclaimed while the run was still going`, undefined, {
      conversationId,
    }),
  );
  return { conversationId, handle, stop };
}

export async function releaseRunLease(lease: RunLease): Promise<void> {
  lease.stop();
  await releaseLock(lease.handle);
}

/** Is a run active in this conversation, in ANY process (063 FR-006)?
 *
 *  Deliberately not named `activeFor`: a local check can only ever be
 *  OPTIMISTIC about another process's run ("I see none"), which is harmless
 *  for a status badge and unacceptable for a decision to overwrite. G-2
 *  happened because one name promised both. */
export async function conversationRunActive(conversationId: string): Promise<boolean> {
  const rec = await readLock(runLeaseName(conversationId));
  if (!rec) return false;
  // A lease whose holder died is not an active run. Reclaimability is the
  // lock's own rule — an aged heartbeat, or a provably dead PID on this host —
  // so "is a run active" and "may I take the lease" can never disagree.
  return !isReclaimable(rec, DEFAULT_LOCK_MAX_AGE_MS);
}

/** Who holds the run, for an error that names them (FR-009). */
export async function runLeaseHolder(conversationId: string): Promise<{ pid: number; host: string; label?: string } | null> {
  const rec = await readLock(runLeaseName(conversationId));
  if (!rec || isReclaimable(rec, DEFAULT_LOCK_MAX_AGE_MS)) return null;
  return { pid: rec.pid, host: rec.host, label: rec.label };
}
