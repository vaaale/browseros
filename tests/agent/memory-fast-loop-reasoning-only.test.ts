// Pins a consequence the user accepted (spec 056, design decision Q-3): under
// FR-010 a memory fast-loop review whose FINAL step is only reasoning fails —
// after its tools already ran — instead of "succeeding" with the reasoning as
// its text. The review is then reported, and the watermark does not advance,
// so the next run reviews the same turns again.
//
//   npm run test:unit -- tests/agent/memory-fast-loop-reasoning-only.test.ts
//
// Today openaiToolLoop returns reasoning as the final text
// (`messageText({ content, reasoning_content })`), the review counts as done and
// the watermark moves on. The logs show how often the new failure happens on a
// real endpoint (`review failed` with the named cause) before any follow-up.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub } from "./_model-stub";
import { runFastLoop } from "../../src/lib/agent/memory/fast-loop";
import { getWatermarkEntry, invalidateWatermarkCache } from "../../src/lib/agent/memory/watermarks";
import { saveConversationMessages } from "../../src/lib/assistant/conversation-store";
import { logger } from "../../src/lib/logging/server-logger";
import type { ChatMessage } from "../../src/lib/assistant/messages";

const REASONING_ONLY = /the model produced reasoning but no answer/;
const CONV = "c-fast-loop-reasoning-only";
const AGENT = "assistant";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
test.beforeEach(async () => {
  env = useTestDataDir("memory-fast-loop-reasoning-only");
  invalidateWatermarkCache();
  stub = await startModelStub([
    { toolCalls: [{ name: "episode_write", arguments: JSON.stringify({ sections: { summary: "talked about the weather" } }) }] },
    { reasoning: ["That should be enough."] },
  ]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 4096 });
});
test.afterEach(async () => {
  invalidateWatermarkCache();
  await stub.close();
  await env.cleanup();
});

test("a review ending in reasoning only is reported, and the watermark does not advance", async () => {
  const messages: ChatMessage[] = [];
  for (let i = 0; i < 5; i++) {
    messages.push({ id: `u${i}`, role: "user", content: `question ${i}` });
    messages.push({ id: `a${i}`, role: "assistant", content: `answer ${i}` });
  }
  await saveConversationMessages(CONV, AGENT, messages);

  const records: { msg: string; err?: unknown }[] = [];
  const svc = logger();
  const originalLog = svc.log.bind(svc);
  svc.log = (input) => void records.push({ msg: input.msg, err: input.err });
  let summary: Awaited<ReturnType<typeof runFastLoop>>;
  try {
    summary = await runFastLoop({ onlyConversationId: CONV, waiveIdle: true });
  } finally {
    svc.log = originalLog;
  }

  expect(stub.requests.length, "the review must have reached the model").toBe(2);
  expect(summary.errors).toEqual([{ conversationId: CONV, error: expect.stringMatching(REASONING_ONLY) }]);
  const failed = records.find((r) => r.msg === "review failed");
  expect(JSON.stringify(failed?.err)).toMatch(REASONING_ONLY);
  expect(await getWatermarkEntry(AGENT, CONV)).toBeNull();
});
