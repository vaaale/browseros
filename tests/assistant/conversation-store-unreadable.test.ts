// An unreadable conversation file is an error — never an empty conversation
// that the next save overwrites.
//
//   npm run test:unit -- tests/assistant/conversation-store-unreadable.test.ts
//
// The bug (src/lib/assistant/conversation-store.ts):
//
//     async function readFile(conversationId) {
//       try { … JSON.parse(await vfs.readText(pathFor(conversationId))) … }
//       catch { return undefined; }
//     }
//
// "No such file" and "file I could not parse/read" both came back undefined. The
// agent loop then loaded an EMPTY history, appended the user's message and
// saved — `saveConversationMessages` builds a fresh file when `readFile` returns
// undefined — replacing the whole transcript, title and metadata with one turn.
// A chat file damaged by a partial write, a disk error or a permissions problem
// was destroyed by the next message sent to it.
//
// Driven through startAssistantRun (the path that loses the data) and the
// store's own load/save, which the loop uses as its io.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import * as vfs from "../../src/os/vfs";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { loadConversationMessages, saveConversationMessages } from "../../src/lib/assistant/conversation-store";

const DAMAGED = '{"id":"c-damaged","title":"Six weeks of work","messages":[{"id":"m1","role":"user","content":"hel';
const path = (id: string) => `/Documents/Chats/${id}.json`;

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;

test.beforeEach(async () => {
  env = useTestDataDir("conversation-store-unreadable");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
  await vfs.mkdir("/Documents/Chats");
  await vfs.writeText(path("c-damaged"), DAMAGED);
});

test.afterEach(async () => {
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

test("a message sent to a damaged conversation fails the run and leaves the file untouched", async () => {
  const agent = await createSubAgent({ name: "Store Probe", description: "fixture", systemPrompt: "fixture", tools: [] });

  const { run } = await startAssistantRun({
    conversationId: "c-damaged",
    agentId: agent.id,
    message: '@@e2e {"turns":[{"text":"ok"}]}',
  });
  await run.done;

  expect(run.status).toBe("error");
  expect(await vfs.readText(path("c-damaged"))).toBe(DAMAGED);
});

test("loading a damaged conversation throws and names it", async () => {
  await expect(loadConversationMessages("c-damaged")).rejects.toThrow(/c-damaged/);
});

test("saving into a damaged conversation throws instead of replacing it", async () => {
  await expect(
    saveConversationMessages("c-damaged", "default_agent", [{ id: "m2", role: "user", content: "hi" }]),
  ).rejects.toThrow(/c-damaged/);
  expect(await vfs.readText(path("c-damaged"))).toBe(DAMAGED);
});

test("a conversation that does not exist yet still loads empty and is created on save", async () => {
  expect(await loadConversationMessages("c-new")).toEqual([]);
  await saveConversationMessages("c-new", "default_agent", [{ id: "m1", role: "user", content: "hi" }]);
  const file = JSON.parse(await vfs.readText(path("c-new"))) as { messages: unknown[] };
  expect(file.messages).toHaveLength(1);
});
