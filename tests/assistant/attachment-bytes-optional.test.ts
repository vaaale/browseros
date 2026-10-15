import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { findTailCutIndex } from "../../src/lib/agent/compaction/turns";
import { estimateChatTokens } from "../../src/lib/agent/compaction/estimate";
import type { ChatMessage } from "../../src/lib/assistant/messages";

// A persisted attachment has no `data`, and every reader of a transcript has to
// cope with that.
//
// REPRODUCTION, in production the day tool-result images shipped:
//
//   {"level":"error","component":"compaction","msg":"blocks.form failed",
//    "err":{"message":"Cannot read properties of undefined (reading 'length')",
//           "stack":"TypeError: … at Module.x [as formNewBlocks] …"}}
//
// `messageChars` (compaction/estimate.ts) read `a.data.length` unconditionally.
// Safe only while an attachment ALWAYS carried its base64 inline. Persisting
// the bytes to /Attachments and storing a path instead — the whole point of
// that change — made `data` absent on every attachment in the file
// `loadClientTranscript` reads, so the first conversation containing a
// generated image crashed block formation and compaction silently stopped
// running for it.
//
// The underlying fault was a TYPE THAT LIED: `Attachment.data` stayed `string`
// while `withoutPersistedBytes` returned objects without it, behind an
// `as Attachment` cast. The compiler could not point at this line, or at the
// seven others in model-turn.ts. Making `data` optional is the fix; the cast
// was the bug.
//
// Driven through `findTailCutIndex`, which is what `formNewBlocks` calls.
//
// Lives here rather than in tests/compaction/ deliberately: that directory is
// `testIgnore`d by playwright.unit.config.ts and its node:test files do not
// resolve their own extensionless imports on Node 22 (`blocks.test.ts` fails
// identically on a clean tree), so a regression test placed there would never
// run. An invisible test is worse than no test.
//
//   npm run test:unit -- tests/assistant/attachment-bytes-optional.test.ts

/** A transcript exactly as it comes off disk after an image-producing turn:
 *  the attachment names where its bytes live and does not carry them. */
function conversationWithPersistedImage(): ChatMessage[] {
  return [
    { id: "u1", role: "user", content: "render it" },
    {
      id: "a1",
      role: "assistant",
      content: "",
      toolCalls: [{ id: "c1", type: "function", function: { name: "mcp_tool_call", arguments: "{}" } }],
    },
    {
      id: "t1",
      role: "tool",
      toolCallId: "c1",
      content: "[1 image (image/png) returned]",
      attachments: [{ type: "image", mimeType: "image/png", vfsPath: "/Attachments/abc123.png" }],
    },
    { id: "a2", role: "assistant", content: "Here it is." },
  ];
}

test.describe("a transcript whose attachment bytes live in the VFS", () => {
  test("does not crash block formation", () => {
    expect(() => findTailCutIndex(conversationWithPersistedImage(), 2, 0.5, 100_000)).not.toThrow();
  });

  test("is estimated without its absent bytes", () => {
    const tokens = estimateChatTokens("", conversationWithPersistedImage());
    expect(tokens).toBeGreaterThan(0);
    expect(Number.isFinite(tokens)).toBe(true);
  });

  test("still charges for the bytes when they ARE present", () => {
    // The agent loop's own messages are rehydrated, so the estimator must keep
    // charging for a real inline image — undercounting there is how a context
    // window overflows without compaction ever deciding it is time to run.
    const withBytes = conversationWithPersistedImage();
    withBytes[2].attachments = [
      { type: "image", mimeType: "image/png", data: "A".repeat(10_000), vfsPath: "/Attachments/abc123.png" },
    ];
    expect(estimateChatTokens("", withBytes)).toBeGreaterThan(
      estimateChatTokens("", conversationWithPersistedImage()) + 2000,
    );
  });
});
