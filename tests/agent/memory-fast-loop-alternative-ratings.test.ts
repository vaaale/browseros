// A thumbs-down on a reply the user then regenerated still reaches
// self-improvement (spec 064 design §7, Q-4 accepted).
//
//   npm run test:unit -- tests/agent/memory-fast-loop-alternative-ratings.test.ts
//
// "Rate it down, regenerate" is the natural thing to do with a bad answer.
// Ratings live on their message (`feedback`), so since 064 the rated reply is
// KEPT — as an inactive version of its turn, beside the transcript — and the
// memory fast loop scanned the transcript only:
//
//   conv.messages.forEach((m, idx) => { const fb = m.feedback; … })
//
// so the thumbs-down the user meant to send to self-improve was never read.
// (Before 064 the regenerate destroyed the rating outright.) Each kept version
// is scanned as its own turn.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub } from "./_model-stub";
import { fixtureAgent } from "../assistant/_chat-run";
import { POST } from "../../src/app/api/assistant/runs/route";
import { runFastLoop } from "../../src/lib/agent/memory/fast-loop";
import { invalidateWatermarkCache } from "../../src/lib/agent/memory/watermarks";
import { getSelfImproveStatus } from "../../src/lib/agent/self-improve";
import { loadConversationAlternatives, loadConversationMessages, setMessageFeedback } from "../../src/lib/assistant/conversation-store";
import { runManager } from "../../src/lib/assistant/run-manager";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;

test.beforeEach(async () => {
  env = useTestDataDir("fast-loop-alternative-ratings");
  invalidateWatermarkCache();
  stub = await startModelStub((_req, i) => ({ text: [`answer ${i + 1}`] }));
  writeProvider(env.dir, { provider: "anthropic", baseUrl: stub.anthropicBase, maxTokens: 4096 });
});
test.afterEach(async () => {
  invalidateWatermarkCache();
  await stub.close();
  await env.cleanup();
});

async function run(body: Record<string, unknown>): Promise<void> {
  const res = await POST(
    new NextRequest("http://localhost/api/assistant/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  const json = (await res.json()) as { runId?: string; error?: string };
  expect(res.status, json.error).toBe(201);
  await runManager().get(json.runId!)!.done;
}

test("a thumbs-down on R1, then a regenerate, then a fast-loop pass: self-improve starts", async () => {
  const agentId = await fixtureAgent();
  const conversationId = `c-fast-loop-alt-${process.pid}`;
  await run({ conversationId, agentId, message: "write a poem" });
  const [user, r1] = await loadConversationMessages(conversationId);
  await setMessageFeedback(conversationId, r1.id, { rating: "down", at: Date.now() });
  await run({ conversationId, agentId, editOfMessageId: user.id });
  expect((await loadConversationAlternatives(conversationId)).turns[user.id]?.inactive[r1.id], "R1, with its rating, was kept").toBeTruthy();

  const summary = await runFastLoop({ onlyConversationId: conversationId, waiveIdle: true });
  expect(summary, "the pass ran and read the conversation").toMatchObject({ ran: true, scanned: 1, errors: [] });

  expect(getSelfImproveStatus(conversationId), "the thumbs-down on the kept version was never read").not.toBeNull();
  // It runs in the background; let it settle before the data dir goes.
  await expect.poll(() => getSelfImproveStatus(conversationId)?.state, { timeout: 15_000 }).not.toBe("running");
});
