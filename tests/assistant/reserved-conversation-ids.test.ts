// Only the OWNER may run in an app-owned conversation (059 FR-008; 057 FR-008a,
// Q-9; 057 design §3.3 "The owner is only as trustworthy as the conversation
// id", M2, row 43).
//
//   npm run test:unit -- tests/assistant/reserved-conversation-ids.test.ts
//
// ownerOf reads the conversation id, and the caller chooses the id: the runs
// route and /api/subagents/delegate both take it from the request body. Without
// a check, any caller could name `app.<anyItem>.<uuid>` — that item's
// self-scoped hook sets would then run on a stranger's message, and BOS's own
// sets would be skipped.
//
// 057 could only answer this with a BLANKET refusal: with no store behind the
// owner, nothing could tell the owner from an impostor, so `app.<item>.<uuid>`
// was refused for everyone — the owning item included. 059 verifies ownership
// instead, so the item is admitted to its own conversation and nobody else is.
// The caller's identity comes from the parent-frame broker's header, never from
// the request body, so naming an owner is not the same as being one.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { randomUUID } from "crypto";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, resetItemPlugins } from "../apps/_item-fixture";
import { POST as startRun } from "../../src/app/api/assistant/runs/route";
import { POST as delegate } from "../../src/app/api/subagents/delegate/route";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { runManager } from "../../src/lib/assistant/run-manager";

const g = globalThis as unknown as { __reservedIdCalls?: string[] };

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
test.beforeEach(() => {
  env = useTestDataDir("reserved-conversation-ids");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
  g.__reservedIdCalls = [];
});
test.afterEach(async () => {
  await resetItemPlugins();
  delete g.__reservedIdCalls;
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

const DONE = '@@e2e {"turns":[{"text":"done"}]}';
const json = (body: unknown) => ({ method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

/** An item whose self-scoped set records every run it is part of. */
async function itemWithSelfSet(): Promise<string> {
  const id = "victim-item";
  await installOwnItem({
    id,
    plugin: `  return { activate: async () => { sdk.registerHooks({ id: "turn", scope: { owners: ["self"], runKinds: ["chat", "named-delegation"] }, hooks: {
      injectContext: async (view, ctx) => { (globalThis.__reservedIdCalls ??= []).push(ctx.conversationId); return undefined; },
    } }); } };`,
  });
  return id;
}

test("the runs route refuses an app-owned id from a caller that is not its owner", async () => {
  const item = await itemWithSelfSet();
  const agent = await createSubAgent({ name: "Reserved Probe", description: "fixture", systemPrompt: "x", tools: [] });
  const conversationId = `app.${item}.${randomUUID()}`;

  const res = await startRun(new NextRequest("http://bos.test/api/assistant/runs", json({ conversationId, agentId: agent.id, message: DONE })));

  expect(res.status).toBe(403);
  expect(((await res.json()) as { error: string }).error).toMatch(/belongs to item/);
  expect(runManager().activeInThisProcess(conversationId)).toBeUndefined();
  expect(g.__reservedIdCalls).toEqual([]);
});

test("another ITEM cannot run in it either — naming an owner is not being one", async () => {
  const item = await itemWithSelfSet();
  const agent = await createSubAgent({ name: "Impostor", description: "fixture", systemPrompt: "x", tools: [] });
  const conversationId = `app.${item}.${randomUUID()}`;

  const req = new NextRequest("http://bos.test/api/assistant/runs", json({ conversationId, agentId: agent.id, message: DONE }));
  req.headers.set("x-bos-app", "some-other-item");
  const res = await startRun(req);

  expect(res.status).toBe(403);
  expect(g.__reservedIdCalls).toEqual([]);
});

test("the OWNER may run in its own conversation — the holding position is gone", async () => {
  const item = await itemWithSelfSet();
  const agent = await createSubAgent({ name: "Owner Run", description: "fixture", systemPrompt: "x", tools: [] });
  const conversationId = `app.${item}.${randomUUID()}`;

  const req = new NextRequest("http://bos.test/api/assistant/runs", json({ conversationId, agentId: agent.id, message: DONE }));
  req.headers.set("x-bos-app", item);
  const res = await startRun(req);

  expect(res.status, "057 answered 403 here; 059 admits the owner").toBe(201);
  const { runId } = (await res.json()) as { runId: string };
  await runManager().get(runId)?.done;
  expect(g.__reservedIdCalls, "and its own self-scoped hooks ran").toContain(conversationId);
});

test("the delegate route refuses a non-owner too — JSON 403, before any stream opens", async () => {
  const item = await itemWithSelfSet();
  const agent = await createSubAgent({ name: "Reserved Delegate", description: "fixture", systemPrompt: "x", tools: [] });

  const res = await delegate(
    new NextRequest("http://bos.test/api/subagents/delegate", json({ agent: agent.id, task: DONE, conversationId: `app.${item}.${randomUUID()}` })),
  );

  expect(res.status).toBe(403);
  expect(res.headers.get("content-type")).toContain("application/json");
  expect(((await res.json()) as { error: string }).error).toMatch(/belongs to item/);
  expect(g.__reservedIdCalls).toEqual([]);
});

test("a BOS conversation id is unaffected", async () => {
  const agent = await createSubAgent({ name: "Reserved Ok", description: "fixture", systemPrompt: "x", tools: [] });
  const res = await startRun(new NextRequest("http://bos.test/api/assistant/runs", json({ conversationId: "c-ordinary", agentId: agent.id, message: DONE })));
  expect(res.status).toBe(201);
  const { runId } = (await res.json()) as { runId: string };
  await runManager().get(runId)?.done;
});
