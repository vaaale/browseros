// A PIN, expected green from the start (spec 064 design §7, T016): switching a
// reply's version needs no change to compaction.
//
//   npm run test:compaction
//
// Inactive versions are not in `messages`, so they are never summarised,
// budgeted or sent. The one case worth pinning: a rewind (Delete last turn)
// can make a turn that was already FOLDED into a summary block the last turn
// again, and then switch its reply. The block's members are then partly gone
// — the user message is there, the reply it summarised is not — and
// `withoutStaleBlocks` (059 FR-025's rule: a block whose members are not all
// present, or not as summarised, is not a summary of this transcript) already
// drops it from the render. Switching back makes the block whole again, its
// digest matches, and the summary is used again.
//
// If this is ever red, the design's claim about compaction is wrong: revise
// design §7 rather than patching around it here.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { renderView } from "../../src/lib/agent/compaction/render";
import { blockOf } from "../../src/lib/agent/compaction/blocks";
import type { Sidecar, Block } from "../../src/lib/agent/compaction/sidecar";
import type { ChatMessage } from "../../src/lib/assistant/messages";

const CONFIG = { keepToolResults: 100, unrecoverableTools: [] as string[], pinBudgetTokens: 0 };

const R1: ChatMessage = { id: "r1", role: "assistant", content: "Grey threads unspool from a quiet sky." };
const R2: ChatMessage = { id: "r2", role: "assistant", content: "Soft drums on the window, a hush on the street." };

/** u1 → a1 · u2 → (its reply): the rain poem is the last turn again after a rewind. */
const transcript = (reply: ChatMessage): ChatMessage[] => [
  { id: "u1", role: "user", content: "Name three moons of Jupiter." },
  { id: "a1", role: "assistant", content: "Io, Europa and Ganymede." },
  { id: "u2", role: "user", content: "Write a two-line poem about rain." },
  reply,
];

function sidecarWith(block: Block): Sidecar {
  return {
    version: 2,
    projections: Object.fromEntries(block.memberIds.map((id) => [id, { blockId: block.id }])),
    blocks: { [block.id]: block },
    blockOrder: [block.id],
    lock: null,
    updatedAt: new Date(0).toISOString(),
    stats: { estimatedTokens: 0, compactedAt: new Date(0).toISOString(), runs: 0 },
  };
}

const contents = (out: ChatMessage[]) => out.map((m) => m.content ?? "");
const SUMMARY = "SUMMARY: moons, then a rain poem.";

describe("a summary block over a turn whose reply is switched", () => {
  // Formed while R1 was the reply: the block summarises u1, a1, u2 and r1.
  const block = blockOf(transcript(R1), SUMMARY, 2);
  const sidecar = sidecarWith(block);

  it("is used while the transcript holds the version it summarised", () => {
    const out = renderView(transcript(R1), sidecar, CONFIG).messages;
    assert.ok(contents(out).some((c) => c.includes(SUMMARY)));
    assert.ok(!contents(out).includes(R1.content!));
  });

  it("is NOT used once the turn is switched to another version — the turns render as they now are", () => {
    const out = renderView(transcript(R2), sidecar, CONFIG).messages;
    assert.ok(!contents(out).some((c) => c.includes(SUMMARY)), "a summary of a reply the transcript no longer holds was used");
    assert.deepEqual(contents(out), transcript(R2).map((m) => m.content));
  });

  it("is used again once the turn is switched back — nothing was rewritten", () => {
    const out = renderView(transcript(R1), sidecar, CONFIG).messages;
    assert.ok(contents(out).some((c) => c.includes(SUMMARY)));
  });

  it("an inactive version is never in what the model is sent", () => {
    const out = renderView(transcript(R2), sidecar, CONFIG).messages;
    assert.ok(!contents(out).includes(R1.content!));
  });
});
