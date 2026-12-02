// A Stop is not a failure, and a deadline is named as one (spec 056; design
// §3.2 "How an attempt that did not complete is judged", ADR-7, §8 row 17).
//
//   npm run test:unit -- tests/agent/model-call-abort-deadline.test.ts
//
// Neither SDK throws when a stream is aborted mid-iteration — both catch the
// abort and end the iterator normally (`if (isAbortError(e)) return;`). So a
// Stop, or an expired deadline, looks exactly like "the stream ended" unless the
// core checks the signals first: an abort must come back as an abort (not
// logged, not a "cut off"), and a deadline as `deadline`.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub, type StubApi } from "./_model-stub";
import { callModel } from "../../src/lib/agent/model-call";
import { webSearch } from "../../src/lib/agent/web-search";
import { patchNamespace } from "../../src/lib/config/store";
import { captureLogs } from "../_capture-logs";
import { runChatTurn } from "../assistant/_chat-run";

/** The settled outcome of `fn()` and what it logged. */
async function captureOutcome<T>(fn: () => Promise<T>) {
  const { result: outcome, records } = await captureLogs(async () => (await Promise.allSettled([fn()]))[0]);
  return { outcome, records };
}

const SLOW = { text: Array.from({ length: 40 }, (_, i) => `word${i} `), deltaDelayMs: 50 };

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
test.beforeEach(() => {
  env = useTestDataDir("model-call-abort-deadline");
});
test.afterEach(async () => {
  await stub.close();
  await env.cleanup();
});

for (const [provider, api] of [["anthropic", "anthropic-messages"], ["openai-compatible", "chat-completions"], ["openai-responses", "responses"]] as [string, StubApi][]) {
  const base = (s: ModelStub) => (api === "anthropic-messages" ? s.anthropicBase : s.openaiBase);

  test(`${provider}: a Stop mid-stream rejects as an abort and is not logged as a failure`, async () => {
    stub = await startModelStub([SLOW]);
    writeProvider(env.dir, { provider, baseUrl: base(stub), maxTokens: 4096 });
    const stop = new AbortController();
    const { outcome, records } = await captureOutcome(() =>
      callModel({
        messages: [{ id: "u1", role: "user", content: "talk" }],
        signal: stop.signal,
        onDelta: () => stop.abort(),
      }),
    );
    expect(outcome.status).toBe("rejected");
    expect(String((outcome as PromiseRejectedResult).reason?.name)).toMatch(/Abort/);
    expect(records.filter((r) => r.component === "agent.model-call" && r.level === "warn")).toEqual([]);
  });

  test(`${provider}: a deadline that fires is named \`deadline\`, not "cut off"`, async () => {
    stub = await startModelStub([{ stall: true }]);
    writeProvider(env.dir, { provider, baseUrl: base(stub), maxTokens: 4096 });
    // A safety net only, so a build without deadlines still finishes the test.
    const safety = AbortSignal.timeout(3000);
    const outcome = await Promise.allSettled([
      callModel({ messages: [{ id: "u1", role: "user", content: "talk" }], deadlineMs: 300, signal: safety }),
    ]);
    expect(outcome[0].status).toBe("rejected");
    expect(String((outcome[0] as PromiseRejectedResult).reason?.message)).toMatch(/no complete reply within 0\.3 s/);
  });
}

test("a chat run stopped mid-turn finishes cancelled, with no failure record", async () => {
  stub = await startModelStub([SLOW]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 4096 });
  const { outcome, records } = await captureOutcome(async () => {
    const pending = runChatTurn("c-stop-mid-turn", "talk");
    // Stop once the reply has started streaming.
    const { runManager } = await import("../../src/lib/assistant/run-manager");
    for (let i = 0; i < 100 && !runManager().activeInThisProcess("c-stop-mid-turn")?.events.some((e) => e.type === "text_delta"); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    runManager().activeInThisProcess("c-stop-mid-turn")?.abort.abort();
    return pending;
  });
  expect(outcome.status).toBe("fulfilled");
  expect((outcome as PromiseFulfilledResult<Awaited<ReturnType<typeof runChatTurn>>>).value.finished?.reason).toBe("cancelled");
  expect(records.filter((r) => r.component === "agent.model-call" && r.level === "warn")).toEqual([]);
});

test("native web search: the provider timeout is a whole-call deadline, named as such", async () => {
  test.setTimeout(180_000);
  // The smallest tools timeout (10 s) gives the 30 s floor (web-search.ts).
  await patchNamespace("tools", { toolCallTimeoutSec: 10 });
  stub = await startModelStub([{ stall: true }]);
  writeProvider(env.dir, { provider: "anthropic", baseUrl: stub.anthropicBase, maxTokens: 4096 });
  await expect(webSearch({ query: "oslo weather" })).rejects.toThrow(/no complete reply within 30 s/);
});
