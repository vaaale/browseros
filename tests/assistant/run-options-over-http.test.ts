// 059's run options reach a run THROUGH THE ROUTE (059 FR-022, FR-023,
// FR-024; the defect found by the role-play item's US1).
//
//   npm run test:unit -- tests/assistant/run-options-over-http.test.ts
//
// 059 added three things a run can be asked for:
//
//   - `generation: "continue" | "draft"` — extend the last reply, or answer
//     without persisting anything (FR-022);
//   - a CONTENT-LESS `editOfMessageId` — answer that same message again, i.e.
//     Regenerate (FR-023);
//   - `keepPartialOnStop` — a stopped reply keeps what it wrote (FR-024).
//
// All three were implemented in `startAssistantRun` and tested THERE
// (tests/assistant/generation-continue.test.ts and friends), and 059 was
// marked done. None of them reached `POST /api/assistant/runs`: the route
// parsed none of `generation` and `keepPartialOnStop`, and refused any body
// without a `message` — so content-less Regenerate and every `generation`
// were a 400. No HTTP caller could use any of them: not BOS's own chat, not an
// app through the assistant broker.
//
// AGENTS.md §1.1, almost word for word: "Drive the path the product uses, not
// the helper you just wrote." These tests call the ROUTE.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fs } from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { POST } from "../../src/app/api/assistant/runs/route";
import { loadConversationMessages, saveConversationMessages } from "../../src/lib/assistant/conversation-store";
import { runManager } from "../../src/lib/assistant/run-manager";
import type { ChatMessage } from "../../src/lib/assistant/messages";

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
let seq = 0;

test.beforeEach(() => {
  env = useTestDataDir("run-options-http");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
});
test.afterEach(async () => {
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

async function agent(): Promise<string> {
  const id = `http-opts-agent-${++seq}`;
  const dir = path.join(env.dir, "agents", id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "AGENT.md"), `---\nname: ${id}\ndescription: fixture\ntools: [file_read]\n---\nFixture.\n`);
  await fs.writeFile(path.join(dir, ".capabilities-migrated"), "1");
  return id;
}

const script = (text: string, extra: Record<string, unknown> = {}) => `@@e2e ${JSON.stringify({ turns: [{ text, ...extra }] })}`;

/** POST /api/assistant/runs, as a browser or the broker would. */
async function start(body: Record<string, unknown>) {
  const res = await POST(
    new NextRequest("http://localhost/api/assistant/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, body: (await res.json()) as { runId?: string; error?: string } };
}

async function settle(runId: string) {
  const run = runManager().get(runId);
  if (run) await run.done;
}

// ── generation (FR-022) ────────────────────────────────────────────────────

test("continue, over HTTP, with no message — extends the last reply", async () => {
  const agentId = await agent();
  const conversationId = `c-http-continue-${seq}`;
  const messages: ChatMessage[] = [
    { id: "u1", role: "user", content: script(" behind it is a stair."), createdAt: 1 },
    { id: "a1", role: "assistant", content: "The door opens and", createdAt: 2 },
  ];
  await saveConversationMessages(conversationId, agentId, messages);

  const { status, body } = await start({ conversationId, agentId, generation: "continue" });
  expect(status, body.error).toBe(201);
  await settle(body.runId!);

  const after = await loadConversationMessages(conversationId);
  // Still ONE assistant message, and no new user turn: continued, not answered.
  expect(after.filter((m) => m.role === "user")).toHaveLength(1);
  expect(after.filter((m) => m.role === "assistant")).toHaveLength(1);
  expect(after.at(-1)?.content).toContain("The door opens and");
});

test("draft, over HTTP — answers and persists NOTHING", async () => {
  const agentId = await agent();
  const conversationId = `c-http-draft-${seq}`;
  const messages: ChatMessage[] = [
    { id: "u1", role: "user", content: "hello", createdAt: 1 },
    { id: "a1", role: "assistant", content: "Hi.", createdAt: 2 },
  ];
  await saveConversationMessages(conversationId, agentId, messages);

  const { status, body } = await start({ conversationId, agentId, generation: "draft", message: script("A suggested reply.") });
  expect(status, body.error).toBe(201);
  await settle(body.runId!);

  const after = await loadConversationMessages(conversationId);
  expect(after.map((m) => m.id)).toEqual(["u1", "a1"]);
});

test("an UNKNOWN generation is refused, not quietly treated as a normal reply", async () => {
  // A typo that became an ordinary reply would append a message the caller
  // asked not to have.
  const agentId = await agent();
  const { status, body } = await start({ conversationId: `c-http-bad-gen-${seq}`, agentId, generation: "contnue", message: "x" });
  expect(status).toBe(400);
  expect(body.error).toMatch(/generation/);
});

test("steer + generation is refused — they answer different questions", async () => {
  // 059's own rule, which the route now enforces at the edge too.
  // WITH a message, so "message required" cannot be why it is refused — the
  // first version of this test passed for exactly that wrong reason.
  const agentId = await agent();
  const { status, body } = await start({ conversationId: `c-http-steer-gen-${seq}`, agentId, generation: "draft", mode: "steer", message: "x" });
  expect(status).toBe(400);
  expect(body.error).toMatch(/steer|generation/);
});

// ── regenerate (FR-023) ────────────────────────────────────────────────────

test("regenerate, over HTTP — a content-less edit answers the same message again", async () => {
  const agentId = await agent();
  const conversationId = `c-http-regen-${seq}`;
  const messages: ChatMessage[] = [
    { id: "u1", role: "user", content: script("A different answer."), createdAt: 1 },
    { id: "a1", role: "assistant", content: "The first answer.", createdAt: 2 },
  ];
  await saveConversationMessages(conversationId, agentId, messages);

  const { status, body } = await start({ conversationId, agentId, editOfMessageId: "u1" });
  expect(status, body.error).toBe(201);
  await settle(body.runId!);

  const after = await loadConversationMessages(conversationId);
  // The user's message is KEPT — same id, same content — and the old reply
  // is gone. A regenerate is not an edit.
  expect(after[0]).toMatchObject({ id: "u1" });
  expect(after.filter((m) => m.role === "assistant")).toHaveLength(1);
  expect(after.at(-1)?.content).not.toBe("The first answer.");
});

test("a body with no message and no reason to have none is still refused", async () => {
  // Relaxing the message requirement for the three cases that need no
  // message must not relax it for everything.
  const agentId = await agent();
  const { status, body } = await start({ conversationId: `c-http-empty-${seq}`, agentId });
  expect(status).toBe(400);
  expect(body.error).toMatch(/message/);
});

test("an edit to an EMPTY message is refused — omitting the message is how to regenerate", async () => {
  // The route used to refuse every blank message, and that refusal is what
  // stopped an edit from blanking the user's message. Moving the message rule
  // into startAssistantRun must keep it: `message: ""` is an edit to nothing,
  // not a regenerate.
  const agentId = await agent();
  const conversationId = `c-http-blank-edit-${seq}`;
  await saveConversationMessages(conversationId, agentId, [
    { id: "u1", role: "user", content: "hello", createdAt: 1 },
    { id: "a1", role: "assistant", content: "Hi.", createdAt: 2 },
  ]);
  const { status, body } = await start({ conversationId, agentId, editOfMessageId: "u1", message: "   " });
  expect(status).toBe(400);
  expect(body.error).toMatch(/empty|regenerate/i);
  expect((await loadConversationMessages(conversationId)).map((m) => m.content)).toEqual(["hello", "Hi."]);
});

// ── edit-resubmit (moved here from agent-loop.test.ts: the cut is made
//    before the run, by startAssistantRun through truncateAt) ───────────────

test("an edit cuts from the edited message and answers the new text", async () => {
  const agentId = await agent();
  const conversationId = `c-http-edit-${seq}`;
  await saveConversationMessages(conversationId, agentId, [
    { id: "u1", role: "user", content: "first question", createdAt: 1 },
    { id: "a1", role: "assistant", content: "first answer", createdAt: 2 },
    { id: "u2", role: "user", content: "flawed question", createdAt: 3 },
    { id: "a2", role: "assistant", content: "answer to flawed question", createdAt: 4 },
  ]);
  const fixed = script("answer to fixed question");
  const { status, body } = await start({ conversationId, agentId, editOfMessageId: "u2", message: fixed });
  expect(status, body.error).toBe(201);
  await settle(body.runId!);
  expect((await loadConversationMessages(conversationId)).map((m) => m.content)).toEqual([
    "first question",
    "first answer",
    fixed,
    "answer to fixed question",
  ]);
});

test("an edit of a message that was never answered", async () => {
  const agentId = await agent();
  const conversationId = `c-http-edit-unanswered-${seq}`;
  await saveConversationMessages(conversationId, agentId, [{ id: "u1", role: "user", content: "unanswered", createdAt: 1 }]);
  const edited = script("now it answers");
  const { status, body } = await start({ conversationId, agentId, editOfMessageId: "u1", message: edited });
  expect(status, body.error).toBe(201);
  await settle(body.runId!);
  expect((await loadConversationMessages(conversationId)).map((m) => m.content)).toEqual([edited, "now it answers"]);
});

test("an edit of a message that is not the LAST user message is a 409, and cuts nothing", async () => {
  const agentId = await agent();
  const conversationId = `c-http-edit-not-last-${seq}`;
  const before: ChatMessage[] = [
    { id: "u1", role: "user", content: "first question", createdAt: 1 },
    { id: "a1", role: "assistant", content: "first answer", createdAt: 2 },
    { id: "u2", role: "user", content: "second question", createdAt: 3 },
  ];
  await saveConversationMessages(conversationId, agentId, before);
  const { status, body } = await start({ conversationId, agentId, editOfMessageId: "u1", message: "nope" });
  expect(status).toBe(409);
  expect(body.error).toMatch(/not the last user message/);
  expect((await loadConversationMessages(conversationId)).map((m) => m.id)).toEqual(["u1", "a1", "u2"]);
});

// ── keepPartialOnStop (FR-024) ─────────────────────────────────────────────

test("keepPartialOnStop, over HTTP — a stopped reply keeps what it wrote", async () => {
  const agentId = await agent();
  const conversationId = `c-http-keep-${seq}`;
  const slow = script("The door opens and behind it is a long stair", { deltas: 8, delayMs: 40 });

  const { status, body } = await start({ conversationId, agentId, message: slow, keepPartialOnStop: true });
  expect(status, body.error).toBe(201);
  const run = runManager().get(body.runId!)!;
  await expect.poll(() => run.events.some((e) => e.type === "text_delta"), { timeout: 5000 }).toBe(true);
  runManager().cancel(run.id);
  await run.done;

  const after = await loadConversationMessages(conversationId);
  const replies = after.filter((m) => m.role === "assistant");
  expect(replies, "the partial reply was discarded — keepPartialOnStop did not reach the run").toHaveLength(1);
  expect(replies[0].content?.length).toBeGreaterThan(0);
});

test("a NON-boolean keepPartialOnStop is refused by name", async () => {
  // `"true"` from a careless client must not be read as either answer.
  const agentId = await agent();
  const { status, body } = await start({ conversationId: `c-http-keep-bad-${seq}`, agentId, message: "x", keepPartialOnStop: "true" });
  expect(status).toBe(400);
  expect(body.error).toMatch(/keepPartialOnStop/);
});
