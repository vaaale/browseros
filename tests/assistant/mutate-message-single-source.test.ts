// Exactly ONE thing edits a stored message in place
// (059 FR-025, SC-003; design §3.12, §8 row 21).
//
//   npm run test:unit -- tests/assistant/mutate-message-single-source.test.ts
//
// setMessageFeedback was the only in-place write a conversation had: thumbs
// up/down, and nothing else. Changing a message's TEXT — fixing a line a
// character got wrong, without rewinding the story — had no path at all, and
// the obvious workaround (load, edit, saveConversationMessages) replaces the
// whole transcript from outside the single writer.
//
// Cues are offsets into `content`, so a content edit has to CLAMP them: a
// shortened message must not leave a cue pointing past its end, where a voice
// engine would read into nothing.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import {
  ActiveRunError,
  MessageNotFoundError,
  loadConversationMessages,
  mutateMessage,
  saveConversationMessages,
  setMessageFeedback,
} from "../../src/lib/assistant/conversation-store";
import { runManager } from "../../src/lib/assistant/run-manager";
import type { ChatMessage } from "../../src/lib/assistant/messages";

const ROOT = join(__dirname, "../..");

const story = (): ChatMessage[] => [
  { id: "u1", role: "user", content: "say something", createdAt: 1700000000000 },
  {
    id: "a1",
    role: "assistant",
    content: "She smiles and turns away slowly",
    createdAt: 1700000001000,
    cues: [
      { at: 0, name: "delivery", value: "warm" },
      { at: 30, name: "delivery", value: "sad" },
    ],
  },
];

test("feedback goes through the one mutation", () => {
  const src = readFileSync(join(ROOT, "src/lib/assistant/conversation-store.ts"), "utf8");
  expect(src, "setMessageFeedback must delegate, not keep its own write").toMatch(
    /setMessageFeedback[\s\S]{0,400}mutateMessage/,
  );
});

test("a content edit keeps the message's identity and clamps its cues", async () => {
  const { cleanup } = useTestDataDir("mutate-content");
  try {
    await saveConversationMessages("c-mut", "assistant", story());

    await mutateMessage("c-mut", "a1", { content: "She smiles." });

    const [, reply] = await loadConversationMessages("c-mut");
    expect(reply.id).toBe("a1");
    expect(reply.createdAt, "an edit is not a new message").toBe(1700000001000);
    expect(reply.content).toBe("She smiles.");
    // The cue at 30 pointed past the new end; it is clamped, not dropped.
    expect(reply.cues!.map((c) => c.at)).toEqual([0, 11]);
    expect(reply.cues!.map((c) => c.value)).toEqual(["warm", "sad"]);
  } finally {
    await cleanup();
  }
});

test("feedback still works, through the same call", async () => {
  const { cleanup } = useTestDataDir("mutate-feedback");
  try {
    await saveConversationMessages("c-mut", "assistant", story());

    await setMessageFeedback("c-mut", "a1", { rating: "up", at: 1700000002000 });
    expect((await loadConversationMessages("c-mut"))[1].feedback).toEqual({ rating: "up", at: 1700000002000 });

    await mutateMessage("c-mut", "a1", { feedback: { rating: "down", at: 1700000003000 } });
    expect((await loadConversationMessages("c-mut"))[1].feedback!.rating).toBe("down");
  } finally {
    await cleanup();
  }
});

test("it is refused while a run is active", async () => {
  const { cleanup } = useTestDataDir("mutate-running");
  try {
    await saveConversationMessages("c-mut", "assistant", story());
    const run = runManager().create("c-mut", "assistant");
    try {
      // The loop holds the transcript in memory and saves the whole array at
      // every step, so an edit under a live run is "accepted, then gone".
      await expect(mutateMessage("c-mut", "a1", { content: "nope" })).rejects.toThrow(ActiveRunError);
      expect((await loadConversationMessages("c-mut"))[1].content).toBe("She smiles and turns away slowly");
    } finally {
      runManager().finish(run, "done");
    }
  } finally {
    await cleanup();
  }
});

test("an unknown message is an error, not a silent no-op", async () => {
  const { cleanup } = useTestDataDir("mutate-missing");
  try {
    await saveConversationMessages("c-mut", "assistant", story());
    await expect(mutateMessage("c-mut", "nope", { content: "x" })).rejects.toThrow(MessageNotFoundError);
  } finally {
    await cleanup();
  }
});
