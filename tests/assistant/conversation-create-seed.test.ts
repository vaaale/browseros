// A conversation can open with the assistant already speaking
// (059 FR-015 – FR-017; design §3.6, §8 row 10).
//
//   npm run test:unit -- tests/assistant/conversation-create-seed.test.ts
//
// Every conversation began empty and waited for a user message. A character
// who greets you first had nothing to call, and neither did "restart from the
// greeting" after a rollback emptied a chat — the item would have had to write
// the file itself, around the single writer and its active-run checks.
//
// `seed` refuses a conversation that already has messages, and refuses while a
// run is active: the loop holds the transcript in memory and saves the whole
// array at each step, so a greeting written under a live run would be
// overwritten by its next save — accepted, then gone.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { installConversationOwner } from "../apps/_item-fixture";
import {
  ConversationNotEmptyError,
  createConversation,
  loadConversationMessages,
  readConversationFile,
  saveConversationMessages,
  seedConversation,
} from "../../src/lib/assistant/conversation-store";
import { ownerOf } from "../../src/os/chats-dir";
import { conversationLocation } from "../../src/lib/assistant/conversation-location";

const greeting = { role: "assistant" as const, content: "You awake in a dim room." };

test("an item creates a conversation whose first message is the greeting", async () => {
  const { cleanup } = useTestDataDir("create-opening");
  try {
    await installConversationOwner("roleplay");

    const id = await createConversation({ item: "roleplay" }, { agentId: "rp-agent", opening: greeting });

    // The id names its owner, and the uuid is BOS's to mint — an item must not
    // be able to choose one that collides with, or impersonates, another.
    expect(ownerOf(id)).toEqual({ item: "roleplay" });
    expect((await conversationLocation(id)).kind).toBe("item");

    const messages = await loadConversationMessages(id);
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe("assistant");
    expect(messages[0].content).toBe(greeting.content);
    expect(messages[0].createdAt, "the opening is a transcript message like any other").toBeTruthy();
  } finally {
    await cleanup();
  }
});

test("two creates never collide", async () => {
  const { cleanup } = useTestDataDir("create-unique");
  try {
    await installConversationOwner("roleplay");
    const ids = await Promise.all(
      Array.from({ length: 5 }, () => createConversation({ item: "roleplay" }, { agentId: "rp-agent" })),
    );
    expect(new Set(ids).size).toBe(5);
  } finally {
    await cleanup();
  }
});

test("create carries metadata, and works without an opening", async () => {
  const { cleanup } = useTestDataDir("create-meta");
  try {
    await installConversationOwner("roleplay");
    const id = await createConversation({ item: "roleplay" }, { agentId: "rp-agent", meta: { title: "Act One" } });

    expect(await loadConversationMessages(id)).toEqual([]);
    const file = await readConversationFile(id);
    expect(file?.title).toBe("Act One");
    expect(file?.agentId).toBe("rp-agent");
  } finally {
    await cleanup();
  }
});

test("a BOS conversation can be created the same way", async () => {
  const { cleanup } = useTestDataDir("create-bos");
  try {
    const id = await createConversation("bos", { agentId: "assistant", opening: greeting });
    expect(ownerOf(id)).toBe("bos");
    expect((await conversationLocation(id)).kind).toBe("vfs");
    expect((await loadConversationMessages(id))[0].content).toBe(greeting.content);
  } finally {
    await cleanup();
  }
});

test("seed fills an EMPTY conversation, and refuses one that has messages", async () => {
  const { cleanup } = useTestDataDir("seed-empty");
  try {
    await installConversationOwner("roleplay");
    const id = await createConversation({ item: "roleplay" }, { agentId: "rp-agent" });

    await seedConversation(id, greeting);
    expect((await loadConversationMessages(id)).map((m) => m.content)).toEqual([greeting.content]);

    // This is what makes "restart from the greeting" safe: it can only ever
    // fill a chat a rollback actually emptied.
    await expect(seedConversation(id, greeting)).rejects.toThrow(ConversationNotEmptyError);
    expect(await loadConversationMessages(id)).toHaveLength(1);
  } finally {
    await cleanup();
  }
});

test("seed refuses while a run is active", async () => {
  const { cleanup } = useTestDataDir("seed-running");
  try {
    await installConversationOwner("roleplay");
    const id = await createConversation({ item: "roleplay" }, { agentId: "rp-agent" });

    const { runManager } = await import("../../src/lib/assistant/run-manager");
    const run = runManager().create(id, "rp-agent");
    try {
      await expect(seedConversation(id, greeting)).rejects.toThrow(/run/i);
    } finally {
      runManager().finish(run);
    }
  } finally {
    await cleanup();
  }
});

test("create refuses an item that is not installed", async () => {
  const { cleanup } = useTestDataDir("create-absent");
  try {
    await expect(createConversation({ item: "gone" }, { agentId: "x" })).rejects.toThrow(/not installed/);
    // Nothing half-written.
    await expect(saveConversationMessages("app.gone.00000000-0000-4000-8000-000000000000", "x", [])).rejects.toThrow(
      /not installed/,
    );
  } finally {
    await cleanup();
  }
});
