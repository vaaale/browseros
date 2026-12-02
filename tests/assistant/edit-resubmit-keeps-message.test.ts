// An edit-resubmit that changes nothing KEEPS the user's message
// (059 FR-023; design §3.10, §8 row 19).
//
//   npm run test:unit -- tests/assistant/edit-resubmit-keeps-message.test.ts
//
// Edit-resubmit cut from the user's message INCLUSIVE and appended a new one.
// For a real edit that is right. For a regenerate — the same mechanism, with
// the same text — it meant the user's message was destroyed and re-created
// under a new id, losing its identity and (since 059) its recorded time, for a
// message the user never touched. Anything holding that id — a rating, a cue
// offset, an item's own index — was pointing at a message that no longer
// existed.
//
// With no `message` on the request, the message stays exactly as it is and only
// what follows it is cut.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fs } from "fs";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { loadConversationMessages, saveConversationMessages } from "../../src/lib/assistant/conversation-store";
import type { ChatMessage } from "../../src/lib/assistant/messages";

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
let seq = 0;

test.beforeEach(() => {
  env = useTestDataDir("edit-resubmit");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
});
test.afterEach(async () => {
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

async function agent(): Promise<string> {
  const id = `edit-agent-${++seq}`;
  const dir = path.join(env.dir, "agents", id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "AGENT.md"), `---\nname: ${id}\ndescription: fixture\ntools: [file_read]\n---\nFixture.\n`);
  await fs.writeFile(path.join(dir, ".capabilities-migrated"), "1");
  return id;
}

const DONE = (text: string) => `@@e2e ${JSON.stringify({ turns: [{ text }] })}`;

test("a regenerate keeps the user's message — id, content, time and attachments", async () => {
  const agentId = await agent();
  const conversationId = `c-edit-${seq}`;

  // The script lives in the KEPT message, because for a content-less resubmit
  // that is the message which starts the run (e2e-provider.ts).
  const kept = DONE("a SECOND answer");
  const existing: ChatMessage[] = [
    {
      id: "u-keep",
      role: "user",
      content: kept,
      createdAt: 1700000000000,
      attachments: [{ type: "image", mimeType: "image/png", vfsPath: "/Attachments/abc.png" }],
    },
    { id: "a-old", role: "assistant", content: "a FIRST answer" },
  ];
  await saveConversationMessages(conversationId, agentId, existing);

  // No `message`: "answer that same message again".
  // No `message` at all: "answer that same message again".
  const { run } = await startAssistantRun({ conversationId, agentId, editOfMessageId: "u-keep" });
  await run.done;

  const after = await loadConversationMessages(conversationId);
  const user = after.find((m) => m.role === "user")!;

  expect(user.id, "the id must survive — things point at it").toBe("u-keep");
  expect(user.content).toBe(kept);
  expect(user.createdAt, "it was written then, not now").toBe(1700000000000);
  expect(user.attachments?.[0].vfsPath).toBe("/Attachments/abc.png");

  // Only what followed it was cut, and a new reply took its place.
  expect(after.filter((m) => m.role === "user")).toHaveLength(1);
  expect(after.some((m) => m.content === "a FIRST answer"), "the old reply is gone").toBe(false);
  expect(after.at(-1)!.role).toBe("assistant");
});

test("an edit WITH new text still replaces the message, as before", async () => {
  const agentId = await agent();
  const conversationId = `c-edit-b-${seq}`;
  await saveConversationMessages(conversationId, agentId, [
    { id: "u-old", role: "user", content: "the first wording", createdAt: 1700000000000 },
    { id: "a-old", role: "assistant", content: "answered the first wording" },
  ]);

  const { run } = await startAssistantRun({
    conversationId,
    agentId,
    editOfMessageId: "u-old",
    message: DONE("answered the new wording"),
  });
  await run.done;

  const after = await loadConversationMessages(conversationId);
  const user = after.find((m) => m.role === "user")!;
  expect(user.content, "a real edit still changes the text").not.toBe("the first wording");
  expect(after.some((m) => m.content === "answered the first wording")).toBe(false);
});
