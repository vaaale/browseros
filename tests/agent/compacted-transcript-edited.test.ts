// The transcript self-improvement analyses does not use a summary of messages
// edited since it was written (059 FR-025).
//
//   npm run test:unit -- tests/agent/compacted-transcript-edited.test.ts
//
// buildCompactedTranscript (compaction/summarize.ts) splices block summaries
// in for their members — its own copy of renderView's walk. Once
// mutateMessage could rewrite a message in place, a block formed before the
// edit kept standing in for text the conversation no longer holds
// (tests/compaction/edited-members.test.ts pins the same rule for the model's
// view). Driven through the store's own mutateMessage and a sidecar on disk.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { mutateMessage, saveConversationMessages } from "../../src/lib/assistant/conversation-store";
import { writeSidecar, emptySidecar } from "../../src/lib/agent/compaction/sidecar";
import { blockOf } from "../../src/lib/agent/compaction/blocks";
import { buildCompactedTranscript } from "../../src/lib/agent/compaction/summarize";
import type { ChatMessage } from "../../src/lib/assistant/messages";

test("an edit after a block was formed shows the edited text, not the old summary", async () => {
  const { cleanup } = useTestDataDir("compacted-transcript-edited");
  try {
    const messages: ChatMessage[] = [
      { id: "u1", role: "user", content: "Open the door." },
      { id: "a1", role: "assistant", content: "The door opens onto a stair." },
      { id: "u2", role: "user", content: "Go down." },
    ];
    await saveConversationMessages("c-edited", "assistant", messages);
    const block = blockOf(messages.slice(0, 2), "SUMMARY: a door, a stair.", 1);
    await writeSidecar("c-edited", {
      ...emptySidecar(),
      projections: { u1: { blockId: block.id }, a1: { blockId: block.id } },
      blocks: { [block.id]: block },
      blockOrder: [block.id],
    });
    expect(await buildCompactedTranscript("c-edited")).toContain("SUMMARY: a door, a stair.");

    await mutateMessage("c-edited", "a1", { content: "The door is locked." });

    const after = await buildCompactedTranscript("c-edited");
    expect(after, "the summary of the text before the edit was used").not.toContain("SUMMARY");
    expect(after).toContain("The door is locked.");
  } finally {
    await cleanup();
  }
});
