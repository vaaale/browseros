// BOS's own chat behaves exactly as it did before 059 (SC-007; design §8 row
// 23) — the second of the plan's two stop-and-report gates.
//
//   npm run test:unit -- tests/assistant/bos-chat-unchanged.test.ts
//
// 059 moved the conversation store onto a storage seam, moved attachment I/O
// below it, replaced both transcript cuts with one, replaced the only in-place
// write with one, and added two new generation kinds. Every one of those
// touches the path the user's own chat uses on every single turn.
//
// This is not a test of the new behaviour. It is the guard on the OLD: if any
// of these changes, the seam has leaked into BOS's own path, and the answer is
// to stop and report rather than to adjust the expectation.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fs } from "fs";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import {
  ActiveRunError,
  NoTurnToDeleteError,
  deleteLastTurn,
  loadConversationMessages,
  saveConversationMessages,
  setMessageFeedback,
} from "../../src/lib/assistant/conversation-store";
import { runManager } from "../../src/lib/assistant/run-manager";
import * as vfs from "../../src/os/vfs";
import type { ChatMessage } from "../../src/lib/assistant/messages";

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
let seq = 0;

test.beforeEach(() => {
  env = useTestDataDir("bos-unchanged");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
});
test.afterEach(async () => {
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

async function agent(): Promise<string> {
  const id = `unchanged-agent-${++seq}`;
  const dir = path.join(env.dir, "agents", id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "AGENT.md"), `---\nname: ${id}\ndescription: fixture\ntools: [file_read]\n---\nFixture.\n`);
  await fs.writeFile(path.join(dir, ".capabilities-migrated"), "1");
  return id;
}

const say = (text: string) => `@@e2e ${JSON.stringify({ turns: [{ text }] })}`;

test("a reply lands in /Documents/Chats, as it always did", async () => {
  const agentId = await agent();
  const conversationId = `c-unchanged-${seq}`;

  const { run } = await startAssistantRun({ conversationId, agentId, message: say("hello back") });
  await run.done;

  // The exact file, in the exact place.
  const file = JSON.parse(await vfs.readText(`/Documents/Chats/${conversationId}.json`));
  expect(file.id).toBe(conversationId);
  expect(file.agentId).toBe(agentId);
  expect(file.messages.map((m: ChatMessage) => m.role)).toEqual(["user", "assistant"]);
  expect(file.messages[1].content).toBe("hello back");
});

test("an attachment still goes to the VFS /Attachments", async () => {
  const { persistAttachments } = await import("../../src/lib/assistant/attachments");
  const [a] = await persistAttachments(
    [{ type: "image", mimeType: "image/png", data: Buffer.from("png").toString("base64") }],
    "c-unchanged-att",
  );
  expect(a.vfsPath).toMatch(/^\/Attachments\//);
  expect((await vfs.list("/Attachments")).map((e) => e.name)).toHaveLength(1);
});

test("delete-last-turn removes the last turn, and refuses during a run", async () => {
  const conversationId = "c-unchanged-del";
  await saveConversationMessages(conversationId, "assistant", [
    { id: "u1", role: "user", content: "one" },
    { id: "a1", role: "assistant", content: "first" },
    { id: "u2", role: "user", content: "two" },
    { id: "a2", role: "assistant", content: "second" },
  ] as ChatMessage[]);

  const remaining = await deleteLastTurn(conversationId);
  expect(remaining.messages.map((m) => m.id)).toEqual(["u1", "a1"]);

  const run = runManager().create(conversationId, "assistant");
  try {
    await expect(deleteLastTurn(conversationId)).rejects.toThrow(ActiveRunError);
  } finally {
    runManager().finish(run, "done");
  }

  await deleteLastTurn(conversationId);
  await expect(deleteLastTurn(conversationId)).rejects.toThrow(NoTurnToDeleteError);
});

test("thumbs feedback still stamps the message, and refuses during a run", async () => {
  const conversationId = "c-unchanged-fb";
  await saveConversationMessages(conversationId, "assistant", [
    { id: "u1", role: "user", content: "one" },
    { id: "a1", role: "assistant", content: "first" },
  ] as ChatMessage[]);

  await setMessageFeedback(conversationId, "a1", { rating: "up", at: 123 });
  expect((await loadConversationMessages(conversationId))[1].feedback).toEqual({ rating: "up", at: 123 });

  const run = runManager().create(conversationId, "assistant");
  try {
    await expect(setMessageFeedback(conversationId, "a1", { rating: "down", at: 456 })).rejects.toThrow(ActiveRunError);
  } finally {
    runManager().finish(run, "done");
  }
});

test("edit-resubmit with new text replaces the turn, as before", async () => {
  const agentId = await agent();
  const conversationId = `c-unchanged-edit-${seq}`;
  await saveConversationMessages(conversationId, agentId, [
    { id: "u1", role: "user", content: "first wording" },
    { id: "a1", role: "assistant", content: "answered first" },
  ] as ChatMessage[]);

  const { run } = await startAssistantRun({
    conversationId,
    agentId,
    editOfMessageId: "u1",
    message: say("answered second"),
  });
  await run.done;

  const after = await loadConversationMessages(conversationId);
  expect(after.filter((m) => m.role === "user")).toHaveLength(1);
  expect(after.some((m) => m.content === "answered first")).toBe(false);
  expect(after.at(-1)!.content).toBe("answered second");
});

test("a stopped reply is still discarded by default", async () => {
  const agentId = await agent();
  const conversationId = `c-unchanged-stop-${seq}`;
  const slow = `@@e2e ${JSON.stringify({ turns: [{ text: "a long answer arriving slowly", deltas: 8, delayMs: 40 }] })}`;

  const { run } = await startAssistantRun({ conversationId, agentId, message: slow });
  // Cancel ON the first delta, not after polling for it: a poll that wakes
  // late under a loaded suite finds the 320 ms reply already finished, and
  // there is then nothing left to discard.
  const off = runManager().subscribe(run, 0, (e) => {
    if (e.type === "text_delta") runManager().cancel(run.id);
  });
  await run.done;
  off();

  const after = await loadConversationMessages(conversationId);
  expect(after.filter((m) => m.role === "assistant"), "the 2026-07-11 decision").toHaveLength(0);
});

test("a second run in the same conversation is still refused", async () => {
  const agentId = await agent();
  const conversationId = `c-unchanged-active-${seq}`;
  const run = runManager().create(conversationId, agentId);
  try {
    await expect(startAssistantRun({ conversationId, agentId, message: say("x") })).rejects.toThrow(ActiveRunError);
  } finally {
    runManager().finish(run, "done");
  }
});
