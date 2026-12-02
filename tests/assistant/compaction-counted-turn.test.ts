// Count, correct, verify — a chat turn measured by the provider's own count
// (022 Amendment A, US-6, FR-021 – FR-028).
//
// The estimate is chars/4. A JSON-dense transcript costs ~2.2 chars per token
// on the production model (measured 2026-11-15), so compaction, deciding from
// the estimate, let a request reach the provider ~45 % larger than it judged.
// Here the stub counts at that density; compaction must decide from the count.
//
//   npm run test:unit -- tests/assistant/compaction-counted-turn.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, countAtDensity, type ModelStub, type CountStubReply, type StubRequest } from "../agent/_model-stub";
import { runChatTurn, fixtureAgent } from "./_chat-run";
import { saveConversationMessages } from "../../src/lib/assistant/conversation-store";
import { _resetCompactionConfigCache } from "../../src/lib/agent/compaction/config";
import { _resetCountingStateForTests } from "../../src/lib/agent/compaction/measure";
import type { ChatMessage } from "../../src/lib/assistant/messages";
import { NextRequest } from "next/server";
import { GET } from "../../src/app/api/compaction/route";
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const WINDOW = 60_000;
const DENSITY = 2.2;
const density = countAtDensity(DENSITY);

/** A status reply like the production one: dense JSON, ~9K characters. */
function statusReply(tag: string): string {
  return JSON.stringify({ tag, events: Array.from({ length: 150 }, (_, i) => ({ type: "agent.reasoning", runId: "run-mwi1blwg-qi8c3n", seq: i, text: " w" })) });
}

/** A short first turn (pinned by compaction), then an agent polling a run. */
function pollingConversation(polls: number): ChatMessage[] {
  const messages: ChatMessage[] = [
    { id: "u-hi", role: "user", content: "Hello." },
    { id: "a-hi", role: "assistant", content: "Hi." },
    { id: "u0", role: "user", content: "Run the film workflow and watch it." },
  ];
  for (let i = 0; i < polls; i++) {
    messages.push({ id: `a${i}`, role: "assistant", content: "", toolCalls: [{ id: `c${i}`, type: "function", function: { name: "workflow_status", arguments: '{"workflowId":"film"}' } }] });
    messages.push({ id: `t${i}`, role: "tool", toolCallId: `c${i}`, content: statusReply(`poll-${i}`) });
  }
  messages.push({ id: "a-end", role: "assistant", content: "Still running." });
  return messages;
}

const elidedIn = (req: StubRequest | undefined) => (JSON.stringify(req?.body ?? {}).match(/<tool_result:workflow_status>/g) ?? []).length;

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
let count: (req: StubRequest, i: number) => CountStubReply;
async function start(provider: "openai-compatible" | "anthropic", extra: Record<string, unknown> = {}): Promise<void> {
  stub = await startModelStub([{ text: ["Noted."] }], { count: (req, i) => count(req, i) });
  writeProvider(env.dir, { provider, baseUrl: provider === "anthropic" ? stub.anthropicBase : stub.openaiBase, maxTokens: 2048, maxInputTokens: WINDOW });
  if (Object.keys(extra).length) {
    const file = join(env.dir, "provider.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...extra }));
  }
}
test.beforeEach(() => {
  env = useTestDataDir("compaction-counted-turn");
  _resetCompactionConfigCache();
  _resetCountingStateForTests();
  count = density;
});
test.afterEach(async () => {
  _resetCompactionConfigCache();
  _resetCountingStateForTests();
  await stub?.close();
  await env.cleanup();
});

test("a turn the estimate thinks small but the count does not is compacted, and what is sent fits the counted window (US-6.1)", async () => {
  await start("openai-compatible");
  await saveConversationMessages("c-count", "assistant", pollingConversation(9));

  const run = await runChatTurn("c-count", "Is it done?", await fixtureAgent());

  expect(run.finished?.reason, JSON.stringify(run.finished)).toBe("completed");
  expect(stub.countRequests.length, "the full request, then the request sent (verify)").toBe(2);
  expect(elidedIn(stub.requests.at(-1)), "old polls elided from what was sent").toBeGreaterThan(0);
  const verified = (density(stub.countRequests[1], 1) as { tokens: number }).tokens;
  expect(verified, "the sent request, as counted, is under the window").toBeLessThan(WINDOW - 2048);
});

test("the same turn with counting off is not compacted — the estimate alone misses it", async () => {
  await start("openai-compatible", { tokenCounting: "off" });
  await saveConversationMessages("c-count", "assistant", pollingConversation(9));

  const run = await runChatTurn("c-count", "Is it done?", await fixtureAgent());

  expect(run.finished?.reason).toBe("completed");
  expect(stub.countRequests).toHaveLength(0);
  expect(elidedIn(stub.requests.at(-1))).toBe(0);
});

test("a sent request counted over the hard limit is compacted once more, then sent (FR-027)", async () => {
  // The first verify finds the surviving request denser than the ratio said.
  count = (req, i) => (i === 1 ? { tokens: WINDOW } : density(req, i));
  await start("openai-compatible");
  await saveConversationMessages("c-count", "assistant", pollingConversation(9));

  const run = await runChatTurn("c-count", "Is it done?", await fixtureAgent());

  expect(run.finished?.reason, JSON.stringify(run.finished)).toBe("completed");
  expect(stub.countRequests, "count, verify, re-compact, verify").toHaveLength(3);
  expect(stub.requests).toHaveLength(1);
});

test("a request still over the window after compacting again is never sent: request-over-window (FR-011, FR-027)", async () => {
  count = (req, i) => (i === 0 ? density(req, i) : { tokens: WINDOW * 2 });
  await start("openai-compatible");
  await saveConversationMessages("c-count", "assistant", pollingConversation(9));

  const run = await runChatTurn("c-count", "Is it done?", await fixtureAgent());

  expect(run.finished?.reason).toBe("error");
  expect(stub.requests, "the model was never called").toHaveLength(0);
  const failed = run.messages.at(-1);
  expect(failed?.error).toBe(true);
  expect(failed?.content).toMatch(/after compaction/);
});

test("auto with a 404: the turn runs as with counting off, and the provider is asked once across turns (US-6.7)", async () => {
  count = () => ({ raw: { status: 404, body: "{}" } });
  await start("openai-compatible");
  await saveConversationMessages("c-count", "assistant", pollingConversation(9));

  const first = await runChatTurn("c-count", "Is it done?", await fixtureAgent());
  const second = await runChatTurn("c-count", "And now?", await fixtureAgent());

  expect(first.finished?.reason).toBe("completed");
  expect(second.finished?.reason).toBe("completed");
  expect(stub.countRequests).toHaveLength(1);
  expect(elidedIn(stub.requests.at(-1)), "decided by the estimate, as before Amendment A").toBe(0);
});

test("a counting failure fails the turn with the named error, and the model is not called (US-6.8, FR-023)", async () => {
  count = () => ({ raw: { status: 500, body: JSON.stringify({ error: { message: "the counter fell over" } }) } });
  await start("openai-compatible");
  await saveConversationMessages("c-count", "assistant", pollingConversation(9));

  const run = await runChatTurn("c-count", "Is it done?", await fixtureAgent());

  expect(run.finished?.reason).toBe("error");
  expect(stub.requests).toHaveLength(0);
  expect(run.messages.at(-1)?.content).toMatch(/could not be counted/);
});

test("a short chat makes no counting request (FR-028)", async () => {
  await start("openai-compatible");
  const run = await runChatTurn("c-short", "Hello there.", await fixtureAgent());
  expect(run.finished?.reason).toBe("completed");
  expect(stub.countRequests).toHaveLength(0);
});

test("an Anthropic provider is counted at /v1/messages/count_tokens (FR-021)", async () => {
  await start("anthropic");
  await saveConversationMessages("c-count", "assistant", pollingConversation(9));

  const run = await runChatTurn("c-count", "Is it done?", await fixtureAgent());

  expect(run.finished?.reason, JSON.stringify(run.finished)).toBe("completed");
  expect(stub.countRequests[0]?.path).toMatch(/\/v1\/messages\/count_tokens$/);
  expect(elidedIn(stub.requests.at(-1))).toBeGreaterThan(0);
});

test("GET /api/compaction says how the last turn was measured (FR-030)", async () => {
  await start("openai-compatible");
  await saveConversationMessages("c-count", "assistant", pollingConversation(9));
  await runChatTurn("c-count", "Is it done?", await fixtureAgent());

  const res = await GET(new NextRequest("http://localhost/api/compaction?conv=c-count"));
  expect(res.status).toBe(200);
  const body = (await res.json()) as { measure?: Record<string, unknown> };
  expect(body.measure).toMatchObject({ measure: "counted" });
  expect(body.measure?.ratio).toBeGreaterThan(1);
  expect(body.measure?.countedAfter as number).toBeLessThan(body.measure?.countedBefore as number);
});

test("GET /api/compaction names why a turn was estimated (FR-030)", async () => {
  count = () => ({ raw: { status: 404, body: "{}" } });
  await start("openai-compatible");
  await saveConversationMessages("c-count", "assistant", pollingConversation(9));
  await runChatTurn("c-count", "Is it done?", await fixtureAgent());

  const body = (await (await GET(new NextRequest("http://localhost/api/compaction?conv=c-count"))).json()) as { measure?: Record<string, unknown> };
  expect(body.measure).toMatchObject({ measure: "estimated", reason: "unsupported" });
});
