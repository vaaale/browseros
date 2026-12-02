import type { ChatMessage } from "@/lib/assistant/messages";
import { createHash, randomUUID } from "crypto";
import type { Block, Sidecar } from "./sidecar";
import { protectedTurnMessageIds, turnStarts } from "./turns";

// Layer 2/2b: which turns are ready to fold into a new block, and eviction of
// the oldest retained blocks once there are too many.

export interface EligibleBlock {
  /** Flattened messages belonging to this block, oldest-first. */
  messages: ChatMessage[];
}

/**
 * Find every full `blockSize`-turn group that's ready to be summarized: turns
 * before the live tail cutoff, not already grouped into an existing block, and
 * not protected (the pinned first turn, or a turn calling an unrecoverable
 * tool).
 *
 * Correctness-critical: eligible turns are chunked by POSITIONAL CONTIGUITY in
 * the original array, never by "skip protected turns and keep counting." A
 * block spanning a gap would render out of chronological order — its summary
 * would appear (at its first member's position) before a protected turn that
 * chronologically sits between two of its members, but after the last one. So
 * a protected/already-grouped turn is a hard break: eligible turns form
 * contiguous runs, and each run is chunked into blockSize groups independently
 * — a leftover partial run just waits for more turns to accumulate.
 */
export function findEligibleBlocks(
  messages: ChatMessage[],
  sidecar: Sidecar,
  tailCutIndex: number,
  unrecoverableTools: string[],
  blockSize: number,
  pinBudgetTokens?: number,
): EligibleBlock[] {
  const starts = turnStarts(messages);
  const protectedIds = protectedTurnMessageIds(messages, unrecoverableTools, pinBudgetTokens);

  const turnRanges: { from: number; to: number }[] = [];
  for (let t = 0; t < starts.length; t++) {
    const from = starts[t];
    if (from >= tailCutIndex) break; // turns are ordered — everything after is the live tail
    const to = t + 1 < starts.length ? starts[t + 1] : messages.length;
    turnRanges.push({ from, to });
  }

  const isEligible = (range: { from: number; to: number }): boolean => {
    for (let i = range.from; i < range.to; i++) {
      const m = messages[i];
      if (protectedIds.has(m.id)) return false;
      if (sidecar.projections[m.id]) return false;
    }
    return true;
  };

  const runs: { from: number; to: number }[][] = [];
  let current: { from: number; to: number }[] = [];
  for (const range of turnRanges) {
    if (isEligible(range)) {
      current.push(range);
    } else if (current.length > 0) {
      runs.push(current);
      current = [];
    }
  }
  if (current.length > 0) runs.push(current);

  const blocks: EligibleBlock[] = [];
  for (const run of runs) {
    for (let i = 0; i + blockSize <= run.length; i += blockSize) {
      const group = run.slice(i, i + blockSize);
      const from = group[0].from;
      const to = group[group.length - 1].to;
      blocks.push({ messages: messages.slice(from, to) });
    }
  }
  return blocks;
}

/** Evict the oldest retained blocks until `blockOrder.length <= maxRetainedBlocks`.
 *  Full cleanup: the block record AND every one of its member projections are
 *  removed, so those messages leave zero trace in future renders. Pure. */
export function evictOldestBlocks(sidecar: Sidecar, maxRetainedBlocks: number): Sidecar {
  if (sidecar.blockOrder.length <= maxRetainedBlocks) return sidecar;
  const blockOrder = [...sidecar.blockOrder];
  const blocks = { ...sidecar.blocks };
  const projections = { ...sidecar.projections };
  while (blockOrder.length > maxRetainedBlocks) {
    const evictId = blockOrder.shift();
    if (!evictId) break;
    const block = blocks[evictId];
    delete blocks[evictId];
    if (block) for (const id of block.memberIds) delete projections[id];
  }
  return { ...sidecar, blocks, blockOrder, projections };
}

/** What a block's summary was written from: each member's role, text and tool
 *  traffic, in order. Not its rating or cues — a thumbs-up does not change what
 *  was said. */
function membersDigest(members: ChatMessage[]): string {
  const hash = createHash("sha256");
  for (const m of members) hash.update(JSON.stringify([m.id, m.role, m.content ?? "", m.toolCalls ?? null, m.toolCallId ?? null]));
  return hash.digest("hex");
}

/** A new block summarising `members`, carrying the digest that lets a later
 *  render tell whether they are still what was summarised. */
export function blockOf(members: ChatMessage[], summary: string, turnCount: number): Block {
  return {
    id: randomUUID(),
    summary,
    memberIds: members.map((m) => m.id),
    turnCount,
    createdAt: new Date().toISOString(),
    digest: membersDigest(members),
  };
}

/**
 * The sidecar without the blocks that no longer summarise this transcript,
 * and without their members' projections — so those messages render as they
 * now are, and are eligible to be summarised again.
 *
 * A block is stale when a member was edited in place after it was formed
 * (mutateMessage, 059 FR-025), or when some of its members are gone and others
 * are not (a cut through the middle of it): either way the summary describes
 * text the transcript no longer holds. A block whose members are ALL gone is
 * left alone — it renders nothing, and eviction is what retires it.
 *
 * A block formed before digests existed has none and is kept, exactly as it
 * was used before: `data/` is shared across versions (AGENTS §1.3).
 */
export function withoutStaleBlocks(sidecar: Sidecar, messages: ChatMessage[]): Sidecar {
  const byId = new Map(messages.map((m) => [m.id, m]));
  const stale = new Set<string>();
  for (const id of sidecar.blockOrder) {
    const block = sidecar.blocks[id];
    if (!block?.digest) continue;
    const present = block.memberIds.map((mid) => byId.get(mid)).filter((m): m is ChatMessage => m !== undefined);
    if (present.length === 0) continue;
    if (present.length !== block.memberIds.length || membersDigest(present) !== block.digest) stale.add(id);
  }
  if (stale.size === 0) return sidecar;
  const blocks = { ...sidecar.blocks };
  for (const id of stale) delete blocks[id];
  return {
    ...sidecar,
    blocks,
    blockOrder: sidecar.blockOrder.filter((id) => !stale.has(id)),
    projections: Object.fromEntries(Object.entries(sidecar.projections).filter(([, p]) => !stale.has(p.blockId))),
  };
}
