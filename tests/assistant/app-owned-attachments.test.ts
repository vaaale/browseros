// An app-owned conversation's attachment BYTES live with the conversation, not
// in the VFS (059 FR-002a, SC-001a; design §3.3, §8 row 4).
//
//   npm run test:unit -- tests/assistant/app-owned-attachments.test.ts
//
// Found during Clarify, not drafting. The store strips attachment bytes to
// `/Attachments` and rehydrates them on read, and that stripping sits ABOVE the
// storage seam — so moving the TRANSCRIPT into the item's data directory would
// have left its images behind in the user's Files app: openable, movable, and
// deletable out from under the item. A private conversation whose pictures are
// public is not private.
//
// The reference format carries the answer: an absolute ref means the VFS (every
// value written before 059), a relative one means this conversation's own
// directory. Backward-compatible by construction — no migration, no version
// field (design ADR-3).
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, readdirSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { installConversationOwner } from "../apps/_item-fixture";
import { persistAttachments, withRehydratedBytes } from "../../src/lib/assistant/attachments";
import { conversationLocation } from "../../src/lib/assistant/conversation-location";
import { loadConversationMessages, saveConversationMessages } from "../../src/lib/assistant/conversation-store";
import * as vfs from "../../src/os/vfs";
import type { Attachment, ChatMessage } from "../../src/lib/assistant/messages";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const image = (): Attachment => ({ type: "image", mimeType: "image/png", data: PNG.toString("base64") });

/** What the VFS attachment folder holds, or [] when it was never created. */
async function vfsAttachments(): Promise<string[]> {
  return (
    await vfs.list("/Attachments").catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return [];
      throw err;
    })
  ).map((e) => e.name);
}

test("a BOS conversation's attachment still goes to the VFS, by an absolute ref", async () => {
  const { cleanup } = useTestDataDir("att-bos");
  try {
    const [a] = await persistAttachments([image()], "c-ordinary");
    expect(a.vfsPath, "absolute means the VFS — unchanged from before 059").toMatch(/^\/Attachments\/[0-9a-f]{16}\.png$/);
    expect((await vfs.readBuffer(a.vfsPath!)).equals(PNG)).toBe(true);
  } finally {
    await cleanup();
  }
});

test("an app-owned conversation's attachment writes ZERO bytes under the VFS", async () => {
  const { cleanup } = useTestDataDir("att-item");
  try {
    const owner = await installConversationOwner("roleplay");
    const id = owner.conversationId();

    const [a] = await persistAttachments([image()], id);

    // A relative ref — "inside this conversation's own directory".
    expect(a.vfsPath).toBeTruthy();
    expect(a.vfsPath!.startsWith("/"), `expected a relative ref, got ${a.vfsPath}`).toBe(false);
    expect(a.vfsPath).toMatch(/^attachments\/[0-9a-f]{16}\.png$/);

    // The decisive assertion (SC-001a).
    expect(await vfsAttachments(), "an app-owned image must not reach the user's Files app").toEqual([]);

    const loc = await conversationLocation(id);
    if (loc.kind !== "item") throw new Error("expected an item location");
    expect(existsSync(join(loc.attachmentsDir, a.vfsPath!.split("/").pop()!))).toBe(true);
    expect(readdirSync(loc.attachmentsDir)).toHaveLength(1);
  } finally {
    await cleanup();
  }
});

test("the bytes round-trip through the store, from the place they were written", async () => {
  const { cleanup } = useTestDataDir("att-roundtrip");
  try {
    const owner = await installConversationOwner("roleplay");
    const id = owner.conversationId();

    const attachments = await persistAttachments([image()], id);
    const messages: ChatMessage[] = [{ id: "m1", role: "tool", content: "here", toolCallId: "t1", attachments }];
    await saveConversationMessages(id, "roleplay-agent", messages);

    const loaded = await loadConversationMessages(id);
    const back = loaded[0].attachments![0];
    expect(back.data, "rehydrated for the model's next turn").toBe(PNG.toString("base64"));
    expect(await vfsAttachments()).toEqual([]);
  } finally {
    await cleanup();
  }
});

test("an attachment persisted twice is stored once, per conversation", async () => {
  const { cleanup } = useTestDataDir("att-dedupe");
  try {
    const owner = await installConversationOwner("roleplay");
    const id = owner.conversationId();

    const first = await persistAttachments([image()], id);
    const second = await persistAttachments([image()], id);
    expect(second[0].vfsPath).toBe(first[0].vfsPath);

    const loc = await conversationLocation(id);
    if (loc.kind !== "item") throw new Error("expected an item location");
    expect(readdirSync(loc.attachmentsDir)).toHaveLength(1);
  } finally {
    await cleanup();
  }
});

test("an already-persisted absolute ref keeps resolving — no migration", async () => {
  const { cleanup } = useTestDataDir("att-legacy");
  try {
    const owner = await installConversationOwner("roleplay");
    const id = owner.conversationId();

    // A transcript written before 059 could only hold an absolute VFS ref.
    await vfs.mkdir("/Attachments");
    await vfs.writeBuffer("/Attachments/deadbeefdeadbeef.png", PNG);
    const messages: ChatMessage[] = [
      {
        id: "m1",
        role: "tool",
        content: "old",
        toolCallId: "t1",
        attachments: [{ type: "image", mimeType: "image/png", vfsPath: "/Attachments/deadbeefdeadbeef.png" }],
      },
    ];

    const rehydrated = await withRehydratedBytes(messages, id);
    expect(rehydrated[0].attachments![0].data).toBe(PNG.toString("base64"));
  } finally {
    await cleanup();
  }
});
