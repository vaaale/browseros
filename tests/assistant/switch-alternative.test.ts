// Switching between the kept versions of a reply, and deleting one (spec 064
// US2, FR-006 – FR-010, FR-013, SC-003; design §3.2, §3.3, §4, §5).
//
//   npm run test:unit -- tests/assistant/switch-alternative.test.ts
//
// Through the routes the Assistant calls — `POST/GET/DELETE …/alternatives`
// and `GET …/messages` — against the real store, and with the loopback model
// stub behind the real agent loop, so "the next model turn sees R1" is
// asserted on the request the stub RECEIVED, not on a helper's return value.
//
// The contract a switch has to keep is the one the whole design rests on: the
// transcript is the conversation with the ACTIVE version of every turn, so a
// switch is a rewrite of the transcript's last reply — atomic, refused while a
// run could overwrite it, and told to every observer after the write.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, jsonErrorUnderSse, type ModelStub, type StubReply } from "../agent/_model-stub";
import { fixtureAgent } from "./_chat-run";
import { POST as startRun } from "../../src/app/api/assistant/runs/route";
import { GET as getMessages } from "../../src/app/api/assistant/conversations/[conversationId]/messages/route";
import { GET as getAlternative, POST as postSwitch, DELETE as deleteVersion } from "../../src/app/api/assistant/conversations/[conversationId]/alternatives/route";
import {
  loadConversationMessages,
  onConversationChanged,
  readConversationFile,
  type ConversationChange,
} from "../../src/lib/assistant/conversation-store";
import { runManager } from "../../src/lib/assistant/run-manager";
import { acquireRunLease, releaseRunLease, withConversationLock } from "../../src/lib/locks/conversation-lock";
import { viewOf, type AlternativesIndex } from "../../src/lib/assistant/alternatives";
import type { ChatMessage } from "../../src/lib/assistant/messages";

const ROOT = join(__dirname, "../..");

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub | undefined;
let heard: ConversationChange[] = [];
let stopListening: () => void = () => {};
let seq = 0;

test.beforeEach(() => {
  env = useTestDataDir("switch-alternative");
  heard = [];
  stopListening = onConversationChanged((c) => void heard.push(c));
});
test.afterEach(async () => {
  stopListening();
  await stub?.close();
  stub = undefined;
  await env.cleanup();
});

async function withStub(script: (index: number) => StubReply): Promise<ModelStub> {
  stub = await startModelStub((_req, i) => script(i));
  writeProvider(env.dir, { provider: "anthropic", baseUrl: stub.anthropicBase, maxTokens: 4096 });
  return stub;
}

const json = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const params = (conversationId: string) => ({ params: Promise.resolve({ conversationId }) });
const url = (conversationId: string, rest = "alternatives") => `http://localhost/api/assistant/conversations/${conversationId}/${rest}`;

async function run(body: Record<string, unknown>): Promise<void> {
  const res = await startRun(new NextRequest("http://localhost/api/assistant/runs", json(body)));
  const out = (await res.json()) as { runId?: string; error?: string };
  expect(res.status, out.error).toBe(201);
  await runManager().get(out.runId!)!.done;
}

async function switchTo(conversationId: string, turnId: string, alternativeId: string) {
  const res = await postSwitch(new NextRequest(url(conversationId), json({ turnId, alternativeId })), params(conversationId));
  return { status: res.status, body: (await res.json()) as { messages?: ChatMessage[]; alternatives?: AlternativesIndex; error?: string } };
}

async function remove(conversationId: string, turnId: string, alternativeId: string) {
  const res = await deleteVersion(new NextRequest(url(conversationId), { ...json({ turnId, alternativeId }), method: "DELETE" }), params(conversationId));
  return { status: res.status, body: (await res.json()) as { messages?: ChatMessage[]; alternatives?: AlternativesIndex; error?: string } };
}

async function viewerRead(conversationId: string) {
  const res = await getMessages(new NextRequest(url(conversationId, "messages")), params(conversationId));
  return (await res.json()) as { messages: ChatMessage[]; alternatives?: AlternativesIndex };
}

const texts = (messages: ChatMessage[]) => messages.filter((m) => m.role === "assistant").map((m) => m.content);

/** A conversation whose one turn has `n` versions: answered, then
 *  regenerated n-1 times. Replies read "version k". Returns the turn and its
 *  version ids, oldest first. */
async function turnWithVersions(n: number, opts: { replies?: (i: number) => StubReply } = {}) {
  await withStub(opts.replies ?? ((i) => ({ text: [`version ${i + 1}`] })));
  const agentId = await fixtureAgent();
  const conversationId = `c-switch-${process.pid}-${++seq}`;
  await run({ conversationId, agentId, message: "write a poem" });
  const turnId = (await loadConversationMessages(conversationId))[0].id;
  for (let i = 1; i < n; i++) await run({ conversationId, agentId, editOfMessageId: turnId });
  const { alternatives } = await viewerRead(conversationId);
  return { conversationId, agentId, turnId, ids: alternatives?.turns[turnId]?.order ?? [] };
}

// ── switching (US2) ────────────────────────────────────────────────────────

test("switching to R1 makes R1 the transcript's reply, and the next model turn sees R1, not R2 (AS-2.1)", async () => {
  const { conversationId, agentId, turnId, ids } = await turnWithVersions(2);
  expect(ids, "the fixture has two versions").toHaveLength(2);

  const { status, body } = await switchTo(conversationId, turnId, ids[0]);
  expect(status, body.error).toBe(200);

  const file = await readConversationFile(conversationId);
  expect(texts(file!.messages as ChatMessage[]), "the file ends in R1").toEqual(["version 1"]);
  const read = await viewerRead(conversationId);
  const view = viewOf(read.messages, read.alternatives!);
  expect(view[turnId].activeIndex, "1 of 2").toBe(0);
  expect(view[turnId].versions).toHaveLength(2);

  await run({ conversationId, agentId, message: "now shorter" });
  const sent = JSON.stringify(stub!.requests.at(-1)?.body.messages);
  expect(sent).toContain("version 1");
  expect(sent).not.toContain("version 2");
});

test("an inactive version's text is readable by its owner (FR-009)", async () => {
  const { conversationId, turnId, ids } = await turnWithVersions(2);
  const res = await getAlternative(new NextRequest(`${url(conversationId)}?turnId=${turnId}&alternativeId=${ids[0]}`), params(conversationId));
  expect(res.status).toBe(200);
  expect(texts(((await res.json()) as { messages: ChatMessage[] }).messages)).toEqual(["version 1"]);
});

test("another owner cannot reach them (059's owner check)", async () => {
  const { conversationId, turnId, ids } = await turnWithVersions(2);
  const res = await postSwitch(
    new NextRequest(url(conversationId), { ...json({ turnId, alternativeId: ids[0] }), headers: { "content-type": "application/json", "x-bos-app": "someone-else" } }),
    params(conversationId),
  );
  expect(res.status).toBe(403);
});

test("refused while a run is active HERE, naming the run (FR-006)", async () => {
  const { conversationId, agentId, turnId, ids } = await turnWithVersions(2);
  const live = runManager().create(conversationId, agentId);
  try {
    const { status, body } = await switchTo(conversationId, turnId, ids[0]);
    expect(status).toBe(409);
    expect(body.error).toContain(live.id);
  } finally {
    runManager().finish(live, "completed");
  }
  expect(texts((await loadConversationMessages(conversationId)))).toEqual(["version 2"]);
});

test("refused while ANOTHER process holds the run lease, naming it", async () => {
  const { conversationId, turnId, ids } = await turnWithVersions(2);
  const lease = await acquireRunLease(conversationId);
  expect(lease).toBeTruthy();
  try {
    const { status, body } = await switchTo(conversationId, turnId, ids[0]);
    expect(status).toBe(409);
    expect(body.error).toContain(`pid ${process.pid}`);
  } finally {
    await releaseRunLease(lease!);
  }
});

test("an older turn's versions are frozen: NotLastTurnError (C-1)", async () => {
  const { conversationId, agentId, turnId, ids } = await turnWithVersions(2);
  await run({ conversationId, agentId, message: "and another" });
  const { status, body } = await switchTo(conversationId, turnId, ids[0]);
  expect(status).toBe(409);
  expect(body.error).toMatch(/not the last turn/);
});

test("an unknown turn or version is a 404 naming it (FR-013)", async () => {
  const { conversationId, turnId } = await turnWithVersions(2);
  const noTurn = await switchTo(conversationId, "no-such-turn", "x");
  expect(noTurn.status).toBe(404);
  expect(noTurn.body.error).toContain("no-such-turn");
  const noVersion = await switchTo(conversationId, turnId, "no-such-version");
  expect(noVersion.status).toBe(404);
  expect(noVersion.body.error).toContain("no-such-version");
});

test("a held lock is a 503 naming its holder — not a bare 500 (063, FR-013)", async () => {
  test.setTimeout(20_000);
  const { conversationId, turnId, ids } = await turnWithVersions(2);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let holding!: () => void;
  const taken = new Promise<void>((r) => (holding = r));
  const holder = withConversationLock(conversationId, async () => {
    holding();
    await held;
  });
  await taken;
  try {
    const { status, body } = await switchTo(conversationId, turnId, ids[0]);
    expect(status).toBe(503);
    expect(body.error).toContain(`pid ${process.pid}`);
  } finally {
    release();
    await holder;
  }
});

test("a current error card is discarded, not kept (C-4)", async () => {
  const { conversationId, agentId, turnId } = await turnWithVersions(1, {
    replies: (i) => (i === 0 ? { text: ["version 1"] } : jsonErrorUnderSse("the provider fell over (stub)")),
  });
  await run({ conversationId, agentId, editOfMessageId: turnId });
  const ids = (await viewerRead(conversationId)).alternatives!.turns[turnId].order;
  const errorId = (await loadConversationMessages(conversationId)).at(-1)!;
  expect(errorId.error, "the fixture's regenerate failed").toBe(true);
  heard = [];

  const { status, body } = await switchTo(conversationId, turnId, ids[0]);
  expect(status, body.error).toBe(200);
  expect(texts(body.messages!)).toEqual(["version 1"]);
  expect(JSON.stringify((await readConversationFile(conversationId))?.alternatives ?? null)).not.toContain(errorId.id);
  const switched = heard.find((c) => c.kind === "switched");
  expect(switched).toMatchObject({ left: { alternativeId: null, messageIds: [errorId.id], kept: false } });
});

test("observers hear the switch once, with both ids, after the write — reading it back does not deadlock (FR-007, SC-003)", async () => {
  const { conversationId, turnId, ids } = await turnWithVersions(2);
  const r2 = await loadConversationMessages(conversationId);
  heard = [];
  let readBack: string[] = [];
  const off = onConversationChanged(async (c) => {
    if (c.kind === "switched") readBack = texts(await loadConversationMessages(c.conversationId)) as string[];
  });
  try {
    await switchTo(conversationId, turnId, ids[0]);
  } finally {
    off();
  }
  const switched = heard.filter((c) => c.kind === "switched");
  expect(switched).toEqual([
    {
      kind: "switched",
      conversationId,
      turnId,
      left: { alternativeId: ids[1], messageIds: r2.slice(1).map((m) => m.id), kept: true },
      came: { alternativeId: ids[0], messageIds: [ids[0]] },
    },
  ]);
  expect(readBack, "the observer ran after the write").toEqual(["version 1"]);
});

test("a switch starts no run and claims no speech (FR-008)", async () => {
  const { conversationId, turnId, ids } = await turnWithVersions(2);
  await switchTo(conversationId, turnId, ids[0]);
  expect(runManager().listActive().filter((r) => r.conversationId === conversationId)).toEqual([]);
  // Structural: the store's switch reaches neither the run starter nor speech.
  const store = readFileSync(join(ROOT, "src/lib/assistant/conversation-store.ts"), "utf8");
  expect(store).not.toMatch(/from "\.\/start-run"|speech-claims|trackRunSpeech/);
});

test("switching to the version already active changes nothing and tells no one", async () => {
  const { conversationId, turnId, ids } = await turnWithVersions(2);
  heard = [];
  const { status } = await switchTo(conversationId, turnId, ids[1]);
  expect(status).toBe(200);
  expect(heard).toEqual([]);
  expect(texts(await loadConversationMessages(conversationId))).toEqual(["version 2"]);
});

// ── deleting (FR-010) ──────────────────────────────────────────────────────

test("an inactive version of a FROZEN turn can be deleted; the transcript is unchanged", async () => {
  const { conversationId, agentId, turnId, ids } = await turnWithVersions(3);
  await run({ conversationId, agentId, message: "and another" });
  const before = (await loadConversationMessages(conversationId)).map((m) => m.id);
  heard = [];

  const { status, body } = await remove(conversationId, turnId, ids[0]);
  expect(status, body.error).toBe(200);
  expect((await loadConversationMessages(conversationId)).map((m) => m.id)).toEqual(before);
  expect(body.alternatives?.turns[turnId].order).toEqual([ids[1], ids[2]]);
  expect(heard).toEqual([{ kind: "deleted", conversationId, turnId, deleted: { alternativeId: ids[0], messageIds: [ids[0]] } }]);
});

test("deleting the ACTIVE version on the last turn shows the next one, else the previous", async () => {
  const { conversationId, turnId, ids } = await turnWithVersions(3);
  await switchTo(conversationId, turnId, ids[1]);
  heard = [];

  const next = await remove(conversationId, turnId, ids[1]);
  expect(next.status, next.body.error).toBe(200);
  expect(texts(next.body.messages!), "the next one came in").toEqual(["version 3"]);
  expect(heard).toEqual([
    { kind: "deleted", conversationId, turnId, deleted: { alternativeId: ids[1], messageIds: [ids[1]] }, came: { alternativeId: ids[2], messageIds: [ids[2]] } },
  ]);

  const previous = await remove(conversationId, turnId, ids[2]);
  expect(texts(previous.body.messages!), "no next one: the previous came in").toEqual(["version 1"]);
});

test("the active version of a frozen turn cannot be deleted — that would be a switch", async () => {
  const { conversationId, agentId, turnId, ids } = await turnWithVersions(2);
  await run({ conversationId, agentId, message: "and another" });
  const { status, body } = await remove(conversationId, turnId, ids[1]);
  expect(status).toBe(409);
  expect(body.error).toMatch(/not the last turn/);
});

test("a turn's last version is never deleted (FR-010)", async () => {
  const { conversationId, turnId, ids } = await turnWithVersions(2);
  expect((await remove(conversationId, turnId, ids[0])).status).toBe(200);
  const last = await remove(conversationId, turnId, ids[1]);
  expect(last.status, "the transcript's reply is the turn's only version").toBe(409);
  expect(last.body.error).toMatch(/one version left/);

  // With an error card as the current reply, the one kept version is the last.
  const failed = await turnWithVersions(1, { replies: (i) => (i === 0 ? { text: ["version 1"] } : jsonErrorUnderSse("boom (stub)")) });
  await run({ conversationId: failed.conversationId, agentId: failed.agentId, editOfMessageId: failed.turnId });
  const kept = (await viewerRead(failed.conversationId)).alternatives!.turns[failed.turnId].order;
  expect(kept, "the fixture's one kept version").toHaveLength(1);
  const refused = await remove(failed.conversationId, failed.turnId, kept[0]);
  expect(refused.status).toBe(409);
  expect(refused.body.error).toMatch(/one version left/);
});

test("deleting is refused while a run is active, naming it", async () => {
  const { conversationId, agentId, turnId, ids } = await turnWithVersions(2);
  const live = runManager().create(conversationId, agentId);
  try {
    const { status, body } = await remove(conversationId, turnId, ids[0]);
    expect(status).toBe(409);
    expect(body.error).toContain(live.id);
  } finally {
    runManager().finish(live, "completed");
  }
});
