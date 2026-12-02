// The conversation store writes through a SEAM, not straight at the VFS
// (059 §3.2, design §8 row 2).
//
//   npm run test:unit -- tests/assistant/conversation-storage-seam.test.ts
//
// The store reached `@/os/vfs` in six places — `readText` once, `writeText`
// five times, `mkdir` once — each through `pathFor` → `conversationPath`. That
// fixed EVERY conversation's home to `/Documents/Chats/<id>.json`, so an
// app-owned conversation would have been stored in the user's own chat folder:
// visible in the Files app, listed by the chat picker, deletable by hand. The
// destination has to be a choice the owner makes.
//
// Driven through the STORE, not through the seam module, because the seam
// existing proves nothing — the defect is that the store does not use it.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, readFileSync } from "fs";
import { useTestDataDir } from "../services/_test-env";
import { installConversationOwner } from "../apps/_item-fixture";
import {
  loadConversationMessages,
  readConversationFile,
  saveConversationMessages,
} from "../../src/lib/assistant/conversation-store";
import { conversationLocation } from "../../src/lib/assistant/conversation-location";
import * as vfs from "../../src/os/vfs";
import type { ChatMessage } from "../../src/lib/assistant/messages";

const turn = (): ChatMessage[] => [
  { id: "m1", role: "user", content: "hello" },
  { id: "m2", role: "assistant", content: "hi there" },
];

test("an app-owned conversation is stored in its item's data directory, never in the VFS", async () => {
  const { cleanup } = useTestDataDir("seam-item");
  try {
    const owner = await installConversationOwner("roleplay");
    const id = owner.conversationId();

    await saveConversationMessages(id, "assistant", turn());

    const loc = await conversationLocation(id);
    expect(loc.kind).toBe("item");
    if (loc.kind !== "item") return;

    // It is on disk where the owner says…
    expect(existsSync(loc.path), `expected the transcript at ${loc.path}`).toBe(true);
    expect(JSON.parse(readFileSync(loc.path, "utf8")).messages).toHaveLength(2);

    // …and NOT in the user's chat folder, under any name. The folder may not
    // exist at all, which is the only absence worth tolerating here.
    await expect(vfs.readText(`/Documents/Chats/${id}.json`)).rejects.toMatchObject({ code: "ENOENT" });
    const chats = await vfs.list("/Documents/Chats").catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return [];
      throw err;
    });
    expect(chats).toEqual([]);
  } finally {
    await cleanup();
  }
});

test("it reads back through the store, with its metadata", async () => {
  const { cleanup } = useTestDataDir("seam-roundtrip");
  try {
    const owner = await installConversationOwner("roleplay");
    const id = owner.conversationId();

    await saveConversationMessages(id, "roleplay-agent", turn());
    expect((await loadConversationMessages(id)).map((m) => m.content)).toEqual(["hello", "hi there"]);

    const file = await readConversationFile(id);
    expect(file?.id).toBe(id);
    expect(file?.agentId).toBe("roleplay-agent");
    expect(file?.createdAt, "a fresh file gets its creation time").toBeTruthy();
  } finally {
    await cleanup();
  }
});

test("a damaged app-owned file THROWS rather than reading as absent", async () => {
  const { cleanup } = useTestDataDir("seam-damaged");
  try {
    const owner = await installConversationOwner("roleplay");
    const id = owner.conversationId();
    await saveConversationMessages(id, "assistant", turn());

    const loc = await conversationLocation(id);
    if (loc.kind !== "item") throw new Error("expected an item location");
    const { writeFileSync } = await import("fs");
    writeFileSync(loc.path, "{ not json");

    // The contract the VFS side already has: "absent" means create a fresh
    // file, so a damaged file reported as absent would let the next save
    // replace the whole transcript with one turn.
    await expect(readConversationFile(id)).rejects.toThrow();
  } finally {
    await cleanup();
  }
});

test("BOS's own conversations are untouched by the seam", async () => {
  // The guard on the whole refactor: the VFS implementation IS today's code,
  // so this must pass before the store is moved onto the seam and after.
  const { cleanup } = useTestDataDir("seam-bos");
  try {
    await saveConversationMessages("c-plain", "assistant", turn());

    expect(JSON.parse(await vfs.readText("/Documents/Chats/c-plain.json")).messages).toHaveLength(2);
    expect((await loadConversationMessages("c-plain")).map((m) => m.id)).toEqual(["m1", "m2"]);
  } finally {
    await cleanup();
  }
});
