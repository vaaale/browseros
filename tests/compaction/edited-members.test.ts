// A summary of messages that were EDITED afterwards is not used (059 FR-025;
// found beside the 059 truncate-observer defect).
//
//   npm run test:compaction
//
// The sidecar keys blocks by message id, on the premise its header stated:
// "ChatMessage.content/.toolCalls are never mutated in place once persisted".
// 059's mutateMessage made that false — an item's `sdk.conversations
// .editMessage` rewrites a message's content in place (the role-play item's
// "edit the reply" is exactly that). A block formed before the edit kept
// summarising the text from before it, and renderView kept splicing that
// summary in instead of the message, so the model was told something the
// transcript no longer said.
//
// The check sits where a summary is USED, not in the editor: block formation
// runs fire-and-forget under its own lock and writes back the whole sidecar it
// read, so an edit that deleted a block could be overwritten by a formation
// already in flight. A block records a digest of what it summarised; one whose
// members no longer match it is not a summary of this transcript.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { renderView } from "../../src/lib/agent/compaction/render";
import { blockOf, withoutStaleBlocks } from "../../src/lib/agent/compaction/blocks";
import type { Sidecar, Block } from "../../src/lib/agent/compaction/sidecar";
import type { ChatMessage } from "../../src/lib/assistant/messages";

const CONFIG = { keepToolResults: 100, unrecoverableTools: [] as string[], pinBudgetTokens: 0 };

const transcript = (): ChatMessage[] => [
  { id: "u1", role: "user", content: "Open the door." },
  { id: "a1", role: "assistant", content: "The door opens onto a stair." },
  { id: "u2", role: "user", content: "Go down." },
  { id: "a2", role: "assistant", content: "You descend." },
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

const summarised = (messages: ChatMessage[]) => blockOf(messages.slice(0, 2), "SUMMARY: a door, a stair.", 1);

const contents = (out: ChatMessage[]) => out.map((m) => m.content ?? "");

describe("a block whose members were edited after it was formed", () => {
  it("is used while its members are as it summarised them", () => {
    const messages = transcript();
    const out = renderView(messages, sidecarWith(summarised(messages)), CONFIG).messages;
    assert.ok(contents(out).some((c) => c.includes("SUMMARY: a door, a stair.")), "the summary is spliced in");
    assert.ok(!contents(out).includes("The door opens onto a stair."));
  });

  it("is NOT used once a member was edited — the members are shown as they now are", () => {
    const messages = transcript();
    const sidecar = sidecarWith(summarised(messages));
    messages[1] = { ...messages[1], content: "The door is locked." }; // editMessage, after formation

    const out = renderView(messages, sidecar, CONFIG).messages;
    assert.ok(!contents(out).some((c) => c.includes("SUMMARY")), "a summary of text the transcript no longer holds was used");
    assert.deepEqual(contents(out), ["Open the door.", "The door is locked.", "Go down.", "You descend."]);
  });

  it("a block formed before digests existed is used as before (data/ is shared across versions)", () => {
    const messages = transcript();
    const { digest: _ignored, ...old } = summarised(messages);
    void _ignored;
    const out = renderView(messages, sidecarWith(old as Block), CONFIG).messages;
    assert.ok(contents(out).some((c) => c.includes("SUMMARY")));
  });

  it("is dropped before new blocks are formed, so its members can be summarised again", () => {
    const messages = transcript();
    const sidecar = sidecarWith(summarised(messages));
    messages[1] = { ...messages[1], content: "The door is locked." };

    const pruned = withoutStaleBlocks(sidecar, messages);
    assert.deepEqual(pruned.blockOrder, []);
    assert.deepEqual(pruned.projections, {}, "its members are still marked as summarised, so nothing would summarise them again");
  });
});
