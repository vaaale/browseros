// Reading conversation-scoped state never turns "could not read" into "nothing
// here".
//
//   npm run test:unit -- tests/assistant/conversations-server-reads.test.ts
//
// The bugs (src/lib/agent/conversations-server.ts):
//
//  - getConversationActiveFeatureBranch / getConversationConflictSessionId
//    wrapped read + parse + validate in `try { … } catch { return undefined; }`.
//    A damaged conversation — or a stored branch that fails validation — read
//    as "this conversation has no active branch", which the delegate and
//    app-build routes act on.
//  - listConversationsOnBranch skipped any file it could not parse, and
//    `vfs.list(CHATS_DIR).catch(() => [])` turned an unreadable chats directory
//    into "no conversations". The runs route uses it to tell the Supervisor
//    which runs are live on a branch before a merge — a skipped conversation is
//    a live run the merge does not know about.
//  - listDeclaredFeatureBranches (the branch dropdown) did the same silently.
//    Skipping one damaged file there is a deliberate, documented containment —
//    one bad file must not empty the dropdown — but it is now logged.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import * as vfs from "../../src/os/vfs";
import { CHATS_DIR, conversationPath } from "../../src/os/chats-dir";
import {
  getConversationActiveFeatureBranch,
  getConversationConflictSessionId,
  listDeclaredFeatureBranches,
} from "../../src/lib/agent/conversations-server";
import { GET as getRuns } from "../../src/app/api/assistant/runs/route";
import { NextRequest } from "next/server";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(async () => {
  env = useTestDataDir("conversations-server-reads");
  await vfs.mkdir(CHATS_DIR);
});
test.afterEach(() => env.cleanup());

const write = (id: string, body: unknown) =>
  vfs.writeText(conversationPath(id), typeof body === "string" ? body : JSON.stringify(body));

test("a conversation that does not exist, or has no branch, has no active branch", async () => {
  await write("c-plain", { id: "c-plain", messages: [] });
  expect(await getConversationActiveFeatureBranch("c-missing")).toBeUndefined();
  expect(await getConversationActiveFeatureBranch("c-plain")).toBeUndefined();
});

test("a damaged conversation is an error, not 'no active branch'", async () => {
  await write("c-damaged", '{"id":"c-damaged","activeFeatureBranch":"bos/testfixture-damag');
  await expect(getConversationActiveFeatureBranch("c-damaged")).rejects.toThrow(/c-damaged/);
  await expect(getConversationConflictSessionId("c-damaged")).rejects.toThrow(/c-damaged/);
});

test("a stored branch that fails validation is an error, not 'no active branch'", async () => {
  await write("c-bad-branch", { id: "c-bad-branch", activeFeatureBranch: "Not A Branch!", messages: [] });
  await expect(getConversationActiveFeatureBranch("c-bad-branch")).rejects.toThrow(/Invalid feature branch/);
});

test("asking which runs are live on a branch fails when a conversation cannot be read", async () => {
  await write("c-ok", { id: "c-ok", activeFeatureBranch: "bos/testfixture-merge", messages: [] });
  await write("c-damaged", '{"id":"c-damaged","activeFeatureBranch":"bos/testfixture-merge"');

  const res = await getRuns(new NextRequest("http://local/api/assistant/runs?branch=bos/testfixture-merge"));

  expect(res.status).toBe(500);
  expect(((await res.json()) as { error: string }).error).toMatch(/c-damaged/);
});

test("the branch dropdown still lists the readable conversations' branches", async () => {
  await write("c-ok", { id: "c-ok", activeFeatureBranch: "bos/testfixture-listed", messages: [] });
  await write("c-damaged", "{ not json");
  expect(await listDeclaredFeatureBranches()).toEqual(["bos/testfixture-listed"]);
});

// patchConversation (conflict-session binding, agent switch) wrote the file
// directly — read, patch, write — OUTSIDE the conversation store's per-
// conversation write queue, so it could interleave with the agent loop's own
// save and one of the two writes was lost. It now goes through the store.
test("patchConversation waits for the conversation's write queue — it never writes beside it", async () => {
  const { patchConversation } = await import("../../src/lib/agent/conversations-server");
  const { enqueuePerKey } = await import("../../src/lib/agent/write-queue");
  await write("c-queued", { id: "c-queued", messages: [] });

  let release!: () => void;
  const held = enqueuePerKey("c-queued", () => new Promise<void>((r) => { release = r; }));
  const patched = patchConversation("c-queued", { conflictSessionId: "s-1" });
  await new Promise((r) => setTimeout(r, 50));
  const midway = JSON.parse(await vfs.readText(conversationPath("c-queued"))) as { conflictSessionId?: string };
  release();
  await held;
  await patched;

  expect(midway.conflictSessionId).toBeUndefined();
  const after = JSON.parse(await vfs.readText(conversationPath("c-queued"))) as { conflictSessionId?: string };
  expect(after.conflictSessionId).toBe("s-1");
});

test("patchConversation on a conversation that does not exist fails loudly", async () => {
  const { patchConversation } = await import("../../src/lib/agent/conversations-server");
  await expect(patchConversation("c-nowhere", { agentId: "devops" })).rejects.toThrow(/c-nowhere/);
});
