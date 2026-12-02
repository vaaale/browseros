// `sdk.conversations` — an item reaches its OWN conversations, and only those
// (059 FR-025b; design §3.13, §8 row 22).
//
//   npm run test:unit -- tests/apps/sdk-conversations.test.ts
//
// 057 gave an item data, the VFS and events, and refused the `conversations/`
// subtree of its own data directory — protecting a directory nothing could
// fill. This is what fills it, and the refusal stays: a plugin writing those
// files directly would bypass the single writer and the active-run checks that
// make a transcript safe to edit at all.
//
// A BINDING, never a second way in. Scoping is by construction — the item id
// comes from the loading plugin, so an item cannot name another owner because
// it cannot supply one.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { installConversationOwner } from "./_item-fixture";
import { makeItemConversations } from "../../src/lib/bos-plugins/item-conversations";
import { ConversationNotYoursError } from "../../src/lib/assistant/conversation-access";
import { persistAttachments } from "../../src/lib/assistant/attachments";
import { conversationLocation } from "../../src/lib/assistant/conversation-location";
import { saveConversationMessages } from "../../src/lib/assistant/conversation-store";
import { existsSync } from "fs";
import type { ChatMessage } from "../../src/lib/assistant/messages";

const ROOT = join(__dirname, "../..");
const greeting = { role: "assistant" as const, content: "You awake in a dim room." };

test("the SDK is a binding — no method reaches the filesystem for a transcript", () => {
  const src = readFileSync(join(ROOT, "src/lib/bos-plugins/item-conversations.ts"), "utf8");
  // It may read its own directory to LIST, and remove an attachment directory
  // on delete; it must not read or write a transcript itself.
  expect(src).not.toMatch(/writeFile|writeFileAtomic|vfs\.writeText/);
  expect(src, "every transcript operation goes through the store").toMatch(/conversation-store/);
});

test("an item creates, reads, lists and seeds its own conversations", async () => {
  const { cleanup } = useTestDataDir("sdk-conv-basic");
  try {
    await installConversationOwner("roleplay");
    const api = makeItemConversations("roleplay");

    const withGreeting = await api.create({ opening: greeting, meta: { title: "Act One" } });
    const empty = await api.create();

    expect((await api.read(withGreeting)).map((m) => m.content)).toEqual([greeting.content]);
    expect(await api.read(empty)).toEqual([]);

    await api.seed(empty, { role: "assistant", content: "A second beginning." });
    expect((await api.read(empty)).map((m) => m.content)).toEqual(["A second beginning."]);

    const listed = await api.list();
    expect(listed.map((c) => c.id).sort()).toEqual([withGreeting, empty].sort());
    expect(listed.find((c) => c.id === withGreeting)?.title).toBe("Act One");
  } finally {
    await cleanup();
  }
});

test("it lists only its OWN — there is nothing of anyone else's to filter", async () => {
  const { cleanup } = useTestDataDir("sdk-conv-scope");
  try {
    await installConversationOwner("roleplay");
    await installConversationOwner("other-item");
    const mine = makeItemConversations("roleplay");
    const theirs = makeItemConversations("other-item");

    const a = await mine.create();
    const b = await theirs.create();
    // A BOS conversation too, so "only mine" is not passing by emptiness.
    await saveConversationMessages("c-bos", "assistant", [{ id: "m", role: "user", content: "hi" }] as ChatMessage[]);

    expect((await mine.list()).map((c) => c.id)).toEqual([a]);
    expect((await theirs.list()).map((c) => c.id)).toEqual([b]);
  } finally {
    await cleanup();
  }
});

test("every method refuses another item's conversation", async () => {
  const { cleanup } = useTestDataDir("sdk-conv-refuse");
  try {
    await installConversationOwner("roleplay");
    await installConversationOwner("other-item");
    const mine = makeItemConversations("roleplay");
    const foreign = await makeItemConversations("other-item").create({ opening: greeting });

    await expect(mine.read(foreign)).rejects.toThrow(ConversationNotYoursError);
    await expect(mine.seed(foreign, greeting)).rejects.toThrow(ConversationNotYoursError);
    await expect(mine.truncate(foreign, "x")).rejects.toThrow(ConversationNotYoursError);
    await expect(mine.editMessage(foreign, "x", { content: "y" })).rejects.toThrow(ConversationNotYoursError);
    await expect(mine.delete(foreign)).rejects.toThrow(ConversationNotYoursError);
    await expect(mine.patchMeta(foreign, { title: "mine now" })).rejects.toThrow(ConversationNotYoursError);
    // And a BOS conversation is just as foreign.
    await expect(mine.read("c-bos")).rejects.toThrow(ConversationNotYoursError);
  } finally {
    await cleanup();
  }
});

test("truncate and editMessage go through the store's own rules", async () => {
  const { cleanup } = useTestDataDir("sdk-conv-edit");
  try {
    await installConversationOwner("roleplay");
    const api = makeItemConversations("roleplay");
    const id = await api.create({ opening: greeting });
    await saveConversationMessages(id, "roleplay", [
      { id: "a1", role: "assistant", content: "one" },
      { id: "u1", role: "user", content: "two" },
      { id: "a2", role: "assistant", content: "three" },
    ] as ChatMessage[]);

    expect(await api.truncate(id, "u1")).toEqual(["u1", "a2"]);
    await api.editMessage(id, "a1", { content: "ONE" });
    expect((await api.read(id)).map((m) => m.content)).toEqual(["ONE"]);
  } finally {
    await cleanup();
  }
});

test("delete removes the conversation and its attachments (Q-1)", async () => {
  const { cleanup } = useTestDataDir("sdk-conv-delete");
  try {
    await installConversationOwner("roleplay");
    const api = makeItemConversations("roleplay");
    const id = await api.create();

    const attachments = await persistAttachments(
      [{ type: "image", mimeType: "image/png", data: Buffer.from("fake").toString("base64") }],
      id,
    );
    await saveConversationMessages(id, "roleplay", [
      { id: "m1", role: "tool", content: "x", toolCallId: "t", attachments },
    ] as ChatMessage[]);

    const loc = await conversationLocation(id);
    if (loc.kind !== "item") throw new Error("expected an item location");
    expect(existsSync(loc.path)).toBe(true);
    expect(existsSync(loc.attachmentsDir)).toBe(true);

    await api.delete(id);

    expect(existsSync(loc.path)).toBe(false);
    expect(existsSync(loc.attachmentsDir), "the bytes belong to that conversation and nothing else").toBe(false);
    expect(await api.list()).toEqual([]);
  } finally {
    await cleanup();
  }
});

test("sdk.data still refuses the conversations subtree (FR-005)", async () => {
  const { cleanup } = useTestDataDir("sdk-conv-refusal-stays");
  try {
    await installConversationOwner("roleplay");
    const { makeItemData } = await import("../../src/lib/bos-plugins/item-data");
    const data = makeItemData("roleplay");
    // Bypassing the store would bypass the single writer and the active-run
    // checks — the refusal protects a directory that is now actually used.
    await expect(data.writeJson("conversations/forged.json", { messages: [] })).rejects.toThrow();
  } finally {
    await cleanup();
  }
});
