// An app-owned conversation is absent from every list BOS keeps of the user's
// chats — because it is not in the folder those lists read, not because a
// filter remembers to skip it (059 FR-004; design §3.2, §8 row 3).
//
//   npm run test:unit -- tests/assistant/chat-enumeration-excludes-app-owned.test.ts
//
// Five modules enumerate `CHATS_DIR`: the browser's chat list, the server's
// branch listing, the memory fast loop, self-heal's diagnostician and gitops
// reconcile. Had app-owned conversations been stored there under a different
// NAME, every one of them would have needed to learn about owners — five
// filters, each of which a sixth enumerator would forget. Storing them
// elsewhere makes the exclusion structural, and that is the property this
// test protects: it fails both if an app-owned conversation shows up, AND if
// an enumerator starts filtering by owner.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { installConversationOwner } from "../apps/_item-fixture";
import { saveConversationMessages } from "../../src/lib/assistant/conversation-store";
import { listConversationsOnBranch } from "../../src/lib/agent/conversations-server";
import { CHATS_DIR } from "../../src/os/chats-dir";
import * as vfs from "../../src/os/vfs";
import type { ChatMessage } from "../../src/lib/assistant/messages";

const ROOT = join(__dirname, "../..");
const turn = (): ChatMessage[] => [{ id: "m1", role: "user", content: "a private line" }];

/** Every module that reads the user's chat folder (059 §3.2). */
const ENUMERATORS = [
  "src/lib/agent/conversations.ts",
  "src/lib/agent/conversations-server.ts",
  "src/lib/agent/memory/fast-loop.ts",
  "src/lib/self-heal/diagnostician.ts",
  "src/lib/gitops/reconcile.ts",
];

test("an app-owned conversation is in no chat list, and leaves the chat folder empty", async () => {
  const { cleanup } = useTestDataDir("enum-excludes");
  try {
    const owner = await installConversationOwner("roleplay");
    const appOwned = owner.conversationId();

    await saveConversationMessages(appOwned, "roleplay-agent", turn());
    // One ordinary BOS conversation, so "empty" cannot pass for the wrong reason.
    await saveConversationMessages("c-ordinary", "assistant", turn());
    await vfs.writeText(`${CHATS_DIR}/c-ordinary.json`, await vfs.readText(`${CHATS_DIR}/c-ordinary.json`));

    const entries = (await vfs.list(CHATS_DIR)).map((e) => e.name);
    expect(entries).toEqual(["c-ordinary.json"]);
    expect(entries.some((n) => n.includes("app."))).toBe(false);

    // And through a real listing function, not just the directory.
    const onBranch = await listConversationsOnBranch("bos/testfixture-enum");
    expect(onBranch).not.toContain(appOwned);
  } finally {
    await cleanup();
  }
});

test("no enumerator filters by owner — the exclusion stays structural", () => {
  // If one of these learns about owners, app-owned conversations have moved
  // back into the user's folder and the exclusion has become something a
  // sixth enumerator can forget.
  const filtering = ENUMERATORS.filter((rel) => /\bownerOf\b|ConversationOwner/.test(readFileSync(join(ROOT, rel), "utf8")));
  expect(filtering, "these decide what to list by asking who owns it").toEqual([]);
});
