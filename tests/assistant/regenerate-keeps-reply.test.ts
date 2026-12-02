// Regenerating a reply KEEPS the one it replaces (spec 064 US1, FR-001,
// FR-002, SC-001; design §3.1).
//
//   npm run test:unit -- tests/assistant/regenerate-keeps-reply.test.ts
//
// REPRODUCTION. Regenerate is a content-less edit-resubmit, and start-run cut
// the old reply away through the one cut:
//
//   startingText = messages[idx].content ?? "";
//   cutFrom = messages[idx + 1]?.id;
//   …
//   if (cutFrom) await truncateAt(opts.conversationId, cutFrom, { ifRunning: "refuse" });
//
// and nothing kept it. Every surface goes through it — the Assistant's
// Regenerate, an app's `assistant:start-run` — so every regenerate destroyed
// the reply the user might have wanted back.
//
// Driven the way the product drives it: `POST /api/assistant/runs`, the real
// agent loop, the real model call to the loopback model stub — so "the model
// sees the active reply only" is asserted on the request the stub RECEIVED.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, jsonErrorUnderSse, type ModelStub, type StubReply } from "../agent/_model-stub";
import { fixtureAgent } from "./_chat-run";
import { POST } from "../../src/app/api/assistant/runs/route";
import { loadConversationAlternatives, readConversationFile } from "../../src/lib/assistant/conversation-store";
import { runManager } from "../../src/lib/assistant/run-manager";
import type { ChatMessage } from "../../src/lib/assistant/messages";
import type { RunEvent } from "../../src/lib/assistant/run-events";
import type { StoredAlternatives } from "../../src/lib/assistant/alternatives";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub | undefined;
let seq = 0;

test.beforeEach(() => {
  env = useTestDataDir("regenerate-keeps-reply");
});
test.afterEach(async () => {
  await stub?.close();
  stub = undefined;
  await env.cleanup();
});

async function withStub(script: StubReply[] | ((index: number) => StubReply)): Promise<ModelStub> {
  stub = await startModelStub(typeof script === "function" ? (_req, i) => script(i) : script);
  writeProvider(env.dir, { provider: "anthropic", baseUrl: stub.anthropicBase, maxTokens: 4096 });
  return stub;
}

/** POST /api/assistant/runs as the Assistant does, and wait for the run. */
async function start(body: Record<string, unknown>, opts: { stopAtFirstDelta?: boolean } = {}): Promise<RunEvent[]> {
  const res = await POST(
    new NextRequest("http://localhost/api/assistant/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  const json = (await res.json()) as { runId?: string; error?: string };
  expect(res.status, json.error).toBe(201);
  const run = runManager().get(json.runId!)!;
  if (opts.stopAtFirstDelta) {
    let stopped = false;
    const off = runManager().subscribe(run, 0, (e) => {
      if (e.type !== "text_delta" || stopped) return;
      stopped = true;
      runManager().cancel(run.id);
    });
    await run.done;
    off();
    expect(stopped, "the run streamed text before it was stopped").toBe(true);
  } else {
    await run.done;
  }
  return run.events;
}

/** The stored transcript and kept versions, and the version ORDER a viewer
 *  reads. The order is the reconciled one: the file's own `order` is brought
 *  up to date by the next alternatives write, and a new reply joins it on read
 *  (design §2, rule 2) — a run's per-step saves never rewrite it. */
async function file(conversationId: string): Promise<{ messages: ChatMessage[]; alternatives?: StoredAlternatives; order: (turnId: string) => string[] | undefined }> {
  const f = await readConversationFile(conversationId);
  const index = await loadConversationAlternatives(conversationId);
  return {
    messages: (f?.messages ?? []) as ChatMessage[],
    alternatives: f?.alternatives as StoredAlternatives | undefined,
    order: (turnId) => index.turns[turnId]?.order,
  };
}

const firstUser = (messages: ChatMessage[]) => messages.find((m) => m.role === "user")!;
const texts = (messages: ChatMessage[]) => messages.filter((m) => m.role === "assistant").map((m) => m.content);
const sentText = (s: ModelStub, i: number) => JSON.stringify(s.requests[i]?.body.messages ?? []);

test("the whole reply — tool call, tool result and final answer — is kept as one version (FR-002)", async () => {
  const s = await withStub((i) =>
    i === 0 ? { toolCalls: [{ name: "file_read", arguments: "{}" }] } : i === 1 ? { text: ["R1 final"] } : { text: ["R2 answer"] },
  );
  const agentId = await fixtureAgent();
  const conversationId = `c-keep-whole-${++seq}`;
  await start({ conversationId, agentId, message: "write a poem" });
  const before = await file(conversationId);
  const r1 = before.messages.slice(1);
  expect(r1.map((m) => m.role), "R1 is three messages").toEqual(["assistant", "tool", "assistant"]);
  const u1 = firstUser(before.messages);

  await start({ conversationId, agentId, editOfMessageId: u1.id });

  const after = await file(conversationId);
  expect(texts(after.messages)).toEqual(["R2 answer"]);
  expect(after.messages.map((m) => m.id), "none of R1 is in the transcript").not.toContain(r1[0].id);
  const turn = after.alternatives?.turns[u1.id];
  expect(turn, "R1 was not kept").toBeTruthy();
  expect(after.order(u1.id)).toEqual([r1[0].id, after.messages[1].id]);
  expect(turn!.inactive[r1[0].id].map((m) => m.id), "every message of R1, together").toEqual(r1.map((m) => m.id));
  expect(sentText(s, 2), "the regenerate's own request carried none of R1").not.toContain("R1 final");
});

test("three regenerates keep four versions, and the model only ever sees the active one (SC-001)", async () => {
  const s = await withStub((i) => ({ text: [`version ${i + 1} of the poem`] }));
  const agentId = await fixtureAgent();
  const conversationId = `c-keep-four-${++seq}`;
  await start({ conversationId, agentId, message: "write a poem" });
  const u1 = firstUser((await file(conversationId)).messages);

  for (let i = 0; i < 3; i++) await start({ conversationId, agentId, editOfMessageId: u1.id });

  const after = await file(conversationId);
  expect(texts(after.messages)).toEqual(["version 4 of the poem"]);
  expect(after.order(u1.id)).toHaveLength(4);
  expect(Object.keys(after.alternatives!.turns[u1.id].inactive)).toHaveLength(3);
  for (let i = 1; i <= 3; i++) {
    expect(sentText(s, i), `regenerate ${i} was shown an earlier version`).not.toMatch(/version \d of the poem/);
  }

  // The next turn: the model sees the active version, and no other.
  await start({ conversationId, agentId, message: "now shorter" });
  const next = sentText(s, 4);
  expect(next).toContain("version 4 of the poem");
  for (let i = 1; i <= 3; i++) expect(next, `the model was sent inactive version ${i}`).not.toContain(`version ${i} of the poem`);
});

test("a regenerate answered by an error keeps R1, and the error is not a version (C-4, AS-1.3)", async () => {
  await withStub([{ text: ["R1 answer"] }, jsonErrorUnderSse("the provider fell over (stub)")]);
  const agentId = await fixtureAgent();
  const conversationId = `c-keep-error-${++seq}`;
  await start({ conversationId, agentId, message: "write a poem" });
  const before = await file(conversationId);
  const u1 = firstUser(before.messages);
  const r1 = before.messages[1];

  await start({ conversationId, agentId, editOfMessageId: u1.id });

  const after = await file(conversationId);
  expect(after.messages.at(-1)?.error, "the error card is the turn's current reply").toBe(true);
  expect(after.order(u1.id)).toEqual([r1.id]);
  expect(Object.keys(after.alternatives!.turns[u1.id].inactive)).toEqual([r1.id]);
});

test("a regenerate over an error reply keeps nothing of it", async () => {
  await withStub([{ text: ["R1 answer"] }, jsonErrorUnderSse("the provider fell over (stub)"), { text: ["R3 answer"] }]);
  const agentId = await fixtureAgent();
  const conversationId = `c-keep-over-error-${++seq}`;
  await start({ conversationId, agentId, message: "write a poem" });
  const u1 = firstUser((await file(conversationId)).messages);
  await start({ conversationId, agentId, editOfMessageId: u1.id });
  const errorId = (await file(conversationId)).messages.at(-1)!.id;

  await start({ conversationId, agentId, editOfMessageId: u1.id });

  const after = await file(conversationId);
  expect(texts(after.messages)).toEqual(["R3 answer"]);
  expect(after.order(u1.id)).toHaveLength(2);
  expect(JSON.stringify(after.alternatives), "the error card was kept").not.toContain(errorId);
});

test("a regenerate stopped WITH keepPartialOnStop counts its partial as a version", async () => {
  await withStub([{ text: ["R1 answer"] }, { text: ["The rain ", "falls ", "and ", "falls ", "again."], deltaDelayMs: 60 }]);
  const agentId = await fixtureAgent();
  const conversationId = `c-keep-partial-${++seq}`;
  await start({ conversationId, agentId, message: "write a poem" });
  const before = await file(conversationId);
  const u1 = firstUser(before.messages);

  await start({ conversationId, agentId, editOfMessageId: u1.id, keepPartialOnStop: true }, { stopAtFirstDelta: true });

  const after = await file(conversationId);
  expect(after.messages).toHaveLength(2);
  expect(after.order(u1.id)).toEqual([before.messages[1].id, after.messages[1].id]);
});

test("a regenerate stopped WITHOUT it counts nothing, and R1 is still kept", async () => {
  await withStub([{ text: ["R1 answer"] }, { text: ["The rain ", "falls ", "and ", "falls ", "again."], deltaDelayMs: 60 }]);
  const agentId = await fixtureAgent();
  const conversationId = `c-keep-stopped-${++seq}`;
  await start({ conversationId, agentId, message: "write a poem" });
  const before = await file(conversationId);
  const u1 = firstUser(before.messages);

  await start({ conversationId, agentId, editOfMessageId: u1.id }, { stopAtFirstDelta: true });

  const after = await file(conversationId);
  expect(after.messages.map((m) => m.id)).toEqual([u1.id]);
  expect(after.order(u1.id)).toEqual([before.messages[1].id]);
});

test("run_started carries the conversation's alternatives as they are after the cut", async () => {
  await withStub([{ text: ["R1 answer"] }, { text: ["R2 answer"] }]);
  const agentId = await fixtureAgent();
  const conversationId = `c-keep-event-${++seq}`;
  await start({ conversationId, agentId, message: "write a poem" });
  const before = await file(conversationId);
  const u1 = firstUser(before.messages);

  const events = await start({ conversationId, agentId, editOfMessageId: u1.id });

  const started = events.find((e): e is Extract<RunEvent, { type: "run_started" }> => e.type === "run_started");
  // Where the transcript was cut: the old reply. Not the user message — a
  // regenerate keeps it, and a page that cut from it dropped the user's own
  // message until the loop re-sent it, so the turn blinked out of the chat.
  expect(started?.truncatedFromMessageId).toBe(before.messages[1].id);
  expect(started?.alternatives).toEqual({
    turns: { [u1.id]: { order: [before.messages[1].id], inactive: { [before.messages[1].id]: [before.messages[1].id] } } },
  });
});

test("a regenerate over versions a NEWER BOS wrote is refused by name, and leaves them byte-for-byte (design §2)", async () => {
  await withStub([{ text: ["R1 answer"] }, { text: ["R2 answer"] }]);
  const agentId = await fixtureAgent();
  const conversationId = `c-keep-future-${++seq}`;
  await start({ conversationId, agentId, message: "write a poem" });
  // The one way a file gets an unknown version: a newer BOS wrote it. Written
  // here as that BOS would leave it — beside the transcript, nothing else.
  const { conversationLocation } = await import("../../src/lib/assistant/conversation-location");
  const { readConversationRaw, writeConversationRaw } = await import("../../src/lib/assistant/conversation-storage");
  const loc = await conversationLocation(conversationId);
  const raw = JSON.parse((await readConversationRaw(loc))!);
  const future = { v: 2, branches: { anything: ["the newer shape"] } };
  await writeConversationRaw(loc, JSON.stringify({ ...raw, alternatives: future }, null, 2));
  const u1 = firstUser((await file(conversationId)).messages);

  const res = await POST(
    new NextRequest("http://localhost/api/assistant/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId, agentId, editOfMessageId: u1.id }),
    }),
  );
  expect(res.status).toBe(409);
  expect(((await res.json()) as { error: string }).error).toMatch(/format this BrowserOS does not know/);
  const after = await file(conversationId);
  expect(after.alternatives as unknown).toEqual(future);
  expect(texts(after.messages), "nothing was cut").toEqual(["R1 answer"]);
});
