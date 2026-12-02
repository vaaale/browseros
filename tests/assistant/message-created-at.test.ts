// Every message a conversation gains records when it was written
// (059 FR-018, FR-019; design §3.7, §8 row 11).
//
//   npm run test:unit -- tests/assistant/message-created-at.test.ts
//
// `ChatMessage` declared eleven fields — id, role, content, toolCalls,
// toolCallId, attachments, feedback, reasoning, cues, error, injected — and no
// time. Nothing could say when a message was written, so a long transcript
// could not be grouped by day or show a gap, and an edit-resubmit that claims
// to keep a user message "exactly as it is" had no time to keep.
//
// The field is OPTIONAL and never backfilled: absent means unknown. Writing a
// time onto an old message at save time would invent data, and BOS shares one
// canonical data dir across versions, so an older build must keep reading
// these files (AGENTS.md §1.3).
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fs } from "fs";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { loadConversationMessages, saveConversationMessages } from "../../src/lib/assistant/conversation-store";
import * as vfs from "../../src/os/vfs";

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
let seq = 0;

test.beforeEach(() => {
  env = useTestDataDir("created-at");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
});
test.afterEach(async () => {
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

async function agent(): Promise<string> {
  const id = `createdat-agent-${++seq}`;
  const dir = path.join(env.dir, "agents", id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "AGENT.md"), `---\nname: ${id}\ndescription: fixture\ntools: [file_read]\n---\nFixture.\n`);
  await fs.writeFile(path.join(dir, ".capabilities-migrated"), "1");
  return id;
}

test("a run stamps both the user message and the reply", async () => {
  const agentId = await agent();
  const conversationId = `c-createdat-${seq}`;
  const before = Date.now();

  const script = { turns: [{ text: "hello back" }] };
  const { run } = await startAssistantRun({ conversationId, agentId, message: `@@e2e ${JSON.stringify(script)}` });
  await run.done;
  const after = Date.now();

  const messages = await loadConversationMessages(conversationId);
  expect(messages.length, "a user turn and a reply").toBeGreaterThanOrEqual(2);

  for (const m of messages) {
    expect(m.createdAt, `${m.role} message ${m.id} has no time`).toBeTruthy();
    expect(m.createdAt!).toBeGreaterThanOrEqual(before);
    expect(m.createdAt!).toBeLessThanOrEqual(after);
  }
  // In order: a reply is never written before the message it answers.
  const times = messages.map((m) => m.createdAt!);
  expect([...times].sort((a, b) => a - b)).toEqual(times);
});

test("a conversation written before 059 loads unchanged, and is NOT backfilled", async () => {
  const conversationId = "c-legacy";
  // Exactly what an older BOS wrote: messages with no time.
  await vfs.mkdir("/Documents/Chats");
  await vfs.writeText(
    `/Documents/Chats/${conversationId}.json`,
    JSON.stringify({
      id: conversationId,
      title: "Old chat",
      createdAt: 1700000000000,
      agentId: "assistant",
      messages: [
        { id: "old-1", role: "user", content: "written long ago" },
        { id: "old-2", role: "assistant", content: "and answered" },
      ],
    }),
  );

  const loaded = await loadConversationMessages(conversationId);
  expect(loaded.map((m) => m.content)).toEqual(["written long ago", "and answered"]);
  expect(loaded.every((m) => m.createdAt === undefined), "absent means unknown, not now").toBe(true);

  // Re-saving must not invent times for messages that never had them.
  await saveConversationMessages(conversationId, "assistant", loaded);
  const persisted = JSON.parse(await vfs.readText(`/Documents/Chats/${conversationId}.json`));
  expect(persisted.messages.every((m: { createdAt?: number }) => m.createdAt === undefined)).toBe(true);
  // The file's own createdAt — a different field, on the conversation — survives.
  expect(persisted.createdAt).toBe(1700000000000);
});
