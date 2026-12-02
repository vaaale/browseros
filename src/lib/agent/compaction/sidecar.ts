import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { dataDir } from "@/os/data-dir";
import { writeFileAtomic } from "@/os/atomic-write";
import { looksLikeInjection } from "@/lib/agent/memory/injection";
import { logger } from "@/lib/logging";
import { conversationLocation } from "@/lib/assistant/conversation-location";
import { withSidecarLock } from "@/lib/locks/conversation-lock";

// Per-conversation compaction state (block-based redesign). The client-owned
// transcript at /Documents/Chats/<id>.json is never touched by this module —
// this is a derived cache only, safe to discard and regenerate at any time.
//
// Keyed by stable ChatMessage id instead of array position or content hash:
// a cut (conversation-store.ts's truncateAt) only ever removes a message and
// everything after it, so a projection referencing an id is either still
// valid or the message is simply gone. The one in-place change to a persisted
// message is mutateMessage (059 FR-025): a block records a digest of what it
// summarised, and blocks.ts's withoutStaleBlocks drops a block whose members
// were edited or partly cut — mutateMessage itself never touches this cache.

const COMPONENT = "compaction";
// Resolved per call — never at module load (see bos-lint/no-module-scope-data-path).
const sidecarDir = () => path.join(dataDir(), "memory", "compaction");
const DEFAULT_STALENESS_MS = 600_000;
const SIDECAR_VERSION = 2;

export interface Block {
  id: string;
  summary: string;
  /** ChatMessage ids belonging to this block, oldest-first. */
  memberIds: string[];
  turnCount: number;
  createdAt: string;
  /** What the summary was written from (blocks.ts `blockOf`). Absent on a
   *  block formed before it existed, which is used as it always was. */
  digest?: string;
}

/** A message folded into a block summary. Layer 1's tool-result placeholders
 *  are NOT persisted here — they're recomputed fresh on every render (see
 *  render.ts) so a placeholder decision can never clobber a `grouped` one. */
export interface Projection {
  blockId: string;
}

export interface SidecarLock {
  acquiredAt: string;
  owner: string;
}

export interface SidecarStats {
  estimatedTokens: number;
  compactedAt: string;
  runs: number;
}

export interface Sidecar {
  version: 2;
  /** Sparse — absent id means "not grouped" (Layer 1 / verbatim). */
  projections: Record<string, Projection>;
  blocks: Record<string, Block>;
  /** Oldest-first — drives eviction order. */
  blockOrder: string[];
  lock: SidecarLock | null;
  updatedAt: string;
  stats: SidecarStats;
}

export function emptySidecar(): Sidecar {
  return {
    version: SIDECAR_VERSION,
    projections: {},
    blocks: {},
    blockOrder: [],
    lock: null,
    updatedAt: new Date(0).toISOString(),
    stats: { estimatedTokens: 0, compactedAt: new Date(0).toISOString(), runs: 0 },
  };
}

/** WHERE a conversation's summary lives — beside the conversation, never in
 *  BOS's shared data dir for a conversation BOS does not own (060 FR-023).
 *
 *  This is the last piece of 059's privacy property. 059 moved the transcript
 *  and the attachments of an `app.<item>.<uuid>` conversation into the item's
 *  own data; the compaction sidecar is a SUMMARY of that transcript, and it
 *  stayed behind — so a private conversation's contents were still readable in
 *  BOS's data dir, in prose, by anything that could read a file.
 *
 *  Resolved through the one function that knows (059's `conversationLocation`),
 *  not by re-deriving the layout here. */
async function sidecarPath(convId: string): Promise<string> {
  const where = await conversationLocation(convId);
  if (where.kind === "vfs") return path.join(sidecarDir(), `${convId}.json`);
  const uuid = convId.slice(convId.lastIndexOf(".") + 1);
  return path.join(where.dir, "compaction", `${uuid}.json`);
}

/** Read the sidecar for a conversation. Returns null when the file does not
 *  exist OR carries a pre-redesign (v1) shape — safe because the sidecar is a
 *  pure cache; a stale/incompatible one is simply treated as absent and
 *  regenerated fresh on next use. */
export async function readSidecar(convId: string): Promise<Sidecar | null> {
  try {
    const raw = await fs.readFile(await sidecarPath(convId), "utf8");
    const parsed = JSON.parse(raw) as Partial<Sidecar>;
    if (parsed.version !== SIDECAR_VERSION) return null;
    return {
      version: SIDECAR_VERSION,
      projections: parsed.projections && typeof parsed.projections === "object" ? parsed.projections : {},
      blocks: parsed.blocks && typeof parsed.blocks === "object" ? parsed.blocks : {},
      blockOrder: Array.isArray(parsed.blockOrder) ? parsed.blockOrder : [],
      lock: parsed.lock ?? null,
      updatedAt: parsed.updatedAt ?? new Date(0).toISOString(),
      stats: parsed.stats ?? { estimatedTokens: 0, compactedAt: new Date(0).toISOString(), runs: 0 },
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Atomically persist the sidecar (temp-file + rename). */
export async function writeSidecar(convId: string, sidecar: Sidecar): Promise<void> {
  // Its OWN lock name, not the transcript's (063 C-3): a slow summarisation
  // must not block a reply from being saved.
  await withSidecarLock(convId, async () => {
    const file = await sidecarPath(convId);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await writeFileAtomic(file, JSON.stringify({ ...sidecar, updatedAt: new Date().toISOString() }, null, 2));
  });
}

export async function deleteSidecar(convId: string): Promise<void> {
  await withSidecarLock(convId, async () => {
    try {
      await fs.unlink(await sidecarPath(convId));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  });
}

/** Acquire the sidecar's block-formation lock. Returns the sidecar with the
 *  lock taken, or null when a fresh (non-stale) lock is already held. Stale
 *  locks are expired and reclaimed. */
export async function acquireLock(
  convId: string,
  opts: { stalenessMs?: number } = {},
): Promise<Sidecar | null> {
  const stalenessMs = opts.stalenessMs ?? DEFAULT_STALENESS_MS;
  const current = (await readSidecar(convId)) ?? emptySidecar();
  if (current.lock) {
    const acquiredAt = Date.parse(current.lock.acquiredAt);
    const age = Number.isFinite(acquiredAt) ? Date.now() - acquiredAt : Infinity;
    if (age < stalenessMs) return null;
    logger().warn(COMPONENT, "lock.expired", {
      conversation: convId,
      previousOwner: current.lock.owner,
      ageMs: age,
    });
  }
  const next: Sidecar = {
    ...current,
    lock: { acquiredAt: new Date().toISOString(), owner: `${process.pid}:${randomUUID()}` },
  };
  await writeSidecar(convId, next);
  return next;
}

export async function releaseLock(convId: string): Promise<void> {
  const current = await readSidecar(convId);
  if (!current || !current.lock) return;
  await writeSidecar(convId, { ...current, lock: null });
}

/** True when the candidate summary is safe to persist. Summary text re-enters
 *  prompts on later turns, so refuse obvious injection patterns. */
export function validateSummary(text: string): boolean {
  if (!text || !text.trim()) return false;
  return !looksLikeInjection(text);
}
