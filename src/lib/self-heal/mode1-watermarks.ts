import "server-only";
import { promises as fs } from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "@/os/atomic-write";
import { selfHealDir } from "./store";

// Which conversations the scheduled Mode-1 review has already covered, and at
// what version of each.
//
// Without this the scheduled pass re-reads the same conversations forever:
// `idleConversationIds` returns every conversation older than the threshold,
// the pass takes the first `maxMode1`, and a Mode-1 review never touches the
// file it reviews (unlike `runDiagnostician`, `runMode1Review` does not call
// `saveConversationMessages`; `conversationId` is only tool context inside
// `runSubAgent`). So the candidate list is identical on every tick. Measured on
// production: 100 idle conversations, cap 3, 5-minute interval — the same three
// reviewed ~288×/day, the other 97 never, while the pass reported "97 deferred
// to the next pass" each time. The deferral message described a rotation that
// nothing implemented.
//
// Keyed on the conversation's own mtime rather than a plain "reviewed" flag, so
// a conversation that gains new turns becomes a candidate again — which is the
// behaviour the deferral message always implied.

interface Mode1Record {
  /** When a review last COMPLETED. Absent while only attempts have happened. */
  reviewedAt?: number;
  /** The conversation file's mtime at the last COMPLETED review. Newer than
   *  this ⇒ there is something that review did not see. Absent until one
   *  succeeds, which is what keeps a failed review from counting as coverage. */
  conversationModified?: number;
  /** When a review was last ATTEMPTED, successfully or not. Ordering only.
   *
   *  Without this a permanently-failing conversation starves the queue: a
   *  failure is deliberately not coverage, so ordering by last-SUCCESS leaves
   *  it at 0 — first, forever — consuming a slot on every pass while everything
   *  behind it is never reviewed. Found by enabling the scheduled pass on a box
   *  with ~100 idle conversations and a per-pass cap of 3. */
  attemptedAt?: number;
}

/** Flat map, conversationId → record. Written whole; it is one small file and
 *  the pass that writes it is already serialized by the scheduler. */
type Mode1Watermarks = Record<string, Mode1Record>;

const FILE = "mode1-reviews.json";

function watermarkPath(): string {
  return path.join(selfHealDir(), FILE);
}

/** Never throws: a missing or corrupt watermark file must degrade to "nothing
 *  reviewed yet" (the pass then re-reviews, which is wasteful but correct)
 *  rather than taking the scheduled pass down with it. A read error is
 *  genuinely an ABSENCE here — the file is a cache of completed work, not a
 *  source of truth about anything. */
export async function readMode1Watermarks(): Promise<Mode1Watermarks> {
  let raw: string;
  try {
    raw = await fs.readFile(watermarkPath(), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return {};
    throw err;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return parsed as Mode1Watermarks;
}

async function write(conversationId: string, patch: Partial<Mode1Record>): Promise<void> {
  if (!conversationId) return;
  const all = await readMode1Watermarks();
  all[conversationId] = { ...(all[conversationId] ?? {}), ...patch };
  await fs.mkdir(selfHealDir(), { recursive: true });
  await writeFileAtomic(watermarkPath(), JSON.stringify(all, null, 2));
}

/** Record a COMPLETED review — the only thing that counts as coverage. */
export async function recordMode1Review(
  conversationId: string,
  conversationModified: number,
  now: number = Date.now(),
): Promise<void> {
  await write(conversationId, { reviewedAt: now, conversationModified, attemptedAt: now });
}

/** Record that a review was ATTEMPTED and did not complete. Explicitly NOT
 *  coverage — the conversation stays eligible — but it moves to the back of the
 *  queue so one unreviewable conversation cannot block every other. */
export async function recordMode1Attempt(conversationId: string, now: number = Date.now()): Promise<void> {
  await write(conversationId, { attemptedAt: now });
}

/** Ordering key: when this conversation was last looked at AT ALL. */
export function lastAttemptAt(watermarks: Mode1Watermarks, conversationId: string): number {
  const wm = watermarks[conversationId];
  return wm?.attemptedAt ?? wm?.reviewedAt ?? 0;
}

/** Has this conversation been reviewed at a version no older than `modified`? */
export function isCoveredBy(watermarks: Mode1Watermarks, conversationId: string, modified: number): boolean {
  const covered = watermarks[conversationId]?.conversationModified;
  return typeof covered === "number" && covered >= modified;
}
