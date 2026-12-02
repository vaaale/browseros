// A cut takes the kept versions of every turn it removes, and says so
// (spec 064 FR-011, edge cases, C-2; design §3.1).
//
//   npm run test:unit -- tests/assistant/alternatives-cuts.test.ts
//
// Three things cut a turn away: an edit-and-resubmit (it cuts the user message
// itself, start-run.ts), Delete last turn (`DELETE …/messages` →
// deleteLastTurn), and an item's own `truncate`. Each goes through the one cut,
// `truncateAt`. The versions of a removed turn have nothing left to be versions
// OF, so they go — and an item that keeps state per reply must be told which
// of the replies it was keeping went with them (`alternativesRemoved`), or it
// can never collect what it kept.
//
// The other direction matters as much: Delete last turn makes the PREVIOUS
// turn the last again, and its frozen versions become switchable (C-2) — so
// `DELETE …/messages` must answer with the index, or the page that deleted the
// turn cannot draw `‹ n / m ›` without a second read.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fs } from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { installConversationOwner } from "../apps/_item-fixture";
import { POST } from "../../src/app/api/assistant/runs/route";
import { DELETE } from "../../src/app/api/assistant/conversations/[conversationId]/messages/route";
import {
  loadConversationAlternatives,
  loadConversationMessages,
  onConversationChanged,
  readConversationFile,
  truncateAt,
  type ConversationChange,
} from "../../src/lib/assistant/conversation-store";
import { makeItemConversations } from "../../src/lib/bos-plugins/item-conversations";
import { runManager } from "../../src/lib/assistant/run-manager";
import { viewOf, type AlternativesIndex } from "../../src/lib/assistant/alternatives";
import type { ChatMessage } from "../../src/lib/assistant/messages";

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
let heard: ConversationChange[] = [];
let stopListening: () => void = () => {};
let seq = 0;

test.beforeEach(() => {
  env = useTestDataDir("alternatives-cuts");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
  heard = [];
  stopListening = onConversationChanged((c) => void heard.push(c));
});
test.afterEach(async () => {
  stopListening();
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

async function agent(): Promise<string> {
  const id = `cuts-agent-${++seq}`;
  const dir = path.join(env.dir, "agents", id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "AGENT.md"), `---\nname: ${id}\ndescription: fixture\ntools: [file_read]\n---\nFixture.\n`);
  await fs.writeFile(path.join(dir, ".capabilities-migrated"), "1");
  return id;
}

const script = (turns: unknown[]) => `@@e2e ${JSON.stringify({ turns })}`;

/** POST /api/assistant/runs — as BOS's Assistant, or as an item's app (the
 *  broker's x-bos-app) for an item's conversation. */
async function run(body: Record<string, unknown>): Promise<void> {
  const app = String(body.conversationId).startsWith("app.") ? String(body.conversationId).split(".")[1] : undefined;
  const res = await POST(
    new NextRequest("http://localhost/api/assistant/runs", {
      method: "POST",
      headers: { "content-type": "application/json", ...(app ? { "x-bos-app": app } : {}) },
      body: JSON.stringify(body),
    }),
  );
  const json = (await res.json()) as { runId?: string; error?: string };
  expect(res.status, json.error).toBe(201);
  await runManager().get(json.runId!)!.done;
}

/** A turn answered, then regenerated once: two versions of its reply. */
async function turnWithTwoVersions(conversationId: string, agentId: string, text: string, turns: unknown[] = [{ text }]) {
  await run({ conversationId, agentId, message: script(turns) });
  const user = (await loadConversationMessages(conversationId)).filter((m) => m.role === "user").at(-1)!;
  await run({ conversationId, agentId, editOfMessageId: user.id });
  const index = await loadConversationAlternatives(conversationId);
  expect(index.turns[user.id]?.order, "the fixture turn has two versions").toHaveLength(2);
  const kept = Object.keys(index.turns[user.id].inactive)[0];
  return { user, kept, keptIds: index.turns[user.id].inactive[kept] };
}

const truncations = () => heard.filter((c): c is Extract<ConversationChange, { kind: "truncated" }> => c.kind === "truncated");
const storedTurns = async (conversationId: string) =>
  Object.keys(((await readConversationFile(conversationId))?.alternatives as { turns?: object } | undefined)?.turns ?? {});

test("an edit-and-resubmit takes the turn's versions with it, and reports them", async () => {
  const agentId = await agent();
  const conversationId = `c-cuts-edit-${++seq}`;
  const { user, kept, keptIds } = await turnWithTwoVersions(conversationId, agentId, "first answer");
  heard = [];

  await run({ conversationId, agentId, editOfMessageId: user.id, message: script([{ text: "an edited answer" }]) });

  expect(await storedTurns(conversationId), "the edited turn's versions outlived it").toEqual([]);
  const cut = truncations().find((c) => c.fromMessageId === user.id);
  expect(cut?.alternativesRemoved).toEqual([{ turnId: user.id, alternativeId: kept, messageIds: keptIds }]);
});

test("Delete last turn takes the turn's versions with it, reports them, and brings the earlier turn's back (C-2)", async () => {
  const agentId = await agent();
  const conversationId = `c-cuts-delete-${++seq}`;
  const first = await turnWithTwoVersions(conversationId, agentId, "the rain poem");
  const second = await turnWithTwoVersions(conversationId, agentId, "the snow poem");
  heard = [];

  const res = await DELETE(new NextRequest(`http://localhost/api/assistant/conversations/${conversationId}/messages`, { method: "DELETE" }), {
    params: Promise.resolve({ conversationId }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { messages: ChatMessage[]; alternatives?: AlternativesIndex };

  expect(await storedTurns(conversationId)).toEqual([first.user.id]);
  expect(truncations()[0]?.alternativesRemoved).toEqual([{ turnId: second.user.id, alternativeId: second.kept, messageIds: second.keptIds }]);
  expect(body.alternatives, "DELETE …/messages answers the index").toBeTruthy();
  const view = viewOf(body.messages, body.alternatives!);
  expect(view[first.user.id]?.switchable, "the rain poem is the last reply again — its versions switch").toBe(true);
  expect(view[first.user.id]?.versions).toHaveLength(2);
});

test("an item's truncate before a turn takes its versions, and reports them", async () => {
  const agentId = await agent();
  await installConversationOwner("cuts-item");
  const conversationId = await makeItemConversations("cuts-item").create({ agentId });
  await turnWithTwoVersions(conversationId, agentId, "the first scene");
  const second = await turnWithTwoVersions(conversationId, agentId, "the second scene");
  heard = [];

  await makeItemConversations("cuts-item").truncate(conversationId, second.user.id);

  expect(await storedTurns(conversationId)).toHaveLength(1);
  expect(truncations()[0]?.alternativesRemoved).toEqual([{ turnId: second.user.id, alternativeId: second.kept, messageIds: second.keptIds }]);
});

test("a cut INSIDE a reply keeps the turn's inactive versions — the turn still exists", async () => {
  const agentId = await agent();
  const conversationId = `c-cuts-inside-${++seq}`;
  const { user, kept } = await turnWithTwoVersions(conversationId, agentId, "", [
    { text: "looking", tools: [{ name: "file_read", args: { path: "/x" } }] },
    { text: "found it" },
  ]);
  const reply = (await loadConversationMessages(conversationId)).slice(1);
  expect(reply.map((m) => m.role)).toEqual(["assistant", "tool", "assistant"]);
  heard = [];

  await truncateAt(conversationId, reply[2].id, { ifRunning: "refuse" });

  expect(Object.keys((await loadConversationAlternatives(conversationId)).turns[user.id]?.inactive ?? {})).toEqual([kept]);
  expect(truncations()[0]?.alternativesRemoved).toEqual([]);
});
