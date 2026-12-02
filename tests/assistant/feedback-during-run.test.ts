// A thumbs rating is never accepted and then silently lost; neither is a
// delete-last-turn (055 D-4, FR-006/FR-012, SC-003; design §3.4).
//
//   npm run test:unit -- tests/assistant/feedback-during-run.test.ts
//
// The agent loop keeps the transcript in memory and saves the WHOLE message
// array at every step (agent-loop.ts → saveConversationMessages). The feedback
// PATCH stamped a message without checking for a run, so a rating given while a
// reply was being written was saved — and then overwritten by the loop's next
// save. Its route comment claimed feedback was "gated on there being no active
// run"; the code did not gate it.
//
// Two more gaps sit behind the obvious one, so the fix is three-part:
//   - the check must happen INSIDE the conversation's write queue;
//   - the loop's FIRST transcript read must go through the same queue — else
//     "PATCH checks, no run → run starts and reads → PATCH writes → loop saves
//     its stale copy" still loses the rating;
//   - DELETE (last turn) checked for a run OUTSIDE the queue, then did an
//     unqueued read followed by a queued save — the same race, losing turns.
//
// Driven through the route handlers and startAssistantRun with the scripted
// provider, because that is where the writes race; the queue-order cases use
// conversationIO(), the exact facade startAssistantRun hands the loop.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { runManager } from "../../src/lib/assistant/run-manager";
import { enqueuePerKey } from "../../src/lib/agent/write-queue";
import {
  conversationIO,
  readConversationFile,
  saveConversationMessages,
} from "../../src/lib/assistant/conversation-store";
import { PATCH, DELETE } from "../../src/app/api/assistant/conversations/[conversationId]/messages/route";
import type { ChatMessage } from "../../src/lib/assistant/messages";
import * as vfs from "../../src/os/vfs";
import { conversationPath } from "../../src/os/chats-dir";

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;

test.beforeEach(() => {
  env = useTestDataDir("feedback-during-run");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
});

test.afterEach(async () => {
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

const SLOW = '@@e2e {"turns":[{"text":"a slow reply being written","deltas":20,"delayMs":50}]}';
const FAST = '@@e2e {"turns":[{"text":"done"}]}';

function patchFeedback(conversationId: string, body: unknown) {
  return PATCH(
    new NextRequest(`http://bos.test/api/assistant/conversations/${conversationId}/messages`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ conversationId }) },
  );
}

function deleteLastTurn(conversationId: string) {
  return DELETE(
    new NextRequest(`http://bos.test/api/assistant/conversations/${conversationId}/messages`, { method: "DELETE" }),
    { params: Promise.resolve({ conversationId }) },
  );
}

async function agentId(): Promise<string> {
  const agent = await createSubAgent({
    name: "Feedback Probe",
    description: "fixture agent for feedback races",
    systemPrompt: "You are a fixture.",
    tools: [],
  });
  return agent.id;
}

async function seed(conversationId: string, agent: string, messages: ChatMessage[]): Promise<void> {
  await saveConversationMessages(conversationId, agent, messages);
}

async function storedMessage(conversationId: string, messageId: string) {
  const file = await readConversationFile(conversationId);
  return (file?.messages as Array<{ id?: string; feedback?: unknown }>).find((m) => m.id === messageId);
}

const TURN: ChatMessage[] = [
  { id: "m1", role: "user", content: "hello" },
  { id: "m2", role: "assistant", content: "hi there" },
];

test("a rating sent while a reply runs is refused, and nothing is written", async () => {
  const conv = "c-feedback-during-run";
  const agent = await agentId();
  await seed(conv, agent, TURN);

  const { run } = await startAssistantRun({ conversationId: conv, agentId: agent, message: SLOW });
  expect(runManager().activeInThisProcess(conv)).toBeTruthy();

  const res = await patchFeedback(conv, { messageId: "m2", feedback: { rating: "up" } });
  expect(res.status).toBe(409);
  expect(((await res.json()) as { error: string }).error).toMatch(/reply is running/);
  expect((await storedMessage(conv, "m2"))?.feedback).toBeUndefined();

  await run.done;
  expect((await storedMessage(conv, "m2"))?.feedback).toBeUndefined();
});

test("a rating saved after a run survives a later run's whole-transcript saves", async () => {
  const conv = "c-feedback-survives";
  const agent = await agentId();
  await seed(conv, agent, TURN);

  const res = await patchFeedback(conv, { messageId: "m2", feedback: { rating: "down", at: 1234 } });
  expect(res.status).toBe(200);
  expect((await storedMessage(conv, "m2"))?.feedback).toEqual({ rating: "down", at: 1234 });

  const { run } = await startAssistantRun({ conversationId: conv, agentId: agent, message: FAST });
  await run.done;
  expect((await storedMessage(conv, "m2"))?.feedback).toEqual({ rating: "down", at: 1234 });
});

test("the loop's first read waits for a write already queued on the conversation", async () => {
  // A queued writer that has ALREADY passed its "no run" check (the PATCH's
  // critical section) holds the conversation. The loop's first read must come
  // after it, or the loop saves a copy that predates the rating.
  const conv = "c-feedback-queue-order";
  const agent = await agentId();
  await seed(conv, agent, TURN);

  let openGate!: () => void;
  const gate = new Promise<void>((resolve) => (openGate = resolve));
  const writer = enqueuePerKey(conv, async () => {
    await gate;
    const file = await readConversationFile(conv);
    const m2 = (file!.messages as Array<{ id?: string; feedback?: unknown }>).find((m) => m.id === "m2")!;
    m2.feedback = { rating: "up", at: 1 };
    await vfs.writeText(conversationPath(conv), JSON.stringify(file, null, 2));
  });

  const firstRead = conversationIO(conv, agent).loadMessages();
  // Give an UNQUEUED read the time to complete before the writer runs. A queued
  // read cannot complete until the gate opens, whatever this wait is.
  await new Promise((resolve) => setTimeout(resolve, 50));
  openGate();
  await writer;

  const loaded = await firstRead;
  expect(loaded.find((m) => m.id === "m2")?.feedback).toEqual({ rating: "up", at: 1 });
});

test("an unknown conversation or message is a 404; a malformed body is a 400", async () => {
  const conv = "c-feedback-not-found";
  const agent = await agentId();
  await seed(conv, agent, TURN);

  expect((await patchFeedback("c-nope", { messageId: "m2", feedback: { rating: "up" } })).status).toBe(404);
  expect((await patchFeedback(conv, { messageId: "nope", feedback: { rating: "up" } })).status).toBe(404);
  expect((await patchFeedback(conv, { messageId: "m2", feedback: { rating: "sideways" } })).status).toBe(400);
  expect((await patchFeedback(conv, "{not json")).status).toBe(400);
});

test("delete-last-turn while a reply runs is refused, and keeps every turn", async () => {
  const conv = "c-delete-during-run";
  const agent = await agentId();
  await seed(conv, agent, TURN);

  const { run } = await startAssistantRun({ conversationId: conv, agentId: agent, message: SLOW });
  const res = await deleteLastTurn(conv);
  expect(res.status).toBe(409);
  await run.done;

  const file = await readConversationFile(conv);
  const ids = (file!.messages as Array<{ id?: string; role?: string }>).map((m) => m.role);
  expect(ids.filter((r) => r === "user")).toHaveLength(2); // the seeded turn AND the run's turn
});

test("delete-last-turn reads the transcript inside the queue, after a write already queued", async () => {
  const conv = "c-delete-queue-order";
  const agent = await agentId();
  const T1: ChatMessage[] = [
    { id: "u1", role: "user", content: "one" },
    { id: "a1", role: "assistant", content: "first" },
  ];
  const T2: ChatMessage[] = [
    { id: "u2", role: "user", content: "two" },
    { id: "a2", role: "assistant", content: "second" },
  ];
  const T3: ChatMessage[] = [
    { id: "u3", role: "user", content: "three" },
    { id: "a3", role: "assistant", content: "third" },
  ];
  await seed(conv, agent, [...T1, ...T2]);

  let openGate!: () => void;
  const gate = new Promise<void>((resolve) => (openGate = resolve));
  const writer = enqueuePerKey(conv, async () => {
    await gate;
    const file = await readConversationFile(conv);
    file!.messages = [...(file!.messages as ChatMessage[]), ...T3];
    await vfs.writeText(conversationPath(conv), JSON.stringify(file, null, 2));
  });

  const deleting = deleteLastTurn(conv);
  await new Promise((resolve) => setTimeout(resolve, 50));
  openGate();
  await writer;
  const res = await deleting;
  expect(res.status).toBe(200);

  const file = await readConversationFile(conv);
  expect((file!.messages as Array<{ id?: string }>).map((m) => m.id)).toEqual(["u1", "a1", "u2", "a2"]);
});
