// A compactor provider is told the budget BOS itself would use (060 FR-021;
// found by the role-play item's story memory, US5).
//
//   npm run test:unit -- tests/agent/compaction-budget.test.ts
//
// The `compact` request carried the provider's window (`maxInputTokens`) —
// which many servers do not report — and nothing else. BOS's own compactor
// then falls back to its compaction config's `assumedContextTokens`, which an
// item cannot read. So an item's compactor had to invent its own window: a
// second answer to "how big is the context", free to disagree with BOS's.
// Now the request carries `budgetTokens`, computed by the one function BOS's
// compactor uses.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub } from "./_model-stub";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { readCompactionConfig } from "../../src/lib/agent/compaction/config";
import { estimateBudget } from "../../src/lib/agent/compaction/estimate";
import type { CompactionRequest } from "../../src/lib/assistant/hooks";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
test.beforeEach(() => {
  env = useTestDataDir("compaction-budget");
});
test.afterEach(async () => {
  await stub?.close();
  await env.cleanup();
});

test("the compact request carries BOS's own budget — the config's window when the provider reports none", async () => {
  stub = await startModelStub([{ text: ["ok"] }]);
  // No maxInputTokens: the case where only BOS's config knows the window.
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 1024 });
  const seen: CompactionRequest[] = [];
  const { run } = await startAssistantRun({
    conversationId: "c-budget",
    agentId: (await createSubAgent({ name: "Budget", description: "fixture", systemPrompt: "x", tools: [] })).id,
    message: "hi",
    hooks: [{ id: "item:memory", limitMs: 10_000, hooks: { compact: async (request) => void seen.push(request) as unknown as undefined } }],
  });
  await run.done;

  const config = await readCompactionConfig();
  const expected = estimateBudget({ maxTokens: 1024, maxInputTokens: undefined, assumedContextTokens: config.assumedContextTokens }) - seen[0].reservedTokens;
  expect(seen[0].budgetTokens, "no budget on the request").toBe(expected);
});
